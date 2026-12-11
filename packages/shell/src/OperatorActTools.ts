import { isAbsolute } from "node:path"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Tool from "effect/ai/Tool"
import * as Toolkit from "effect/ai/Toolkit"
import { approveMarkdown } from "@llm4ts/flow/Approval"
import { PersistenceError } from "@llm4ts/flow/FlowError"
import {
  InvalidKnob,
  NotAllowed,
  OperatorRun,
  ReadFailed,
  RunInProgress,
  RunWaitResult,
  UnitOutcome,
  UnitsWaitResult,
  UnknownCheckout,
  UnknownEpic,
  UnknownFlow,
  UnknownRepo,
  UnknownRun,
  type OperatorKnobs,
  type OperatorRunState
} from "@llm4ts/flow/OperatorSchemas"
import { retroApprovalOf, retroPaths } from "@llm4ts/flow/Retro"
import { refuseNested, UnitBrief, UnitNested } from "@llm4ts/flow/Unit"
import { emptyTree } from "@llm4ts/runner/AgentTree"
import {
  TraceUnreadable,
  foldTrace,
  meaningfulEventsAfter,
  runStatusOf,
  type TraceFold
} from "./RunReaders.ts"
import { FlowLaunchError } from "./FlowProcess.ts"
import { InboxListing, inboxListing, retryOf, skipOf } from "./Inbox.ts"
import type { ControlAction } from "@llm4ts/flow/Control"
import { resolveRepo, type OperatorDeps } from "./OperatorTools.ts"
import {
  epicDirOf,
  epicOfRun,
  readEpicRunsStrict,
  readFailed,
  resolveRun,
  tracePending,
  unitOutcomeOf,
  unitSettled,
  type Repo
} from "./OperatorRuns.ts"
import type { StartRun } from "./RunSupervisor.ts"

/**
 * The operator's `run_wait` and act tools (`llm4ts mcp`, ADR 0041): waiting on
 * a run without polling from the client, and starting, stopping, retro-ing and
 * approving through the run supervisor. `run_wait` only reads, so it has its
 * own toolkit the server registers beside the read tools; the act toolkit is
 * registered only when the configuration allows runs or approvals.
 */

const repoParam = Schema.optional(Schema.String)

// ---- run_wait -----------------------------------------------------------------------------

