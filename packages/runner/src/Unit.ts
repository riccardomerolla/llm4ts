// The `unit` flow's runner side (ADR 0066): read the flags, refuse what must
// be refused before any agent starts, open the pack, seat the agents with
// LLM4TS_UNIT set, and run a loop of `@llm4ts/flow/UnitRun`: a writing unit
// under the run's writer lock, a reading unit on read-only seats with none.
// The policy is in flow; this is the wiring.
import { resolve } from "node:path"
import * as Effect from "effect/Effect"
import { gatesIn } from "@llm4ts/flow/Gates"
import type { Pack } from "@llm4ts/flow/Pack"
import { ignoringRunState } from "@llm4ts/flow/RunState"
import type { Environment } from "@llm4ts/flow/Settings"
import type { CliConnectorConfig } from "@llm4ts/core/ConnectorConfig"
import type { FlowContextShape } from "@llm4ts/flow/FlowContext"
import type { FlowError } from "@llm4ts/flow/FlowError"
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
  UnitSeatNotReadOnly,
  type ReadingBrief,
  type UnitBrief,
  type UnitRefusal,
  type UnitResult,
  type WritingBrief
} from "@llm4ts/flow/Unit"
import { runReadingUnit, runWritingUnit } from "@llm4ts/flow/UnitRun"
import { resolveFlowRepo, ScriptUsage } from "./FlowArgs.ts"
import {
  asReadOnly,
  claude,
  readOnlySeatProblem,
  seatsFromEnvironment,
  withSeatSettings
} from "./Connectors.ts"
import { gateRunOptions, testGateCommand } from "./EpicStoriesGates.ts"
import { redPhaseOf } from "./EpicStoriesRedPhase.ts"
import {
  makeFlowRunnerContext,
  nodeFlowRunnerDependencies,
  runWithBundle,
  type FlowRunnerBundle,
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

const packFor = (brief: UnitBrief, options: UnitFlowOptions, workspace: string) =>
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

/** Where a unit's run reports: under --json its stdout carries only the result. */
const surfaceFor = (options: UnitFlowOptions, environment: Environment, json: boolean) =>
  json
    ? Effect.map(
        makeTerminalSurface(environment, options.output?.stderr ?? process.stderr),
        (surface) => ({ surface })
      )
    : options.output === undefined
      ? Effect.succeed({})
      : Effect.map(makeTerminalSurface(environment, options.output.stdout), (surface) => ({
          surface
        }))

/** The unit's own run: its seats, its environment with LLM4TS_UNIT, and its writer lock or none. */
interface UnitRun {
  readonly brief: UnitBrief
  readonly workDir: string
  readonly workspace: string
  readonly options: UnitFlowOptions
  readonly json: boolean
  readonly environment: Environment
  readonly seats: { readonly coder: CliConnectorConfig; readonly reasoning: CliConnectorConfig }
  /** A reading unit: no writer lock, no roster, every seat read-only. */
  readonly readOnly: boolean
}

const runSeated = (
  run: UnitRun,
  body: (
    context: FlowContextShape,
    bundle: FlowRunnerBundle
  ) => Effect.Effect<UnitResult, FlowError | UnitRefusal>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dependencies = nodeFlowRunnerDependencies()
      const runOptions: FlowRunnerOptions = withSeatSettings(
        {
          workDir: run.workDir,
          workspace: run.workspace,
          userPrompt:
            run.brief.kind === "code" || run.brief.kind === "fix"
              ? unitTitle(run.brief)
              : `${run.brief.kind} unit ${run.brief.id}`,
          coder: run.seats.coder,
          reasoning: run.seats.reasoning,
          environment: run.environment,
          // A reading unit writes nothing to the checkout: it runs beside a
          // writing one (ADR 0066 decision 7), seated from its brief alone.
          ...(run.readOnly ? { readOnly: true, roster: "none" as const } : {}),
          ...(yield* surfaceFor(run.options, run.environment, run.json))
        },
        run.environment
      )
      const bundle = yield* makeFlowRunnerContext(runOptions, dependencies)
      return yield* runWithBundle(
        bundle,
        runOptions,
        (context) => body(context, bundle),
        dependencies
      )
    })
  )

/** What a run spent so far, over every seat, once its usage events are counted. */
const spentOf = (bundle: FlowRunnerBundle) =>
  Effect.map(
    Effect.andThen(bundle.tracker.awaitDrained(bundle.events), bundle.tracker.cells),
    costOfCells
  )

/** The brief's coder, with LLM4TS_UNIT for every agent this run starts (decision 9). */
const unitEnvironment = (brief: UnitBrief, options: UnitFlowOptions): Environment => ({
  ...options.environment,
  ...(brief.coder === undefined ? {} : { LLM4TS_CODER: brief.coder }),
  LLM4TS_UNIT: brief.id
})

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
    const environment = unitEnvironment(brief, options)
    const seats = yield* seatsFromEnvironment({ coder: claude, reasoner: claude }, environment)
    const files = ignoringRunState(nodePlainFileStore)
    const processes = nodeProcessExecutor
    return yield* runSeated(
      { brief, workDir, workspace, options, json, environment, seats, readOnly: false },
      (context, bundle) => {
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
          spent: spentOf(bundle)
        })
      }
    )
  })

/** A seat a reading unit may use: read-only, on a harness that enforces it. */
const readOnlySeat = (brief: ReadingBrief, seat: CliConnectorConfig) => {
  const reading = asReadOnly(seat)
  const problem = readOnlySeatProblem(reading)
  return problem === undefined
    ? Effect.succeed(reading)
    : Effect.fail(UnitSeatNotReadOnly.make({ id: brief.id, problem }))
}

/**
 * One reading unit, run to a verdict in `workDir`: the brief's coder reads
 * (an explore's answer, a review's lenses) and the reasoner judges, both
 * read-only, with no writer lock, so it runs beside a writing unit.
 */
const runReading = (
  brief: ReadingBrief,
  workDir: string,
  workspace: string,
  options: UnitFlowOptions,
  json: boolean
) =>
  Effect.gen(function* () {
    const pack = yield* packFor(brief, options, workspace)
    const environment = unitEnvironment(brief, options)
    const named = yield* seatsFromEnvironment({ coder: claude, reasoner: claude }, environment)
    const seats = {
      coder: yield* readOnlySeat(brief, named.coder),
      reasoning: yield* readOnlySeat(brief, named.reasoning)
    }
    const files = ignoringRunState(nodePlainFileStore)
    return yield* runSeated(
      { brief, workDir, workspace, options, json, environment, seats, readOnly: true },
      (context, bundle) =>
        runReadingUnit({
          brief,
          context,
          files,
          processes: nodeProcessExecutor,
          ...(pack === undefined ? {} : { dimensions: pack.judgeDimensions, lenses: pack.lenses }),
          runId: bundle.runId,
          spent: spentOf(bundle)
        })
    )
  })

const print = (output: TerminalOutput, text: string) =>
  Effect.sync(() => {
    output.write(text.endsWith("\n") ? text : `${text}\n`)
  })

/**
 * The `unit` flow: one unit on the brief `--brief` names, to a verdict.
 * Answers the exit code: 0 accepted, pass or answered, 1 a review's fail,
 * 2 question, 3 failed, and 4 when the unit was refused or stopped before
 * any verdict, with no result written.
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
    const result: UnitResult = isWritingBrief(brief)
      ? yield* runWriting(brief, answer, workDir, workspace, options, flags.json)
      : yield* runReading(brief, workDir, workspace, options, flags.json)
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
