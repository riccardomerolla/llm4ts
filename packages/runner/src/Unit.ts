// The `unit` flow's runner side (ADR 0066): read the flags, refuse what must
// be refused before any agent starts, open the pack, seat the agents with
// LLM4TS_UNIT set, and run the writing loop of `@llm4ts/flow/UnitRun` under
// the run's writer lock. The policy is in flow; this is the wiring.
import { resolve } from "node:path"
import * as Effect from "effect/Effect"
import { gatesIn } from "@llm4ts/flow/Gates"
import type { Pack } from "@llm4ts/flow/Pack"
import { ignoringRunState } from "@llm4ts/flow/RunState"
import type { Environment } from "@llm4ts/flow/Settings"
import {
  costOfCells,
  decodeBrief,
  describeUnitResult,
  encodeUnitResult,
  isWritingBrief,
  refuseNested,
  unitDir,
  unitExitCode,
  unitGateCommands,
  unitRefusedExitCode,
  unitResultPath,
  unitTitle,
  UnitGatesMissing,
  UnitKindUnavailable,
  type UnitResult,
  type WritingBrief
} from "@llm4ts/flow/Unit"
import { runWritingUnit } from "@llm4ts/flow/UnitRun"
import { resolveFlowRepo, ScriptUsage } from "./FlowArgs.ts"
import { claude, seatsFromEnvironment, withSeatSettings } from "./Connectors.ts"
import { gateRunOptions, testGateCommand } from "./EpicStoriesGates.ts"
import { redPhaseOf } from "./EpicStoriesRedPhase.ts"
import {
  makeFlowRunnerContext,
  nodeFlowRunnerDependencies,
  runWithBundle,
  type FlowRunnerOptions
} from "./FlowRunner.ts"
import { nodePlainFileStore } from "./NodePlainFileStore.ts"
import { nodeProcessExecutor } from "./NodeProcessExecutor.ts"
import { openPack } from "./Packs.ts"
import { makeTerminalSurface, type TerminalOutput } from "./Terminal.ts"

export const unitUsage =
  "usage: llm4ts unit --brief <file> [--answer <file>] [--json] [--repo <path>] | llm4ts unit --drop <id>"

/** What `llm4ts unit` forwards to the flow. */
export interface UnitFlags {
  readonly brief: string
  readonly answer?: string
  readonly json: boolean
  readonly repo?: string
}

/** Reads the unit flow's arguments; anything else is a usage error. */
export const parseUnitFlags = (
  argv: ReadonlyArray<string>
): Effect.Effect<UnitFlags, ScriptUsage> =>
  Effect.gen(function* () {
    const usage = (problem: string) => ScriptUsage.make({ message: `${problem}\n${unitUsage}` })
    const given: { brief?: string; answer?: string; json: boolean; repo?: string } = {
      json: false
    }
    for (let index = 0; index < argv.length; index += 1) {
      const argument = argv[index] ?? ""
      const [name, inline] =
        argument.startsWith("--") && argument.includes("=")
          ? [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)]
          : [argument, undefined]
      if (name === "--json") {
        given.json = true
        continue
      }
      const key =
        name === "--brief"
          ? "brief"
          : name === "--answer"
            ? "answer"
            : name === "--repo" || name === "-C"
              ? "repo"
              : undefined
      if (key === undefined) {
        return yield* usage(`unknown argument: ${argument}`)
      }
      const value = inline ?? argv[index + 1]
      if (value === undefined || value.length === 0) {
        return yield* usage(`${name} needs a value`)
      }
      if (inline === undefined) {
        index += 1
      }
      given[key] = value
    }
    if (given.brief === undefined) {
      return yield* usage("--brief is required")
    }
    return {
      brief: given.brief,
      json: given.json,
      ...(given.answer === undefined ? {} : { answer: given.answer }),
      ...(given.repo === undefined ? {} : { repo: given.repo })
    }
  })

/** Where the unit flow writes: the result goes to `stdout`, everything else to `stderr`. */
export interface UnitOutput {
  readonly stdout: TerminalOutput
  readonly stderr: TerminalOutput
}

export interface UnitFlowOptions {
  readonly argv: ReadonlyArray<string>
  readonly environment: Environment
  /** The flow script's folder, where built-in kits are looked for. */
  readonly flowDir: string
  /** Where relative paths start; default the process's directory. */
  readonly workspace?: string
  readonly output?: UnitOutput
}

const readText = (path: string, what: string) =>
  Effect.flatMap(
    nodePlainFileStore
      .read(path)
      .pipe(
        Effect.mapError((error) =>
          ScriptUsage.make({ message: `could not read the ${what} ${path}: ${error.message}` })
        )
      ),
    (text) =>
      text === undefined
        ? Effect.fail(ScriptUsage.make({ message: `no ${what} at ${path}` }))
        : Effect.succeed(text)
  )

const packFor = (brief: WritingBrief, options: UnitFlowOptions, workspace: string) =>
  brief.pack === undefined
    ? Effect.succeed<Pack | undefined>(undefined)
    : Effect.map(
        openPack({
          environment: { ...options.environment, LLM4TS_PACK: brief.pack },
          launchDir: workspace,
          flowDir: options.flowDir
        }),
        (opened): Pack | undefined => opened.pack
      )