export const runWaitTool = Tool.make("run_wait", {
  description:
    "Wait for a run's next meaningful events after sinceSeq: returns as soon as one appears or the run is no longer running, else after timeoutSeconds (default 120, at most 300) with no events.",
  parameters: Schema.Struct({
    runId: Schema.String,
    sinceSeq: Schema.optional(Schema.Int),
    timeoutSeconds: Schema.optional(Schema.Int)
  }),
  success: RunWaitResult,
  failure: Schema.Union([UnknownRun, TraceUnreadable, ReadFailed])
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)

export const controlListTool = Tool.make("control_list", {
  description:
    "An epic's control inbox (ADR 0057): the retry and skip commands still pending and the last ones answered, each with its outcome (applied, refused with a reason, or expired).",
  parameters: Schema.Struct({ repo: repoParam, epic: Schema.String }),
  success: InboxListing,
  failure: Schema.Union([UnknownRepo, UnknownEpic, PersistenceError])
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)

export const unitsWaitTool = Tool.make("units_wait", {
  description:
    "Wait for the first of several unit runs to settle: returns its UnitResult (or why it ended with none) as soon as one exists, else after timeoutSeconds (default 120, at most 300). pending lists the other runs; call again with them until it is empty.",
  parameters: Schema.Struct({
    runIds: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    timeoutSeconds: Schema.optional(Schema.Int)
  }),
  success: UnitsWaitResult,
  failure: Schema.Union([UnknownRun, ReadFailed])
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)

export const unitResultTool = Tool.make("unit_result", {
  description:
    "Where one unit run stands: its UnitResult once written, why it ended with none, or that it is still at work.",
  parameters: Schema.Struct({ runId: Schema.String }),
  success: UnitOutcome,
  failure: Schema.Union([UnknownRun, ReadFailed])
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)

export const waitToolkit = Toolkit.make(runWaitTool, controlListTool, unitsWaitTool, unitResultTool)

const pollInterval = "500 millis"
const defaultWaitSeconds = 120
const maxWaitSeconds = 300

const isActive = (state: OperatorRunState): boolean => state === "starting" || state === "running"

const waitMillis = (timeoutSeconds: number | undefined): number =>
  Math.min(Math.max(0, timeoutSeconds ?? defaultWaitSeconds), maxWaitSeconds) * 1_000

/** A unit run this server started, and where it stands now. */
const unitRun = (deps: OperatorDeps, runId: string) =>
  Effect.gen(function* () {
    const run = yield* deps.supervisor.get(runId)
    if (run?.unit === undefined) {
      return yield* UnknownRun.make({
        message: `${runId} is not a unit run this server started: start_unit names one`
      })
    }
    return yield* unitOutcomeOf(deps, run)
  })

const emptyFold = (): TraceFold => ({ lines: [], state: emptyTree(), seq: 0 })

export const waitHandlers = (
  deps: OperatorDeps
): Toolkit.HandlersFrom<Toolkit.Tools<typeof waitToolkit>> =>
  waitToolkit.of({
    run_wait: ({ runId, sinceSeq, timeoutSeconds }) =>
      Effect.gen(function* () {
        const since = sinceSeq ?? 0
        const timeoutMs = waitMillis(timeoutSeconds)
        const run = yield* resolveRun(deps, runId)
        const epic = yield* epicOfRun(deps, run)
        const startedAt = yield* Clock.currentTimeMillis
        for (;;) {
          const fold = (yield* tracePending(deps.files, run))
            ? emptyFold()
            : yield* foldTrace(deps.files, run.tracePath, epic?.dir)
          // A supervised run's state is the supervisor's; a run found on disk ends with its trace.
          const state: OperatorRunState =
            run.supervised === undefined
              ? fold.lines.some((line) => line.kind === "RunEnded")
                ? "exited"
                : run.state
              : ((yield* deps.supervisor.get(runId))?.state ?? run.state)
          const events = meaningfulEventsAfter(fold.lines, since)
          const exited = !isActive(state)
          const elapsed = (yield* Clock.currentTimeMillis) - startedAt
          if (events.length > 0 || exited || elapsed >= timeoutMs) {
            const status = runStatusOf(fold, { ...run, state }, yield* deps.now)
            return RunWaitResult.make({
              events,
              seq: Math.max(fold.seq, since),
              ...(status.ended === undefined ? {} : { ended: status.ended }),
              exited,
              summary: status.summary
            })
          }
          yield* Effect.sleep(pollInterval)
        }
      }),

    control_list: ({ repo: repoId, epic }) =>
      Effect.gen(function* () {
        const repo = yield* resolveRepo(deps.config, repoId)
        yield* epicDirOf(deps, repo, epic)
        return yield* inboxListing(deps.control(repo.path), epic)
      }),

    units_wait: ({ runIds, timeoutSeconds }) =>
      Effect.gen(function* () {
        const timeoutMs = waitMillis(timeoutSeconds)
        const startedAt = yield* Clock.currentTimeMillis
        for (;;) {
          const outcomes = yield* Effect.forEach(runIds, (runId) => unitRun(deps, runId))
          const settled = outcomes.find(unitSettled)
          // Every run not returned stays pending, settled or not: the next call returns it.
          const pending = outcomes
            .filter((outcome) => outcome !== settled)
            .map((outcome) => outcome.runId)
          const elapsed = (yield* Clock.currentTimeMillis) - startedAt
          if (settled !== undefined || elapsed >= timeoutMs) {
            return UnitsWaitResult.make({
              ...(settled === undefined ? {} : { settled }),
              pending,
              summary:
                settled === undefined
                  ? `no unit settled in ${Math.round(timeoutMs / 1_000)} s; ${pending.length} pending`
                  : `${settled.summary}; ${pending.length} pending`
            })
          }
          yield* Effect.sleep(pollInterval)
        }
      }),

    unit_result: ({ runId }) => unitRun(deps, runId)
  })

// ---- Act tools ----------------------------------------------------------------------------

export const StartedRun = Schema.Struct({
  runId: Schema.String,
  tracePath: Schema.optionalKey(Schema.String),
  pid: Schema.optionalKey(Schema.Int)
})

const startFailures = Schema.Union([
  NotAllowed,
  InvalidKnob,
  UnknownRepo,
  UnknownEpic,
  UnknownRun,
  UnknownFlow,
  ReadFailed,
  FlowLaunchError,
  RunInProgress,
  PersistenceError
])

const StartRunParams = Schema.Struct({
  repo: repoParam,
  flow: Schema.String,
  task: Schema.optional(Schema.String),
  epic: Schema.optional(Schema.String),
  pack: Schema.optional(Schema.String),
  executors: Schema.optional(Schema.Array(Schema.String)),
  coder: Schema.optional(Schema.String),
  judgeRounds: Schema.optional(Schema.Int),
  mergeRevisions: Schema.optional(Schema.Int),
  land: Schema.optional(Schema.String),
  flags: Schema.optional(Schema.Array(Schema.String)),
  requestId: Schema.optional(Schema.String)
})

export const startRunTool = Tool.make("start_run", {
  description:
    "Start a flow by name in the background with typed knobs; returns the run id at once. Repeating a call is safe only with the same requestId, which returns the run it already started; without one, every call starts a new run.",
  parameters: StartRunParams,
  success: StartedRun,
  failure: startFailures
}).annotate(Tool.Destructive, false)

export const stopRunTool = Tool.make("stop_run", {
  description:
    "Stop a run this server started: SIGINT, then SIGTERM after a grace period; returns its final record.",
  parameters: Schema.Struct({ runId: Schema.String }),
  success: OperatorRun,
  failure: Schema.Union([NotAllowed, UnknownRun])
}).annotate(Tool.Destructive, true)

export const retroStartTool = Tool.make("retro_start", {
  description:
    "Start epic-retro for an epic, optionally for one of its recorded runs; the retro report then waits for approve.",
  parameters: Schema.Struct({
    repo: repoParam,
    epic: Schema.String,
    run: Schema.optional(Schema.String)
  }),
  success: StartedRun,
  failure: startFailures
}).annotate(Tool.Destructive, false)

export const approveTool = Tool.make("approve", {
  description:
    "Approve a retro report: ticks its approval marker so the next epic run applies its fixes.",
  parameters: Schema.Struct({
    repo: repoParam,
    kind: Schema.Literals(["retro"]),
    epic: Schema.String,
    id: Schema.String
  }),
  success: Schema.Struct({ path: Schema.String, approved: Schema.Boolean }),
  failure: Schema.Union([
    NotAllowed,
    UnknownRepo,
    UnknownEpic,
    UnknownRun,
    ReadFailed,
    PersistenceError
  ])
}).annotate(Tool.Destructive, false)

const steerFailures = Schema.Union([NotAllowed, UnknownRepo, UnknownEpic, PersistenceError])
const Steered = Schema.Struct({
  /** The command's id: `control_list` and the run's events name it. */
  id: Schema.String,
  epic: Schema.String,
  story: Schema.String
})

export const storyRetryTool = Tool.make("story_retry", {
  description:
    "Ask a live epic run to run a failed story again; stories held behind it are freed. Returns once the command is written: the outcome (applied, refused, expired) is in control_list and in the run's events. With no run live the command expires.",
  parameters: Schema.Struct({
    repo: repoParam,
    epic: Schema.String,
    story: Schema.String,
    requestId: Schema.optional(Schema.String)
  }),
  success: Steered,
  failure: steerFailures
}).annotate(Tool.Destructive, false)

export const storySkipTool = Tool.make("story_skip", {
  description:
    "Ask a live epic run to leave a story out: one not started is not launched, a running one is interrupted, and its dependents wait as they do for a failed story. Returns once the command is written; see control_list for the outcome.",
  parameters: Schema.Struct({
    repo: repoParam,
    epic: Schema.String,
    story: Schema.String,
    reason: Schema.optional(Schema.String),
    requestId: Schema.optional(Schema.String)
  }),
  success: Steered,
  failure: steerFailures
}).annotate(Tool.Destructive, true)

const StartUnitParams = Schema.Struct({
  repo: repoParam,
  /**
   * An absolute path to a worktree of the repository, as `git worktree list`
   * names it; the repository's own checkout when left out.
   */
  path: Schema.optional(Schema.String),
  brief: UnitBrief,
  /** The answer to the question the unit asked: start the same brief again with it. */
  answer: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String)
})

export const StartedUnit = Schema.Struct({
  runId: Schema.String,
  unit: Schema.String,
  /** The checkout the unit runs in. */
  checkout: Schema.String,
  pid: Schema.optionalKey(Schema.Int)
})

const unitStartFailures = Schema.Union([
  NotAllowed,
  UnitNested,
  InvalidKnob,
  UnknownRepo,
  UnknownCheckout,
  UnknownFlow,
  ReadFailed,
  FlowLaunchError,
  RunInProgress,
  PersistenceError
])

export const startUnitTool = Tool.make("start_unit", {
  description:
    "Start one unit (ADR 0066) in the background on a typed brief (code, fix, review or explore), in the repository's checkout or in one of its git worktrees; returns the run id at once. units_wait and unit_result read its UnitResult. One writing unit runs per checkout; review and explore units run beside it. A unit's own agents cannot start units.",
  parameters: StartUnitParams,
  success: StartedUnit,
  failure: unitStartFailures
}).annotate(Tool.Destructive, false)

export const StartUnitsOut = Schema.Struct({
  started: Schema.Array(StartedUnit),
  refused: Schema.Array(
    Schema.Struct({ unit: Schema.String, error: Schema.String, message: Schema.String })
  )
})

export const startUnitsTool = Tool.make("start_units", {
  description:
    "Start several units, one by one as start_unit would, with no scheduling: each is started or refused on its own, and the refusals say why.",
  parameters: Schema.Struct({
    units: Schema.Array(StartUnitParams).check(Schema.isMinLength(1))
  }),
  success: StartUnitsOut,
  failure: Schema.Union([NotAllowed, UnitNested])
}).annotate(Tool.Destructive, false)

export const actToolkit = Toolkit.make(
  startRunTool,
  stopRunTool,
  retroStartTool,
  storyRetryTool,
  storySkipTool,
  startUnitTool,
  startUnitsTool,
  approveTool
)

const knobsOf = (params: typeof StartRunParams.Type): OperatorKnobs => ({
  ...(params.task === undefined ? {} : { task: params.task }),
  ...(params.epic === undefined ? {} : { epic: params.epic }),
  ...(params.pack === undefined ? {} : { pack: params.pack }),
  ...(params.executors === undefined ? {} : { executors: params.executors }),
  ...(params.coder === undefined ? {} : { coder: params.coder }),
  ...(params.judgeRounds === undefined ? {} : { judgeRounds: params.judgeRounds }),
  ...(params.mergeRevisions === undefined ? {} : { mergeRevisions: params.mergeRevisions }),
  ...(params.land === undefined ? {} : { land: params.land }),
  ...(params.flags === undefined ? {} : { flags: params.flags }),
  ...(params.requestId === undefined ? {} : { requestId: params.requestId })
})

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const packPattern = /^[\w.-]+(\/[\w.-]+)?$/u
const branchPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u

const flagPattern = /^--[a-z][a-z0-9-]*(=[A-Za-z0-9][A-Za-z0-9._/-]*)?$/u
const flagValuePattern = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u
/**
 * Flags a client may never pass through `flags`, with or without `=value`.
 * `-C` already fails the shape pattern; it is named so a looser pattern
 * cannot reopen it.
 */
const reservedFlags: ReadonlyArray<string> = [
  // Points the flow at another directory (`FlowArgs.ts`).
  "--repo",
  // Alias of --repo in the flow argument parser.
  "-C",
  // Reads the prompt from any file on the server.
  "--prompt-file",
  // Typed knob: epic.
  "--epic",
  // Typed knob: land.
  "--land",
  // Typed knob: judgeRounds.
  "--judge-rounds",
  // Typed knob: mergeRevisions.
  "--merge-revisions",
  // Lets soap flows send mutating calls to a real ESB.
  "--allow-mutating",
  // Auto-confirms prompts a human is meant to answer.
  "--yes",
  // Selects which environment's credentials a flow uses.
  "--env",
  // A filesystem path in epic-design.
  "--target"
]

const reservedFlagOf = (entry: string): string | undefined =>
  reservedFlags.find((flag) => entry === flag || entry.startsWith(`${flag}=`))

/** Why a flags list is refused, or undefined when every entry has a safe shape. */
const flagsProblem = (flags: ReadonlyArray<string>): string | undefined => {
  let previousWasFlag = false
  for (const entry of flags) {
    const reserved = reservedFlagOf(entry)
    if (reserved !== undefined) return `${reserved} may not be passed through flags`
    const flag = flagPattern.exec(entry)
    if (flag !== null) {
      previousWasFlag = flag[1] === undefined
      continue
    }
    if (!previousWasFlag || !flagValuePattern.test(entry)) {
      return "every entry must be a --flag[=value] or a plain value right after a flag"
    }
    previousWasFlag = false
  }
  return undefined
}

const invalid = (knob: string, message: string): Effect.Effect<never, InvalidKnob> =>
  Effect.fail(InvalidKnob.make({ knob, message }))

/**
 * Every client value that reaches the flow's argv or environment, checked
 * before the supervisor sees it. Names stay names, never paths or flags:
 * `pack` is a kit or kit/pack name (no `.`/`..` segment), `epic`, `coder` and
 * executors are ids, `land` is a branch name. `task` is the flow's first
 * positional argument, so it may not start with `-` (it would parse as a
 * flag) or `@` (the flow parser reads `@<path>` as a prompt file on the
 * server). `flags` is an allowlist of shapes: `--flag[=value]`, or a plain
 * value right after a flag, never a reserved flag (`reservedFlags`).
 */
export const validateKnobs = (knobs: OperatorKnobs): Effect.Effect<OperatorKnobs, InvalidKnob> => {
  if (
    knobs.pack !== undefined &&
    (!packPattern.test(knobs.pack) ||
      knobs.pack.split("/").some((segment) => segment === "." || segment === ".."))
  ) {
    return invalid("pack", "pack must be a kit or kit/pack name, not a path")
  }
  if (knobs.epic !== undefined && !namePattern.test(knobs.epic)) {
    return invalid("epic", "epic must be an epic id")
  }
  if (knobs.coder !== undefined && !namePattern.test(knobs.coder)) {
    return invalid("coder", "coder must be an executor or connector id")
  }
  if (knobs.executors?.some((id) => !namePattern.test(id)) === true) {
    return invalid("executors", "every executor must be an executor id")
  }
  if (knobs.land !== undefined && !branchPattern.test(knobs.land)) {
    return invalid("land", "land must be a branch name")
  }
  const nonNegative = (value: number | undefined) =>
    value === undefined || (Number.isInteger(value) && value >= 0)
  if (!nonNegative(knobs.judgeRounds)) {
    return invalid("judgeRounds", "judgeRounds must be an integer of 0 or more")
  }
  if (!nonNegative(knobs.mergeRevisions)) {
    return invalid("mergeRevisions", "mergeRevisions must be an integer of 0 or more")
  }
  if (knobs.task !== undefined && (knobs.task.startsWith("-") || knobs.task.startsWith("@"))) {
    return invalid("task", "task must not start with '-' or '@'")
  }
  const problem = knobs.flags === undefined ? undefined : flagsProblem(knobs.flags)
  if (problem !== undefined) return invalid("flags", problem)
  return Effect.succeed(knobs)
}

/** A run or retro id names one file, never a path. */
const isPlainId = (id: string): boolean => /^[\w.-]+$/u.test(id) && id !== "." && id !== ".."

export const actHandlers = (
  deps: OperatorDeps
): Toolkit.HandlersFrom<Toolkit.Tools<typeof actToolkit>> => {
  const requireRun = deps.config.allowRun
    ? Effect.void
    : Effect.fail(NotAllowed.make({ message: "this server was not started with --allow-run" }))
  const requireApprove = deps.config.allowApprove
    ? Effect.void
    : Effect.fail(NotAllowed.make({ message: "this server was not started with --allow-approve" }))

  const startFlow = (
    repo: Repo,
    name: string,
    knobs: OperatorKnobs,
    unit: Pick<StartRun, "checkout" | "unit"> = {}
  ) =>
    Effect.gen(function* () {
      const flows = yield* deps.flows(repo.path).pipe(Effect.mapError(readFailed))
      const flow = flows.find((candidate) => candidate.name === name)
      if (flow === undefined) {
        return yield* UnknownFlow.make({
          message: `unknown flow '${name}' in ${repo.id}: list_flows names the flows it can start`
        })
      }
      return yield* deps.supervisor.start({
        repo,
        flow: { name: flow.name, path: flow.path },
        knobs,
        baseEnvironment: deps.environment,
        ...unit
      })
    })

  const started = (run: OperatorRun) => ({
    runId: run.runId,
    ...(run.tracePath === undefined ? {} : { tracePath: run.tracePath }),
    ...(run.pid === undefined ? {} : { pid: run.pid })
  })

  /**
   * The checkout a unit runs in. A client names no path but a worktree that
   * `git worktree list` lists for the repository (ADR 0066 decision 11).
   */
  const checkoutFor = (repo: Repo, path: string | undefined) =>
    Effect.gen(function* () {
      if (path === undefined) return repo.path
      const refused = UnknownCheckout.make({
        message: `${path} is not a checkout of ${repo.id}: a unit runs in a worktree \`git worktree list\` names for it`
      })
      const real = isAbsolute(path) ? deps.realPath(path) : undefined
      if (real === undefined) return yield* refused
      const listed = yield* deps.worktrees(repo.path)
      if (!listed.includes(real)) return yield* refused
      return real === deps.realPath(repo.path) ? repo.path : real
    })

  const startUnit = (params: typeof StartUnitParams.Type) =>
    Effect.gen(function* () {
      const repo = yield* resolveRepo(deps.config, params.repo)
      const { brief } = params
      // The brief's names reach the flow's environment: names, never paths.
      yield* validateKnobs({
        ...(brief.pack === undefined ? {} : { pack: brief.pack }),
        ...(brief.coder === undefined ? {} : { coder: brief.coder })
      })
      const checkout = yield* checkoutFor(repo, params.path)
      const run = yield* startFlow(
        repo,
        "unit",
        params.requestId === undefined ? {} : { requestId: params.requestId },
        {
          ...(checkout === repo.path ? {} : { checkout }),
          unit: { brief, ...(params.answer === undefined ? {} : { answer: params.answer }) }
        }
      )
      return {
        runId: run.runId,
        unit: brief.id,
        checkout,
        ...(run.pid === undefined ? {} : { pid: run.pid })
      }
    })

  // No unit starts a unit (ADR 0066 decision 9), whichever way it asks.
  const unitsAllowed = Effect.andThen(requireRun, refuseNested(deps.environment))

  // Whoever may start and stop a run may steer it (ADR 0057).
  const steer = (
    repoId: string | undefined,
    epic: string,
    command: ControlAction,
    requestId: string | undefined
  ) =>
    Effect.gen(function* () {
      yield* requireRun
      const repo = yield* resolveRepo(deps.config, repoId)
      yield* epicDirOf(deps, repo, epic)
      const written = yield* deps.control(repo.path).submit(epic, {
        by: "mcp",
        command,
        ...(requestId === undefined ? {} : { id: requestId })
      })
      return { id: written.id, epic, story: written.command.story }
    })

  return actToolkit.of({
    start_run: (params) =>
      Effect.gen(function* () {
        yield* requireRun
        const repo = yield* resolveRepo(deps.config, params.repo)
        const knobs = yield* validateKnobs(knobsOf(params))
        return started(yield* startFlow(repo, params.flow, knobs))
      }),

    stop_run: ({ runId }) => Effect.andThen(requireRun, deps.supervisor.stop(runId)),

    retro_start: ({ repo: repoId, epic, run }) =>
      Effect.gen(function* () {
        yield* requireRun
        const repo = yield* resolveRepo(deps.config, repoId)
        const dir = yield* epicDirOf(deps, repo, epic)
        if (run !== undefined) {
          const recorded = yield* readEpicRunsStrict(deps.files, dir)
          if (!recorded.some((entry) => entry.runId === run)) {
            return yield* UnknownRun.make({
              message: `epic '${epic}' has no recorded run '${run}'`
            })
          }
        }
        // The client's values, checked like start_run's; the --epic flag itself is ours.
        yield* validateKnobs({ epic, ...(run === undefined ? {} : { flags: ["--run", run] }) })
        return started(
          yield* startFlow(repo, "epic-retro", {
            flags: ["--epic", epic, ...(run === undefined ? [] : ["--run", run])]
          })
        )
      }),

    start_unit: (params) => Effect.andThen(unitsAllowed, startUnit(params)),

    start_units: ({ units }) =>
      Effect.gen(function* () {
        yield* unitsAllowed
        const outcomes = yield* Effect.forEach(units, (params) =>
          startUnit(params).pipe(
            Effect.map((unit) => ({ _tag: "Started" as const, unit })),
            Effect.catch((error) =>
              Effect.succeed({
                _tag: "Refused" as const,
                refusal: { unit: params.brief.id, error: error._tag, message: error.message }
              })
            )
          )
        )
        return {
          started: outcomes.flatMap((outcome) =>
            outcome._tag === "Started" ? [outcome.unit] : []
          ),
          refused: outcomes.flatMap((outcome) =>
            outcome._tag === "Refused" ? [outcome.refusal] : []
          )
        }
      }),

    story_retry: ({ repo, epic, story, requestId }) => steer(repo, epic, retryOf(story), requestId),

    story_skip: ({ repo, epic, story, reason, requestId }) =>
      steer(repo, epic, skipOf(story, reason ?? "skipped by the operator"), requestId),

    approve: ({ repo: repoId, epic, id }) =>
      Effect.gen(function* () {
        yield* requireApprove
        const repo = yield* resolveRepo(deps.config, repoId)
        const dir = yield* epicDirOf(deps, repo, epic)
        const unknown = UnknownRun.make({ message: `no retro '${id}' for epic '${epic}'` })
        if (!isPlainId(id)) return yield* unknown
        const path = retroPaths(dir, id).report
        const markdown = yield* deps.files.read(path).pipe(Effect.mapError(readFailed))
        if (markdown === undefined) return yield* unknown
        const approved = approveMarkdown(markdown)
        if (approved !== markdown) yield* deps.files.writeAtomic(path, approved)
        return { path, approved: retroApprovalOf(approved).approved }
      })
  })
}
