// The target's gates as a module (ADR 0027): run them in a directory with a
// timeout and a log per gate, remember what they said on a base, and keep
// only what matters when an epic lands. The pure half lives in
// GateTriage.ts.
import { join } from "node:path"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type { ProcessExecutorShape } from "@llm4ts/core/ProcessExecutor"
import type { FlowError } from "./FlowError.ts"
import type { FlowEventsShape } from "./FlowEvents.ts"
import { baselinesPath, normalizeGateOutput } from "./GateTriage.ts"
import type { PlainFileStoreShape } from "./Persistence.ts"
import { lintCommand, mergeReviewResults, ReviewResult } from "./Review.ts"

export interface GateLogDir {
  readonly files: PlainFileStoreShape
  readonly dir: string
}

export interface GateRunOptions {
  readonly timeout?: Duration.Duration
  /** Where this runner's logs go unless a call names its own; `undefined` writes none. */
  readonly logDir?: GateLogDir
}

/** `<index>-<command slug>.log`: one file per gate command, overwritten each run. */
export const gateLogName = (index: number, command: ReadonlyArray<string>): string =>
  `${index}-${command
    .join(" ")
    .replace(/[^a-z0-9]+/giu, "-")
    .replace(/^-|-$/gu, "")
    .toLowerCase()}.log`

/** One gate command and what it said. */
export interface GateRun {
  readonly command: ReadonlyArray<string>
  readonly result: ReviewResult
}

/**
 * Runs the gates in a directory, stopping at the first red one (later output
 * would be noise), and answers each command's own result.
 */
export const gateRunsIn =
  (
    process: ProcessExecutorShape,
    events: FlowEventsShape,
    commands: ReadonlyArray<ReadonlyArray<string>>,
    options: GateRunOptions = {}
  ) =>
  (
    workDir: string,
    laneEvents?: FlowEventsShape,
    log?: GateLogDir
  ): Effect.Effect<ReadonlyArray<GateRun>, FlowError> =>
    Effect.gen(function* () {
      const sink = log ?? options.logDir
      const runs: Array<GateRun> = []
      for (const [index, command] of commands.entries()) {
        const result = yield* lintCommand(process, laneEvents ?? events, command, workDir, {
          ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
          ...(sink === undefined
            ? {}
            : { log: { files: sink.files, path: join(sink.dir, gateLogName(index, command)) } })
        })
        runs.push({ command, result })
        if (!result.isClean) {
          break
        }
      }
      return runs
    })

/** Runs the gates in a directory, stopping at the first red one, as one result. */
export const gatesIn =
  (
    process: ProcessExecutorShape,
    events: FlowEventsShape,
    commands: ReadonlyArray<ReadonlyArray<string>>,
    options: GateRunOptions = {}
  ) =>
  (
    workDir: string,
    laneEvents?: FlowEventsShape,
    log?: GateLogDir
  ): Effect.Effect<ReviewResult, FlowError> =>
    Effect.map(gateRunsIn(process, events, commands, options)(workDir, laneEvents, log), (runs) =>
      mergeReviewResults(runs.map((run) => run.result))
    )

/**
 * What one change must pass (ADR 0027, 0034, 0042, 0066): the target's own
 * gates, the change's perimeter, the oracle guard over its tests, the paths a
 * task run aside said it owns, and the red tests a red phase froze. Each
 * check is an effect, so the caller says how it reads the change: an epic's
 * story from its branch, a unit from its uncommitted files.
 */
export interface ChangeGates {
  readonly target: Effect.Effect<ReviewResult, FlowError>
  readonly perimeter: Effect.Effect<ReviewResult, FlowError>
  /** Absent: the change declared no owned paths of its own. */
  readonly owns?: Effect.Effect<ReviewResult, FlowError>
  readonly frozen: Effect.Effect<ReviewResult, FlowError>
  /** Reads the target's result for its passed-test count. */
  readonly oracle: (target: ReviewResult) => Effect.Effect<ReviewResult, FlowError>
}

const combined = (first: ReviewResult, second: ReviewResult): ReviewResult =>
  first.isClean && second.isClean
    ? first
    : ReviewResult.make({
        issues: [...first.issues, ...second.issues],
        summary: [first.summary, second.summary].filter((part) => part.length > 0).join("; ")
      })

/**
 * Runs a change's gates and merges what they found: the target first, then
 * the perimeter, the oracle guard, the owned paths and the frozen tests, the
 * order a coder reads them in.
 */
export const changeGates = (gates: ChangeGates): Effect.Effect<ReviewResult, FlowError> =>
  Effect.gen(function* () {
    const target = yield* gates.target
    const perimeter = yield* gates.perimeter
    const owns = gates.owns === undefined ? ReviewResult.make({ issues: [] }) : yield* gates.owns
    const frozen = yield* gates.frozen
    const oracle = yield* gates.oracle(target)
    return combined(combined(combined(combined(target, perimeter), oracle), owns), frozen)
  })

/** A landed epic keeps why a gate was red, not the target's whole test output. */
export const compactGateLog = (text: string, roots: ReadonlyArray<string>): string =>
  normalizeGateOutput(text, roots).join("\n")

/** The gate log directory of one story under a run's state folder. */
export const storyGateLogDir = (stateDir: string, storyId: string): string =>
  join(stateDir, "stories", storyId, "gates")

/** Where the epic gates write their logs after merging one story. */
export const mergeGateLogDir = (stateDir: string, storyId: string): string =>
  join(storyGateLogDir(stateDir, storyId), "merge")

/**
 * What `--land` keeps of the gates: no baselines (reproducible), and each
 * story's gate logs reduced to their failing lines. Logs are enumerated from
 * the story ids and the gate commands, so no listing is needed.
 */
export const compactGateArtifacts = Effect.fn("@llm4ts/flow/Gates.compactArtifacts")(function* (
  files: PlainFileStoreShape,
  stateDir: string,
  storyIds: ReadonlyArray<string>,
  commands: ReadonlyArray<ReadonlyArray<string>>
): Effect.fn.Return<{ readonly baselines: number; readonly logs: number }, FlowError> {
  const path = baselinesPath(stateDir)
  const hadBaselines = (yield* files.read(path)) !== undefined
  if (hadBaselines) {
    yield* files.remove(path)
  }
  let logs = 0
  for (const storyId of storyIds) {
    for (const dir of [storyGateLogDir(stateDir, storyId), mergeGateLogDir(stateDir, storyId)]) {
      for (const [index, command] of commands.entries()) {
        const logPath = join(dir, gateLogName(index, command))
        const text = yield* files.read(logPath)
        if (text === undefined) {
          continue
        }
        yield* files.writeAtomic(logPath, compactGateLog(text, []))
        logs += 1
      }
    }
  }
  return { baselines: hadBaselines ? 1 : 0, logs }
})