/** One writing unit, run to a verdict in `workDir`. */
const runWriting = (
  brief: WritingBrief,
  answer: string | undefined,
  workDir: string,
  workspace: string,
  options: UnitFlowOptions,
  json: boolean
) =>
  Effect.gen(function* () {
    const pack = yield* packFor(brief, options, workspace)
    const gates = unitGateCommands(brief, pack?.gateList ?? Object.values(pack?.gates ?? {}))
    if (gates.length === 0) {
      return yield* UnitGatesMissing.make({ id: brief.id })
    }
    const test = brief.test ?? testGateCommand(gates)
    const environment: Environment = {
      ...options.environment,
      ...(brief.coder === undefined ? {} : { LLM4TS_CODER: brief.coder }),
      // Every agent this run starts carries it, and refuses to start a unit (decision 9).
      LLM4TS_UNIT: brief.id
    }
    const seats = yield* seatsFromEnvironment({ coder: claude, reasoner: claude }, environment)
    const files = ignoringRunState(nodePlainFileStore)
    const processes = nodeProcessExecutor
    const dependencies = nodeFlowRunnerDependencies()
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const runOptions: FlowRunnerOptions = withSeatSettings(
          {
            workDir,
            workspace,
            userPrompt: unitTitle(brief),
            coder: seats.coder,
            reasoning: seats.reasoning,
            environment,
            // The result is what stdout carries under --json.
            ...(json
              ? {
                  surface: yield* makeTerminalSurface(
                    environment,
                    options.output?.stderr ?? process.stderr
                  )
                }
              : options.output === undefined
                ? {}
                : { surface: yield* makeTerminalSurface(environment, options.output.stdout) })
          },
          environment
        )
        const bundle = yield* makeFlowRunnerContext(runOptions, dependencies)
        return yield* runWithBundle(
          bundle,
          runOptions,
          (context) => {
            const bench = {
              appDir: ".",
              files,
              processes,
              testGate:
                test === undefined
                  ? undefined
                  : gatesIn(processes, context.events, [test], gateRunOptions(environment))
            }
            return runWritingUnit({
              brief,
              answer,
              context,
              files,
              processes,
              gates,
              gateRun: gateRunOptions(environment),
              redPhase: (system) =>
                redPhaseOf({ evidence: undefined, strict: false, park: false }, bench)(
                  {
                    id: brief.id,
                    title: unitTitle(brief),
                    acceptance: brief.kind === "code" ? brief.acceptance : []
                  },
                  { context },
                  workDir,
                  system,
                  context.events
                ),
              ...(pack === undefined
                ? {}
                : {
                    dimensions: pack.judgeDimensions,
                    lenses: pack.lenses,
                    ...(pack.oracle === undefined ? {} : { oracle: pack.oracle })
                  }),
              runId: bundle.runId,
              spent: Effect.map(
                Effect.andThen(bundle.tracker.awaitDrained(bundle.events), bundle.tracker.cells),
                costOfCells
              )
            })
          },
          dependencies
        )
      })
    )
  })

const print = (output: TerminalOutput, text: string) =>
  Effect.sync(() => {
    output.write(text.endsWith("\n") ? text : `${text}\n`)
  })

/**
 * The `unit` flow: one unit on the brief `--brief` names, to a verdict.
 * Answers the exit code: 0 accepted, 2 question, 3 failed, and 4 when the
 * unit was refused or stopped before any verdict, with no result written.
 */
export const runUnit = Effect.fn("@llm4ts/runner/Unit.runUnit")(function* (
  options: UnitFlowOptions
): Effect.fn.Return<number> {
  const output = options.output ?? { stdout: process.stdout, stderr: process.stderr }
  const workspace = options.workspace ?? process.cwd()
  const outcome = yield* Effect.gen(function* () {
    yield* refuseNested(options.environment)
    const flags = yield* parseUnitFlags(options.argv)
    const workDir = yield* resolveFlowRepo(
      flags.repo === undefined ? {} : { repo: flags.repo },
      workspace
    )
    const brief = yield* Effect.flatMap(
      readText(resolve(workspace, flags.brief), "brief"),
      decodeBrief
    )
    const answer =
      flags.answer === undefined
        ? undefined
        : yield* readText(resolve(workspace, flags.answer), "answer")
    if (!isWritingBrief(brief)) {
      return yield* UnitKindUnavailable.make({ id: brief.id, kind: brief.kind })
    }
    const result: UnitResult = yield* runWriting(
      brief,
      answer,
      workDir,
      workspace,
      options,
      flags.json
    )
    yield* print(
      output.stdout,
      flags.json
        ? yield* encodeUnitResult(result).pipe(Effect.orDie)
        : describeUnitResult(result, unitResultPath(unitDir(workDir, result.id)))
    )
    return unitExitCode(result)
  }).pipe(
    Effect.catch((error) =>
      Effect.as(print(output.stderr, `llm4ts unit: ${error.message}`), unitRefusedExitCode)
    )
  )
  return outcome
})
