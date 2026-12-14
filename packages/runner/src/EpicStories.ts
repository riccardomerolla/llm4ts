// Shared core of the epic-stories flow (ADR 0013): the operator flags, the
// story-plan generator prompt and schema, the story judge, the gate runner,
// and seat selection. The executor itself is `@llm4ts/flow/Stories`.
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Clock from "effect/Clock"
import * as Console from "effect/Console"
import {
  judgeVerdictPath,
  releaseFrozenTests,
  reviewStatePath,
  StoryState,
  StoryStateVersion,
  type EpicReport,
  StoryTuning,
  type StoryTuningShape,
  storiesOptions,
  implementStoriesFlow,
  type StoriesOptions,
  type StorySeats,
  StoryGateRunnerLive,
  StoryJudgeLive,
  StoryTestGateLive,
  StoryWorktreeSetupLive,
  StorySupervisorLive
} from "@llm4ts/flow/Stories"
import { loadVersioned, makePlanStore, type PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { Plan, Task } from "@llm4ts/flow/Plan"
import { settingValue, settingGiven } from "@llm4ts/flow/Settings"
import { storySupervisor } from "./EpicStoriesSupervisor.ts"
import { ProcessExecutor, type ProcessExecutorShape } from "@llm4ts/core/ProcessExecutor"
import { builtinSpecs, toolBrief } from "./Tools.ts"
import { readdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { type LlmServiceShape } from "@llm4ts/core/LlmService"
import { TokenUsage } from "@llm4ts/core/Models"
import { cap, budget } from "@llm4ts/flow/Context"
import {
  EpicUnfinished,
  EpicCheckoutDirty,
  RefineRefused,
  type FlowError,
  type PersistenceError,
  type StoryPlanInvalid
} from "@llm4ts/flow/FlowError"
import { Info, type FlowEventsShape } from "@llm4ts/flow/FlowEvents"
import { nodePreflight } from "@llm4ts/flow/NodePreflight"
import { applyApprovedRetros } from "@llm4ts/flow/Retro"
import { statusPaths, type GitToolShape } from "@llm4ts/flow/GitTool"
import { TranscriptEntry } from "@llm4ts/flow/Transcript"
import { runAction } from "@llm4ts/flow/RefineRound"
import { EpicRun, appendEpicRun, readEpicRuns } from "@llm4ts/flow/EpicRuns"
import { compactGateArtifacts, gatesIn, type GateRunOptions } from "@llm4ts/flow/Gates"
import { loadTranscript, nodeTranscriptFiles } from "./Transcripts.ts"
import { type StoryPlan, makeStoryPlanStore, validateStoryPlan } from "@llm4ts/flow/StoryPlan"
import { defaultOrientationChars, orientationChars, orientationOf } from "@llm4ts/flow/Orientation"
import { CliConnectorConfig, type ApiConnectorConfig } from "@llm4ts/core/ConnectorConfig"
import { makeLocalBoardSync } from "@llm4ts/flow/BoardSync"
import { estimatedUsageOptionsFromEnv, makeEstimatedUsageMeter } from "@llm4ts/flow/EstimatedUsage"
import { landEpic } from "@llm4ts/flow/Landing"
import {
  asReadOnly,
  nodePlainFileStore,
  nodeProcessExecutor,
  resolveFlowInput,
  runNode,
  stage,
  type FlowLlmError,
  type ReviewResult,
  FlowAborted,
  ScriptUsage
} from "./index.ts"
import {
  claude,
  judgmentConnectorFromEnvironment,
  pi,
  seatsFromEnvironment,
  withSeatSettings
} from "./Connectors.ts"
import { verifyBlockedOn } from "./EpicStoriesBlocked.ts"
import {
  chooseEpic,
  epicDirs,
  epicsDir,
  listBriefs,
  listEpics,
  plannerInput,
  renderEpicList,
  roundDir,
  roundProgress,
  type EpicSummary
} from "./EpicStoriesEpics.ts"
import {
  type EpicArgs,
  deferFindingsEnabled,
  deferredFeedback,
  epicUsage,
  mergeRevisionsOption,
  parseEpicArgs,
  reviewOptions,
  taskConcurrencyOption,
  storySizeOf
} from "./EpicStoriesFlags.ts"
import {
  type SelectedGates,
  appScripts,
  epicGateCommands,
  fixPromptOptions,
  gateListMessage,
  gateRunOptions,
  reviewFixer,
  reviewVotes,
  selectedPack,
  slowTurnOption,
  stallOptions,
  testGateCommand,
  withoutTestGate,
  type EpicGateCommands
} from "./EpicStoriesGates.ts"
import { judgeStory } from "./EpicStoriesJudge.ts"
import {
  epicIdFor,
  generateStoryPlan,
  pruneUnknownAnchors,
  type StorySize
} from "./EpicStoriesPlan.ts"
import { epicOnDisk, landRounds, planRound, refineEpic } from "./EpicStoriesRefine.ts"
import {
  awaitServer,
  httpProbe,
  localCoderServer,
  serverHealthUrl,
  worktreeRootFor
} from "./EpicStoriesSeats.ts"
import {
  appDirFor,
  inAppDir,
  setupAgentEnabled,
  setupIn,
  worktreeSetupCommand
} from "./EpicStoriesSetup.ts"
export {
  storySupervisor,
  supervisorFailurePrompt,
  supervisorPlanJsonSchema,
  supervisorSlowTurnPrompt,
  supervisorStallPrompt
} from "./EpicStoriesSupervisor.ts"

export {
  storySizeOf,
  epicUsage,
  parseEpicArgs,
  mergeRevisionsOption,
  taskConcurrencyOption,
  deferFindingsEnabled,
  deferredFeedback,
  judgeRoundsOption,
  reviewOptions,
  type EpicArgs
} from "./EpicStoriesFlags.ts"
export {
  roundDir,
  loadRounds,
  roundProgress,
  epicsDir,
  listEpics,
  renderEpicList,
  epicDirs,
  listBriefs,
  loadBriefs,
  plannerInput,
  chooseEpic,
  type EpicSummary,
  type RoundOnDisk,
  type EpicChoice,
  type BriefSummary
} from "./EpicStoriesEpics.ts"
export {
  localCoderServer,
  worktreeRootFor,
  serverHealthUrl,
  defaultRecoveryTiming,
  awaitServer,
  httpProbe,
  type RecoveryTiming
} from "./EpicStoriesSeats.ts"
export { blockedVerdictJsonSchema, verifyBlockedOn } from "./EpicStoriesBlocked.ts"
export {
  maxAcceptance,
  oversizedStories,
  storySizeRules,
  type StorySize,
  epicIdFor,
  storyJsonSchema,
  storyPlanJsonSchema,
  storyPlanInstructions,
  orientationBlock,
  generateStoryPlan,
  testOnlyStories,
  pruneUnknownAnchors
} from "./EpicStoriesPlan.ts"
export {
  refinePlanInstructions,
  generateRefineProposal,
  planRound,
  refineEpic,
  epicOnDisk,
  landRounds,
  type RefinePlanInputs,
  type PlanRoundDeps
} from "./EpicStoriesRefine.ts"
export {
  storyDimensions,
  judgeSeverity,
  judgedDimensionsOf,
  testsDeferredLines,
  foundationLines,
  deferTestsLines,
  storyJudgeQuery,
  judgeStory,
  type JudgeBar
} from "./EpicStoriesJudge.ts"
export {
  appDirFor,
  inAppDir,
  defaultWorktreeSetup,
  worktreeSetupCommand,
  setupAgentEnabled,
  output,
  setupIn
} from "./EpicStoriesSetup.ts"
export {
  defaultGateCommands,
  appScripts,
  gateCommands,
  selectedPack,
  epicGateCommands,
  gateListMessage,
  gateTimeoutSeconds,
  gateTailChars,
  reviewVotes,
  reviewFixer,
  stallOptions,
  gateRunOptions,
  testGateCommand,
  withoutTestGate,
  fixPromptOptions,
  gatesIn,
  type EpicGateCommands,
  type SelectedGates
} from "./EpicStoriesGates.ts"

/** Sums two meters into one per-story estimate. */
export const combineTotals = (
  first: Effect.Effect<TokenUsage | undefined>,
  second: Effect.Effect<TokenUsage | undefined>
): Effect.Effect<TokenUsage | undefined> =>
  Effect.map(Effect.all([first, second]), ([left, right]) => {
    if (left === undefined) return right
    if (right === undefined) return left
    const cost = [left.costUsd, right.costUsd].flatMap((value) =>
      value === undefined ? [] : [value]
    )
    return TokenUsage.make({
      prompt: left.prompt + right.prompt,
      completion: left.completion + right.completion,
      total: left.total + right.total,
      ...(cost.length === 0 ? {} : { costUsd: cost.reduce((sum, value) => sum + value, 0) })
    })
  })

export type StoryJudge = NonNullable<StoriesOptions["judge"]>

/** What a story judge is built from, once per run. */
export interface StoryJudgeContext {
  readonly plan: StoryPlan
  readonly budget: number
  /** The metered reasoning seat; a roster's judge seat wins per story when present. */
  readonly reasoning: LlmServiceShape
  readonly events: FlowEventsShape
  readonly files: PlainFileStoreShape
  readonly houseRules: string
}

/**
 * Transcripts are on by default for epic-stories: a slow story is only
 * explainable from them. `LLM4TS_TRANSCRIPT=off` (or `0`, `false`, `no`)
 * turns them off; an explicit value is never overridden.
 */
export const storiesEnvironment = (
  environment: Readonly<Record<string, string | undefined>>
): Readonly<Record<string, string | undefined>> =>
  settingGiven("LLM4TS_TRANSCRIPT", environment)._tag === "Unset"
    ? { ...environment, LLM4TS_TRANSCRIPT: "on" }
    : environment

const decodeTranscriptLine = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptEntry))
const encodeTranscriptLine = Schema.encodeSync(Schema.fromJsonString(TranscriptEntry))

/** The entry with its content removed; `undefined` for a reply, which is only content. */
const compactedEntry = (entry: TranscriptEntry): TranscriptEntry | undefined => {
  switch (entry._tag) {
    case "Call": {
      const { system: _system, ...rest } = entry
      return { ...rest, input: "" }
    }
    case "Tool":
      return { ...entry, args: "" }
    case "ToolResult":
      return { ...entry, output: "" }
    case "Reply":
      return undefined
    case "End":
      return entry
  }
}

export interface CompactedTranscripts {
  /** Runs that had transcripts to compact. */
  readonly runs: number
  /** Lines no entry could be read from (a torn write): dropped, since they may hold content. */
  readonly unreadable: number
}

/**
 * Rewrites the transcripts of these runs keeping their shape — calls, roles,
 * executors, tool names, timings — and dropping every input, reply, tool
 * argument and output, so a landed epic keeps no copy of its customer code
 * yet `llm4ts profile` and a retro can still see how each story went.
 */
export const compactTranscripts = (
  workDir: string,
  runIds: ReadonlyArray<string>
): Effect.Effect<CompactedTranscripts> =>
  Effect.reduce(
    runIds,
    (): CompactedTranscripts => ({ runs: 0, unreadable: 0 }),
    (compacted, runId) => {
      const directory = join(workDir, ".llm4ts", "transcripts", runId)
      return Effect.gen(function* () {
        yield* Effect.tryPromise(() => stat(directory))
        const names = yield* Effect.tryPromise(() => readdir(directory))
        let unreadable = 0
        for (const name of names.filter((candidate) => candidate.endsWith(".jsonl"))) {
          const path = join(directory, name)
          const text = yield* Effect.tryPromise(() => readFile(path, "utf8"))
          const lines = text
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .flatMap((line) => {
              const decoded = decodeTranscriptLine(line)
              if (decoded._tag === "None") {
                unreadable += 1
                return []
              }
              const kept = compactedEntry(decoded.value)
              return kept === undefined ? [] : [encodeTranscriptLine(kept)]
            })
          yield* Effect.tryPromise(() =>
            writeFile(path, lines.length === 0 ? "" : `${lines.join("\n")}\n`, { mode: 0o600 })
          )
        }
        return { runs: compacted.runs + 1, unreadable: compacted.unreadable + unreadable }
      }).pipe(Effect.orElseSucceed(() => compacted))
    }
  )

/**
 * LLM4TS_STORY_CONTEXT_CHARS: how much of the code a story starts from its
 * coder sees up front (0 leaves it out); the executor's default otherwise.
 */
export const storyContextChars = (
  environment: Readonly<Record<string, string | undefined>>
): { readonly contextChars?: number } => {
  const given = settingGiven("LLM4TS_STORY_CONTEXT_CHARS", environment)
  return given._tag === "Read" ? { contextChars: given.value } : {}
}

/**
 * The repository as the planner and every coder see it before they look: a
 * digest of the epic checkout's tracked files (`orientationOf`), no model
 * call, within LLM4TS_ORIENTATION_CHARS.
 */
export const orientationFor = (
  git: GitToolShape,
  files: PlainFileStoreShape,
  workDir: string,
  appDir: string,
  environment: Readonly<Record<string, string | undefined>>
): Effect.Effect<string | undefined, FlowError> =>
  Effect.gen(function* () {
    const chars = orientationChars(environment).orientationChars ?? defaultOrientationChars
    if (chars <= 0) {
      return undefined
    }
    const tracked = yield* git.listFiles(["."])
    const manifest =
      appDir === "." ? join(workDir, "package.json") : join(workDir, appDir, "package.json")
    const packageJson = yield* Effect.orElseSucceed(files.read(manifest), () => undefined)
    return orientationOf({
      files: tracked,
      ...(packageJson === undefined ? {} : { packageJson }),
      appDir,
      budget: chars
    })
  })

/** Today's story judge: the rubric judge over the four dimensions. */
export const rubricStoryJudge =
  (context: StoryJudgeContext): StoryJudge =>
  (story, diff, seats, subject) =>
    judgeStory(
      // The story's own seat, not the run's: its time counts for the story.
      // And the judge seat, never the writing reasoner: a judge reads.
      seats.context.roster?.forRole("judge") ?? seats.context.judge ?? seats.context.reasoning,
      story,
      diff,
      context.budget,
      context.plan,
      subject
    )

/** The rubric judge under `--defer-tests` (ADR 0045): `tests` is scored, never a finding. */
export const deferringTestsJudge =
  (context: StoryJudgeContext): StoryJudge =>
  (story, diff, seats, subject) =>
    judgeStory(
      seats.context.roster?.forRole("judge") ?? seats.context.judge ?? seats.context.reasoning,
      story,
      diff,
      context.budget,
      context.plan,
      subject,
      { deferTests: true }
    )

/** What a policy sees of one round the executor runs: the epic's own plan or one refine round. */
export interface EpicRound {
  readonly plan: StoryPlan
  /** The round's state folder (the epic's, or `rounds/<n>`). */
  readonly stateDir: string
  /** The epic's own state folder, where `plan.md` lives. */
  readonly epicStateDir: string
  /** The epic checkout. */
  readonly workDir: string
  readonly appDir: string
  readonly files: PlainFileStoreShape
  readonly events: FlowEventsShape
  /** The test gate alone, in a directory; absent when the gates name none. */
  readonly testGate:
    | ((workDir: string, events?: FlowEventsShape) => Effect.Effect<ReviewResult, FlowError>)
    | undefined
  /** What runs a command for this round; absent, Node's own executor. */
  readonly processes?: ProcessExecutorShape
}

/** What the planner is given; a policy's own generator reads the same. */
export interface PlanInputs {
  readonly reasoning: LlmServiceShape
  readonly events: FlowEventsShape
  readonly epic: string
  readonly epicId: string
  readonly guidance: string
  readonly brief: string | undefined
  readonly orientation: string | undefined
  /** How big the stories should be (ADR 0063); a generator of its own may ignore it. */
  readonly storySize: StorySize
  readonly files: PlainFileStoreShape
  readonly stateDir: string
}

/** A unit's state folders, the epic's and then each planned round's (ADR 0021). */
export const unitStateDirs = (
  files: PlainFileStoreShape,
  epicStateDir: string
): Effect.Effect<ReadonlyArray<string>, PersistenceError> =>
  Effect.gen(function* () {
    const dirs = [epicStateDir]
    for (let round = 1; ; round += 1) {
      const dir = join(epicStateDir, "rounds", String(round))
      if ((yield* files.read(join(dir, "plan.md"))) === undefined) {
        return dirs
      }
      dirs.push(dir)
    }
  })

/** The executor options a flow built on this spine may set (ADR 0042). */
export type StoriesPolicy = Partial<
  Pick<
    StoriesOptions,
    | "redPhase"
    | "taskTests"
    | "planTasks"
    | "reviewers"
    | "maxRounds"
    | "reviewRounds"
    | "taskConcurrency"
    | "deferNonBlocking"
    | "judgeBar"
  >
>

export interface EpicStoriesOptions {
  /** The flags to parse; default the process's own. */
  readonly argv?: ReadonlyArray<string>
  /** The settings to read; default the process's own environment. */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /**
   * The folder of the flow that runs this program: built-in kits are looked
   * for from there. A flow passes `import.meta.dirname`.
   */
  readonly flowDir?: string
  /** The story judge; absent, stories merge on their gates alone (epic-mvp). */
  readonly storyJudge?: (context: StoryJudgeContext) => StoryJudge
  /** Narrows the run's resolved gates (ADR 0043); absent, every gate runs. */
  readonly selectGates?: (commands: ReadonlyArray<ReadonlyArray<string>>) => SelectedGates
  /** Checks the environment before any seat is resolved. */
  readonly preflight?: (
    environment: Readonly<Record<string, string | undefined>>
  ) => Effect.Effect<void, ScriptUsage>
  /** Writes the story plan in place of the default planner. */
  readonly generatePlan?: (
    inputs: PlanInputs
  ) => Effect.Effect<StoryPlan, FlowLlmError | PersistenceError>
  /** Rules on top of the plan's own, checked on every run (a hand-edited plan too). */
  readonly checkPlan?: (plan: StoryPlan) => Effect.Effect<StoryPlan, StoryPlanInvalid>
  /** Executor options for each round, over the defaults. */
  readonly stories?: (round: EpicRound) => StoriesPolicy
  /** After the executor finishes a round: the flow's own verdict on it. */
  readonly afterUnit?: (round: EpicRound, report: EpicReport) => Effect.Effect<void, FlowError>
  /** Before `--land`: refuse when the flow's own bar is not met. */
  readonly beforeLand?: (
    epicStateDir: string,
    files: PlainFileStoreShape
  ) => Effect.Effect<void, FlowError>
  /** With `--refine`: the feedback planned, from the epic's folder and the text given. */
  readonly refineFeedback?: (
    epicStateDir: string,
    text: string,
    files: PlainFileStoreShape
  ) => Effect.Effect<string, PersistenceError>
  /**
   * Resolve the judgment seat from LLM4TS_JUDGMENT_PROVIDER / _MODEL (ADR
   * 0017) and pass it to the runner. Off, the runner derives one from the
   * reasoning seat — what epic-stories has always done.
   */
  readonly judgmentFromEnvironment?: boolean
  /** Write every JudgmentObserved to .llm4ts/judgments/<consumer>.jsonl. */
  readonly judgmentLog?: boolean
  /**
   * The rescue (ADR 0054): a story its last round would fail gets one turn
   * by the judge's agent, with write access, before it fails.
   */
  readonly rescue?: boolean
  /**
   * The supervisor (ADR 0063): a failed story is read against the whole
   * epic, given tasks and advice and retried once; a review that is not
   * converging gets one note.
   */
  readonly supervisor?: boolean
}

/** The runner options the two flags above add; empty when neither is set. */
export const epicRunnerOptions = Effect.fn("epic-stories.runnerOptions")(function* (
  options: EpicStoriesOptions,
  environment: Readonly<Record<string, string | undefined>>
): Effect.fn.Return<
  { readonly judgment?: ApiConnectorConfig; readonly judgmentLog?: boolean },
  ScriptUsage
> {
  const judgment =
    options.judgmentFromEnvironment === true
      ? yield* judgmentConnectorFromEnvironment(environment)
      : undefined
  return {
    ...(judgment === undefined ? {} : { judgment }),
    ...(options.judgmentLog === true ? { judgmentLog: true } : {})
  }
})

/**
 * Everything a run takes from its flags and its environment, read once at
 * the entry. Each value comes through the settings registry, which is the
 * decoder; nothing below `runEpicStories`'s first lines reads the process.
 */
export interface EpicSettings {
  readonly flags: EpicArgs
  /**
   * Handed on only to what resolves its own settings from it: the pack, the
   * seats, the runner, a policy's preflight, and the readers that need the
   * checkout or the pack beside it (the app directory, the worktree root,
   * the setup and gate commands).
   */
  readonly environment: Readonly<Record<string, string | undefined>>
  /** `--defer-findings` or `LLM4TS_DEFER_FINDINGS` (ADR 0031). */
  readonly deferring: boolean
  /** `--story-size` or `LLM4TS_STORY_SIZE` (ADR 0063). */
  readonly storySize: StorySize
  /** `LLM4TS_SUPERVISOR_UNFREEZE`: the supervisor may release a frozen red test (ADR 0064). */
  readonly supervisorUnfreeze: boolean
  readonly estimate: ReturnType<typeof estimatedUsageOptionsFromEnv>
  /** Characters of a diff the judge reads. */
  readonly contextBudget: number
  readonly gateRun: GateRunOptions
  /** `LLM4TS_SETUP_AGENT`: a failed worktree setup gets one coder turn. */
  readonly setupAgent: boolean
  /** The executor's tuning, provided around it as `StoryTuning` rather than passed through. */
  readonly tuning: StoryTuningShape
  /** The executor options the flags and the environment set; a flow's policy goes over them. */
  readonly executor: Pick<
    StoriesOptions,
    | "reviewAt"
    | "reviewRounds"
    | "judgeRounds"
    | "mergeRevisions"
    | "taskConcurrency"
    | "deferNonBlocking"
    | "failFast"
  >
}

export const epicSettingsOf = (
  flags: EpicArgs,
  environment: Readonly<Record<string, string | undefined>>
): EpicSettings => {
  const deferring = deferFindingsEnabled(flags.deferFindings, environment)
  return {
    flags,
    environment,
    deferring,
    storySize: storySizeOf(flags.storySize, environment),
    supervisorUnfreeze: settingValue("LLM4TS_SUPERVISOR_UNFREEZE", environment),
    estimate: estimatedUsageOptionsFromEnv(environment),
    contextBudget: budget(environment),
    gateRun: gateRunOptions(environment),
    setupAgent: setupAgentEnabled(environment),
    tuning: {
      fix: fixPromptOptions(environment),
      ...reviewVotes(environment),
      ...reviewFixer(environment),
      stall: stallOptions(environment),
      ...slowTurnOption(environment),
      ...storyContextChars(environment)
    },
    executor: {
      ...reviewOptions(flags.reviewAt, flags.reviewRounds, environment),
      ...mergeRevisionsOption(flags.mergeRevisions, environment),
      ...taskConcurrencyOption(flags.taskConcurrency, environment),
      ...(deferring ? { deferNonBlocking: true } : {}),
      failFast: flags.failFast
    }
  }
}

export const defaultEpic =
  "Add the retail customer's current account (Conto) with balance and movements, and wire " +
  "transfers (Bonifico) with beneficiary, review, SCA confirmation, and history."

/**
 * What a run was asked to do, settled before any seat is resolved: the epic
 * (the text given, `--epic`, or the one not landed yet), the feedback when
 * `--refine` gave some, and the action (ADR 0021): the plan's stories, the
 * open refine round, a new round, or the landing. A refusal fails here.
 */
export const chooseRun = Effect.fnUntraced(function* (deps: {
  readonly options: Pick<EpicStoriesOptions, "refineFeedback">
  readonly flags: EpicArgs
  readonly files: PlainFileStoreShape
  /** The repository and the text on the command line. */
  readonly given: { readonly workDir: string; readonly workspace: string; readonly prompt: string }
  readonly epics: ReadonlyArray<EpicSummary>
}) {
  const { options, flags, files, given, epics } = deps
  // With `--refine` the text is feedback on a finished epic, never an epic's text.
  const text = flags.refine ? given.prompt.trim() : ""
  const choice = yield* chooseEpic({
    text: flags.refine ? "" : given.prompt,
    epic: flags.epic,
    epics,
    briefs: yield* listBriefs(files, given.workDir, yield* epicDirs(given.workDir)),
    defaultEpic
  })
  const refined = flags.refine ? yield* refineEpic(choice) : undefined
  const feedback =
    refined !== undefined && options.refineFeedback !== undefined
      ? yield* options.refineFeedback(join(epicsDir(given.workDir), refined.dir), text, files)
      : text
  const existing = epicOnDisk(choice, epics)
  const rounds = existing?.rounds ?? []
  const action =
    existing !== undefined
      ? runAction({
          planned: true,
          stories: existing.stories,
          merged: existing.merged,
          landed: existing.landed,
          rounds: roundProgress(rounds),
          refine: flags.refine,
          feedback,
          land: flags.land !== undefined
        })
      : flags.land !== undefined
        ? { _tag: "Land" as const }
        : { _tag: "RunPlan" as const }
  if (action._tag === "Refused") {
    return yield* RefineRefused.make({
      epicId: existing?.epicId ?? "",
      reason: action.reason
    })
  }
  if (action._tag === "Usage") {
    return yield* ScriptUsage.make({ message: `${action.message}\n${epicUsage}` })
  }
  const input = {
    ...given,
    prompt:
      choice._tag === "Existing"
        ? choice.epic.epic
        : choice._tag === "Brief"
          ? choice.request
          : choice.prompt
  }
  // A new epic's id (and state folder) is derived from its text; an existing
  // one keeps its folder, whatever text is on the command line.
  const epicId =
    choice._tag === "Existing"
      ? choice.epic.dir
      : choice._tag === "Brief"
        ? choice.dir
        : epicIdFor(input.prompt)
  return {
    choice,
    action,
    feedback,
    rounds,
    existing,
    input,
    epicId,
    stateDir: join(epicsDir(input.workDir), epicId)
  }
})

/** What `chooseRun` settled. */
type ChosenRun = Effect.Success<ReturnType<typeof chooseRun>>

/**
 * What the steps of one run share once its story plan is loaded: the flow's
 * options, the run's settings, the seats, the epic and its plan. Built once
 * in `runEpicStories`; each step below takes what it needs from it.
 */
interface EpicProgram {
  readonly options: EpicStoriesOptions
  readonly flags: EpicArgs
  readonly settings: EpicSettings
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly files: PlainFileStoreShape
  /** What runs the gates and the worktree setup: the `ProcessExecutor` service, Node's by default. */
  readonly processes: ProcessExecutorShape
  /** The runner's context for the epic checkout. */
  readonly context: Parameters<Parameters<typeof runNode>[1]>[0]
  readonly events: FlowEventsShape
  readonly action: ChosenRun["action"]
  readonly feedback: string
  readonly rounds: ChosenRun["rounds"]
  readonly input: ChosenRun["input"]
  readonly epicId: string
  /** The epic's state folder. */
  readonly stateDir: string
  readonly pack: Effect.Success<ReturnType<typeof selectedPack>>
  readonly localServer: ReturnType<typeof localCoderServer>
  readonly reasoningMeter: Effect.Success<ReturnType<typeof makeEstimatedUsageMeter>>
  /** The target's CONTRIBUTING.md, capped. */
  readonly guidance: string
  readonly appDir: string
  readonly orientation: string | undefined
  /** The epic's own story plan. */
  readonly plan: StoryPlan
  readonly epicBranch: string
  /** What approved retros changed, when any applied to this run's unit. */
  readonly applied: Effect.Success<ReturnType<typeof applyApprovedRetros>> | undefined
  readonly contextBudget: number
  readonly estimateOptions: EpicSettings["estimate"]
}

interface EpicUnit {
  readonly plan: StoryPlan
  readonly stateDir: string
  readonly label: string
}

/**
 * The unit the executor works on: the epic's plan, an open refine
 * round, or a round planned now. Same branch, seats, gates and
 * judge; its own plan and state folder. Nothing when a round was
 * only planned, or could not be.
 */
const chooseUnit = Effect.fnUntraced(function* (run: EpicProgram) {
  const {
    action,
    applied,
    context,
    epicBranch,
    events,
    feedback,
    files,
    flags,
    guidance,
    input,
    orientation,
    plan,
    reasoningMeter,
    rounds,
    stateDir
  } = run
  if (action._tag === "RunRound") {
    const open = rounds.find((round) => round.round === action.round)
    if (open?.plan !== undefined) {
      yield* events.publish(
        Info.make({
          message: `refine round ${open.round}: ${open.merged}/${open.plan.stories.length} stories merged; finishing it`
        })
      )
      return {
        plan: applied?.plan ?? open.plan,
        stateDir: open.stateDir,
        label: `Epic: ${plan.epicId} · round ${open.round}`
      }
    }
  }
  if (action._tag === "PlanRound") {
    // The planner reads the code as the person tried it: the epic
    // branch, with nothing uncommitted carried over onto it.
    const stray = statusPaths(yield* context.git.status)
    if (stray.length > 0) {
      return yield* EpicCheckoutDirty.make({ checkout: input.workDir, paths: stray })
    }
    yield* stage(events, "epic branch", context.git.checkoutOrCreate(epicBranch))
    const roundBrief = yield* files.read(join(stateDir, "brief.md"))
    const planned = yield* stage(
      events,
      `refine round ${action.round} plan`,
      planRound({
        files,
        reasoning: reasoningMeter.service,
        events,
        stateDir,
        epicId: plan.epicId,
        round: action.round,
        feedback,
        guidance,
        plans: [plan, ...rounds.flatMap((round) => (round.plan === undefined ? [] : [round.plan]))],
        ...(roundBrief === undefined ? {} : { brief: roundBrief }),
        ...(orientation === undefined ? {} : { orientation }),
        git: context.git
      })
    )
    for (const left of planned.notPlanned) {
      yield* events.publish(Info.make({ message: `not planned: ${left.item} — ${left.reason}` }))
    }
    if (planned.plan === undefined) {
      yield* events.publish(
        Info.make({
          message: `refine round ${action.round}: no feedback item could be planned; answer the questions above and run --refine again`
        })
      )
      return undefined
    }
    const dir = roundDir(stateDir, action.round)
    yield* events.publish(
      Info.make({
        message: `refine round ${action.round}: ${planned.plan.stories.length} follow-up stories at ${join(dir, "plan.md")} (edit and rerun to re-plan)${planned.notPlanned.length === 0 ? "" : `; ${planned.notPlanned.length} item(s) not planned, listed in ${join(dir, "not-planned.md")}`}`
      })
    )
    if (flags.planOnly) {
      return undefined
    }
    return {
      plan: planned.plan,
      stateDir: dir,
      label: `Epic: ${plan.epicId} · round ${action.round}`
    }
  }
  return {
    plan: action._tag === "RunPlan" && applied !== undefined ? applied.plan : plan,
    stateDir,
    label: `Epic: ${plan.epicId}`
  }
})

// `--land`: the finished epic onto its target, then its artifacts compacted.
const landFinishedEpic = Effect.fnUntraced(function* (
  run: EpicProgram,
  target: string,
  commands: ReadonlyArray<ReadonlyArray<string>>
) {
  const {
    appDir,
    context,
    events,
    files,
    flags,
    guidance,
    input,
    options,
    plan,
    rounds,
    settings,
    stateDir,
    processes
  } = run
  if (options.beforeLand !== undefined) {
    yield* options.beforeLand(stateDir, files)
  }
  const landed = yield* landEpic(context, {
    plan,
    files,
    stateDir,
    target,
    rounds: yield* landRounds(plan.epicId, target, rounds),
    keepWorktrees: flags.keepWorktrees,
    gates: inAppDir(appDir, gatesIn(processes, events, commands, settings.gateRun)),
    system: ["House rules of the target repository (CONTRIBUTING.md):", guidance].join("\n")
  })
  // The gates' memory goes with the landed epic: baselines are
  // reproducible, logs keep only their failing lines (ADR 0027).
  const gateArtifacts = yield* compactGateArtifacts(
    files,
    stateDir,
    plan.stories.map((story) => story.id),
    commands
  )
  if (gateArtifacts.baselines > 0 || gateArtifacts.logs > 0) {
    yield* events.publish(
      Info.make({
        message: `epic ${plan.epicId}: removed ${gateArtifacts.baselines} gate baseline file(s), compacted ${gateArtifacts.logs} gate log(s) to their failing lines`
      })
    )
  }
  // The epic's earlier runs' transcripts go with it; this run's may still be read.
  const earlier = (yield* readEpicRuns(files, stateDir))
    .map((run) => run.runId)
    .filter((runId) => runId !== context.trace?.runId)
  const compacted = yield* compactTranscripts(input.workDir, earlier)
  if (compacted.runs > 0) {
    yield* events.publish(
      Info.make({
        message:
          `epic ${plan.epicId}: compacted ${compacted.runs} run transcript(s) (shape kept, content removed)` +
          (compacted.unreadable === 0 ? "" : `; ${compacted.unreadable} unreadable line(s) dropped`)
      })
    )
  }
  yield* events.publish(
    Info.make({
      message: `epic ${plan.epicId}: landed on ${landed.target}${landed.conflicts.length === 0 ? "" : ` (${landed.conflicts.length} conflicted file(s) resolved in ${landed.rounds} round(s))`}`
    })
  )
})

/**
 * `--unfreeze <story>` (ADR 0064): a person's decision that a story's red
 * tests are what is wrong. They are released, the story gets a task to
 * rewrite them, and what its review and judge remembered is dropped, so the
 * run that follows takes the story up again.
 */
const unfreezeStory = Effect.fnUntraced(function* (run: EpicProgram, unit: EpicUnit, id: string) {
  const { files, events } = run
  const story = unit.plan.story(id)
  if (story === undefined) {
    return yield* ScriptUsage.make({
      message: `--unfreeze: no story '${id}' in this plan (${unit.plan.stories.map((item) => item.id).join(", ")})`
    })
  }
  const stored = yield* loadVersioned(
    files,
    join(unit.stateDir, `stories/${story.id}.json`),
    StoryStateVersion,
    StoryState
  )
  // The task that rewrites them goes on the story's plan: without a plan
  // nothing would carry it, and released tests would simply be unfrozen.
  const store = makePlanStore(files)
  const planPath = join(unit.stateDir, `stories/${story.id}.plan.md`)
  const tasks = yield* store.load(planPath)
  if (tasks === undefined) {
    yield* events.publish(
      Info.make({
        message: `--unfreeze: story ${story.id} has no task plan yet, so nothing is released: run it first`
      })
    )
    return
  }
  const released =
    stored === undefined
      ? []
      : yield* releaseFrozenTests(
          { files, stateDir: unit.stateDir, story, worktree: stored.worktree },
          "all"
        )
  if (released.length === 0) {
    yield* events.publish(
      Info.make({ message: `--unfreeze: story ${story.id} has no frozen red tests to release` })
    )
    return
  }
  yield* store.save(
    planPath,
    Plan.make({
      ...tasks,
      tasks: [
        ...tasks.tasks,
        Task.make({
          title: "Rewrite the released red tests",
          description: [
            "A person released these red tests because they are what is wrong; you may change them now:",
            ...released.map((path) => `- ${path}`),
            "Rewrite them to check the same outcomes directly: no reflection to reach the subject, no",
            "stub that is never used, no test of the test framework. Keep every `[story#n]` tag they",
            "carry in a test name. Then remove anything the production code did only to satisfy the",
            "old tests. They are frozen again when your tasks finish."
          ].join("\n")
        })
      ]
    })
  )
  yield* files.remove(reviewStatePath(unit.stateDir, story.id))
  yield* files.remove(judgeVerdictPath(unit.stateDir, story.id))
  yield* events.publish(
    Info.make({
      message: `--unfreeze: story ${story.id}: released ${released.length} frozen red test(s) for a rewrite: ${released.join(", ")}`
    })
  )
})

/**
 * The executor for this run, ready to work on a unit (the epic's plan or a
 * refine round): its seats, gates, judge and scheduling, from the run's
 * settings and the flow's policy.
 */
const unitRunner = Effect.fnUntraced(function* (
  run: EpicProgram,
  gateSet: {
    readonly commands: ReadonlyArray<ReadonlyArray<string>>
    readonly resolvedGates: EpicGateCommands
  }
) {
  const { commands, resolvedGates } = gateSet
  const {
    appDir,
    context,
    contextBudget,
    environment,
    epicBranch,
    epicId,
    estimateOptions,
    events,
    files,
    flags,
    guidance,
    input,
    localServer,
    options,
    orientation,
    pack,
    plan,
    reasoningMeter,
    settings,
    stateDir,
    processes
  } = run
  const deferring = settings.deferring
  // With a roster, the default is every coder slot it has; the flag caps it.
  const concurrency = flags.concurrency ?? context.roster?.slots("coder") ?? 3
  if (context.roster === undefined && localServer !== undefined && concurrency > 1) {
    yield* events.publish(
      Info.make({
        message:
          `⚠ the coder is served by a local single-model server (${localServer}): it generates one ` +
          `reply at a time, so ${concurrency} parallel coders queue behind each other and a queued ` +
          'request is cut off after a few minutes ("terminated"). Prefer --concurrency 1, or give ' +
          "the server parallel slots."
      })
    )
  }

  const contextFor = context.contextFor
  if (contextFor === undefined) {
    return yield* FlowAborted.make({
      message: "this runner cannot rebind seats to a worktree (no contextFor)"
    })
  }
  // The tool catalog paragraph (ADR 0048): the rule and this pack's
  // presets, so a coder runs `llm4ts tool` instead of a script.
  const toolsNote = toolBrief(pack?.tools ?? [], builtinSpecs(), environment)
  const appDirNote =
    appDir === "."
      ? []
      : [
          `The application lives in ${appDir}/ — its package.json, sources and tests; the gates run there.`
        ]
  const gates = inAppDir(appDir, gatesIn(processes, events, commands, settings.gateRun))
  const testGateOf = (from: ReadonlyArray<ReadonlyArray<string>>) => {
    const testCommand = testGateCommand(from)
    return testCommand === undefined
      ? undefined
      : inAppDir(appDir, gatesIn(processes, events, [testCommand], settings.gateRun))
  }
  const testGate = testGateOf(commands)
  // For a task that says it has nothing to test (ADR 0067): every gate but the test command.
  const untested = withoutTestGate(commands).commands
  const gatesWithoutTests =
    untested.length === commands.length
      ? undefined
      : inAppDir(appDir, gatesIn(processes, events, untested, settings.gateRun))
  // A policy that deferred the test gate still gets it, to run once on its own terms.
  const unitTestGate = testGateOf(resolvedGates.commands)
  const unitContext = (work: {
    readonly plan: StoryPlan
    readonly stateDir: string
  }): EpicRound => ({
    plan: work.plan,
    stateDir: work.stateDir,
    epicStateDir: stateDir,
    workDir: input.workDir,
    appDir,
    files,
    events,
    testGate: unitTestGate,
    processes
  })
  const setupCommand = worktreeSetupCommand(environment, pack)
  const healthUrl = serverHealthUrl(localServer, environment)
  // Each story's seats, rebound to its worktree and metered (ADR 0013).
  const meteredSeats: StoriesOptions["contextFor"] = (workDir, contextOptions) =>
    Effect.gen(function* () {
      const rebound = yield* contextFor(workDir, contextOptions)
      const coderMeter = yield* makeEstimatedUsageMeter(rebound.coder, estimateOptions)
      const reviewMeter = yield* makeEstimatedUsageMeter(rebound.reasoning, estimateOptions)
      const seats: StorySeats = {
        context: {
          ...rebound,
          coder: coderMeter.service,
          reasoning: reviewMeter.service
        },
        totals: combineTotals(coderMeter.totals, reviewMeter.totals)
      }
      return seats
    })
  // A task's `verified:` claims are checked against the tool calls its
  // transcript shows (ADR 0027 decision 6); no transcript, no check.
  const toolCalls: NonNullable<StoriesOptions["toolCalls"]> = (story, since) =>
    context.trace === undefined
      ? Effect.succeed(undefined)
      : Effect.map(
          loadTranscript(
            nodeTranscriptFiles,
            join(input.workDir, ".llm4ts", "transcripts", context.trace.runId),
            { lane: story.id }
          ),
          (entries) =>
            entries === undefined
              ? undefined
              : entries.flatMap((entry) =>
                  entry._tag === "Tool" && entry.at >= since ? [entry.args] : []
                )
        )
  const storySystem: NonNullable<StoriesOptions["system"]> = (story) =>
    Effect.succeed(
      [
        "House rules of the target repository (CONTRIBUTING.md):",
        guidance,
        "",
        `Imitate the exemplar feature before inventing anything. Story id: ${story.id}.`,
        ...appDirNote,
        ...(orientation === undefined ? [] : ["", orientation]),
        ...(toolsNote === undefined ? [] : ["", toolsNote])
      ].join("\n")
    )
  // The executor over one unit: the epic's plan or one refine round.
  const runUnit = (work: {
    readonly plan: StoryPlan
    readonly stateDir: string
    readonly label: string
  }) =>
    implementStoriesFlow(
      { ...context, reasoning: reasoningMeter.service },
      {
        ...storiesOptions({
          plan: work.plan,
          files,
          stateDir: work.stateDir,
          board: makeLocalBoardSync(files, work.stateDir, work.label),
          workspace: {
            epicBranch,
            worktreeRoot: worktreeRootFor(input.workDir, plan.epicId, environment),
            contextFor: meteredSeats,
            ...(setupCommand === undefined ? {} : { setupAgent: settings.setupAgent }),
            appDir,
            system: storySystem
          },
          // Gates with a memory (ADR 0027): a story is charged only with
          // the failing lines it added to the epic head it started from.
          checks: {
            gateCommands: commands,
            ...(gatesWithoutTests === undefined ? {} : { gatesWithoutTests })
          },
          // With a roster, the judge and the verifier are leased per story,
          // away from the executor coding it (ADR 0019).
          judgment: options.rescue === true ? { rescue: true } : {},
          tasks: {
            toolCalls,
            verifyBlocked: (story, need, workDir, seats) =>
              verifyBlockedOn(
                seats.context.roster?.forRole("verifier") ?? seats.context.reasoning,
                events,
                files,
                work.plan
              )(story, need, workDir)
          },
          scheduling: {
            concurrency,
            // A roster waits for its own executors (the story's next lease
            // does); without one, poll the single coder's engine.
            awaitRecovery:
              context.roster === undefined
                ? awaitServer(healthUrl === undefined ? undefined : httpProbe(healthUrl), events)
                : () => Effect.void,
            ...(context.control === undefined
              ? {}
              : { control: context.control, controlEpic: epicId })
          }
        }),
        // What the flags and the environment set, then the flow's own
        // policy for this unit over all of it (ADR 0042).
        ...settings.executor,
        ...(options.stories === undefined ? {} : options.stories(unitContext(work)))
      }
    ).pipe(
      Effect.provideService(StoryTuning, settings.tuning),
      // What the executor runs but does not own, as its services (ADR 0062):
      // the gates, the test gate, the worktree setup and this unit's judge.
      Effect.provide(
        Layer.mergeAll(
          StoryGateRunnerLive(gates),
          testGate === undefined ? Layer.empty : StoryTestGateLive(testGate),
          setupCommand === undefined
            ? Layer.empty
            : StoryWorktreeSetupLive(inAppDir(appDir, setupIn(processes, events, setupCommand))),
          options.supervisor !== true
            ? Layer.empty
            : StorySupervisorLive(
                storySupervisor({
                  // A judge's seat: it reads, and is the stronger model of the run.
                  seat: context.roster?.forRole("judge") ?? context.judge ?? reasoningMeter.service,
                  events,
                  plan: work.plan,
                  mayUnfreeze: settings.supervisorUnfreeze
                })
              ),
          options.storyJudge === undefined
            ? Layer.empty
            : StoryJudgeLive(
                options.storyJudge({
                  plan: work.plan,
                  budget: contextBudget,
                  reasoning: reasoningMeter.service,
                  events,
                  files,
                  houseRules: guidance
                })
              )
        )
      )
    )
  const summarize = (
    work: { readonly stateDir: string; readonly label: string },
    report: EpicReport
  ) =>
    events.publish(
      Info.make({
        message: `${work.label.replace("Epic: ", "epic ")}: ${report.count("done")} done, ${report.count("failed")} failed, ${report.count("waiting")} waiting — report at ${join(work.stateDir, "report.md")} (usage figures estimated)`
      })
    )
  // A unit that left stories failed or waiting fails the run, once
  // everything about it is written (ADR 0058).
  const unfinished = (
    work: { readonly stateDir: string },
    report: EpicReport
  ): Effect.Effect<void, EpicUnfinished> => {
    const error = epicUnfinished(report, plan.epicId, work.stateDir)
    return error === undefined ? Effect.void : Effect.fail(error)
  }
  return { deferring, runUnit, summarize, unfinished, unitContext }
})

/**
 * Deferred findings (ADR 0031) become one refine round once the
 * epic's own stories are all merged. A round's own deferrals are
 * listed, never planned again, so the follow-up cannot loop.
 */
const runDeferredRound = Effect.fnUntraced(function* (
  run: EpicProgram,
  ran: {
    readonly unit: EpicUnit
    readonly report: EpicReport
    readonly runner: Effect.Success<ReturnType<typeof unitRunner>>
  }
) {
  const { unit, report } = ran
  const { runUnit, summarize, unfinished, unitContext } = ran.runner
  const {
    context,
    epicBranch,
    epicId,
    events,
    files,
    guidance,
    input,
    options,
    orientation,
    plan,
    reasoningMeter,
    rounds,
    stateDir
  } = run
  const feedbackText = yield* deferredFeedback(files, unit.stateDir, unit.plan)
  if (feedbackText === undefined) {
    return yield* unfinished(unit, report)
  }
  const settledPlan = report.count("failed") === 0 && report.count("waiting") === 0
  if (unit.stateDir !== stateDir || !settledPlan) {
    yield* events.publish(
      Info.make({
        message: `${unit.label.replace("Epic: ", "epic ")}: findings deferred in ${join(unit.stateDir, "stories")}/*.deferred.md${
          unit.stateDir === stateDir
            ? "; they become a refine round once every story is merged"
            : "; pass them to --refine if they still matter"
        }`
      })
    )
    return yield* unfinished(unit, report)
  }
  const stray = statusPaths(yield* context.git.status)
  if (stray.length > 0) {
    yield* events.publish(
      Info.make({
        message: `deferred findings not planned: the epic checkout has uncommitted changes (${stray.join(", ")}); commit or discard them, then pass ${join(stateDir, "stories")}/*.deferred.md to --refine`
      })
    )
    return
  }
  yield* stage(events, "epic branch", context.git.checkoutOrCreate(epicBranch))
  const followUp = rounds.length + 1
  const roundBrief = yield* files.read(join(stateDir, "brief.md"))
  const planned = yield* stage(
    events,
    `refine round ${followUp} plan (deferred findings)`,
    planRound({
      files,
      reasoning: reasoningMeter.service,
      events,
      stateDir,
      epicId: plan.epicId,
      round: followUp,
      feedback: feedbackText,
      guidance,
      plans: [unit.plan],
      ...(roundBrief === undefined ? {} : { brief: roundBrief }),
      ...(orientation === undefined ? {} : { orientation }),
      git: context.git
    })
  )
  for (const left of planned.notPlanned) {
    yield* events.publish(Info.make({ message: `not planned: ${left.item} — ${left.reason}` }))
  }
  if (planned.plan === undefined) {
    yield* events.publish(
      Info.make({
        message: `refine round ${followUp}: no deferred finding needed a story; nothing to run`
      })
    )
    return
  }
  const roundUnit = {
    plan: planned.plan,
    stateDir: roundDir(stateDir, followUp),
    label: `Epic: ${plan.epicId} · round ${followUp}`
  }
  yield* events.publish(
    Info.make({
      message: `refine round ${followUp}: ${planned.plan.stories.length} follow-up stories from deferred findings at ${join(roundUnit.stateDir, "plan.md")}`
    })
  )
  const roundReport = yield* runUnit(roundUnit)
  yield* summarize(roundUnit, roundReport)
  if (options.afterUnit !== undefined) {
    yield* options.afterUnit(unitContext(roundUnit), roundReport)
  }
  const roundHint = retroHint(roundReport, input.workDir, epicId)
  if (roundHint !== undefined) {
    yield* events.publish(Info.make({ message: roundHint }))
  }
  yield* unfinished(roundUnit, roundReport)
})

export const runEpicStories = (options: EpicStoriesOptions) =>
  Effect.gen(function* () {
    // The one place the process is read (its arguments, its environment):
    // everything below takes them from `settings`.
    // eslint-disable-next-line no-restricted-syntax
    const environment = options.environment ?? process.env
    // eslint-disable-next-line no-restricted-syntax
    const flags = yield* parseEpicArgs(options.argv ?? process.argv.slice(2))
    const settings = epicSettingsOf(flags, environment)
    // The epic is chosen before any seat is resolved: the text given, `--epic`,
    // or the one epic not landed yet (`chooseEpic`); `--list` only lists.
    const given = yield* resolveFlowInput("", flags.rest)
    const files = nodePlainFileStore
    // Commands (gates, worktree setup) run through the `ProcessExecutor`
    // service when the caller provides one, Node's own otherwise.
    const processes = Option.getOrElse(
      yield* Effect.serviceOption(ProcessExecutor),
      () => nodeProcessExecutor
    )
    const epics = yield* listEpics(files, given.workDir)
    if (flags.list) {
      yield* Console.log(renderEpicList(epics))
      return
    }
    // The epic, and what this run does with it (ADR 0021): refusals come
    // before any seat is resolved.
    const { action, feedback, rounds, input, epicId, stateDir } = yield* chooseRun({
      options,
      flags,
      files,
      given,
      epics
    })
    if (options.preflight !== undefined) {
      yield* options.preflight(environment)
    }
    // The pack whose `## Gates` the run uses; a wrong name fails here, not after planning.
    const pack = yield* selectedPack({
      environment,
      launchDir: given.workspace,
      flowDir: options.flowDir ?? import.meta.dirname
    })
    const { coder, reasoning } = yield* seatsFromEnvironment({ coder: pi, reasoner: claude })
    // The runner puts the model and flag settings on the seats; this asks what the coder ends up as.
    const seated = withSeatSettings({ coder }, environment).coder
    const localServer = localCoderServer(
      seated.model,
      seated instanceof CliConnectorConfig ? seated.flags : {},
      environment
    )
    const planPath = join(stateDir, "plan.md")
    const estimateOptions = settings.estimate
    const contextBudget = settings.contextBudget

    const runnerOptions = yield* epicRunnerOptions(options, environment)
    yield* runNode(
      {
        workDir: input.workDir,
        workspace: input.workspace,
        userPrompt: input.prompt,
        coder,
        reasoning,
        reviewers: [asReadOnly(reasoning)],
        // The judge's agent, writable, for a story's rescue turn (ADR 0054).
        ...(options.rescue === true ? { rescuer: reasoning } : {}),
        environment: storiesEnvironment(environment),
        ...runnerOptions
      },
      (context) =>
        Effect.gen(function* () {
          const events = context.events
          // The epic remembers which trace each run wrote (`llm4ts watch --epic`).
          if (context.trace !== undefined) {
            yield* appendEpicRun(
              files,
              stateDir,
              EpicRun.make({
                runId: context.trace.runId,
                tracePath: context.trace.path,
                action: action._tag,
                ...("round" in action ? { round: action.round } : {}),
                startedAt: yield* Clock.currentTimeMillis
              })
            )
          }
          const reasoningMeter = yield* makeEstimatedUsageMeter(context.reasoning, estimateOptions)
          const guidance = yield* Effect.map(
            files.read(join(input.workDir, "CONTRIBUTING.md")),
            (text) => cap(text ?? "(no CONTRIBUTING.md in the target repository)", 24_000).text
          )

          const appDir = yield* appDirFor(input.workDir, environment)
          // Computed once per run from the epic checkout: what the planner and
          // every coder read before they look.
          const orientation = yield* orientationFor(
            context.git,
            files,
            input.workDir,
            appDir,
            environment
          )

          // An approved epic brief in the epic's folder is what the planner reads.

          const brief = yield* plannerInput(files, stateDir, planPath)

          if (brief !== undefined) {
            yield* events.publish(
              Info.make({
                message: `planning from the approved brief at ${join(stateDir, "brief.md")}`
              })
            )
          }

          const store = makeStoryPlanStore(files)
          const plan = yield* stage(
            events,
            "story plan",
            store
              .recoverOrCreate(
                planPath,
                (options.generatePlan === undefined
                  ? generateStoryPlan(
                      reasoningMeter.service,
                      events,
                      input.prompt,
                      epicId,
                      guidance,
                      brief,
                      orientation,
                      settings.storySize
                    )
                  : options.generatePlan({
                      reasoning: reasoningMeter.service,
                      events,
                      epic: input.prompt,
                      epicId,
                      guidance,
                      brief,
                      orientation,
                      storySize: settings.storySize,
                      files,
                      stateDir
                    })
                ).pipe(
                  Effect.flatMap((generated) => pruneUnknownAnchors(generated, context.git, events))
                )
              )
              .pipe(
                Effect.flatMap(validateStoryPlan),
                Effect.flatMap((valid) =>
                  options.checkPlan === undefined ? Effect.succeed(valid) : options.checkPlan(valid)
                )
              )
          )
          yield* events.publish(
            Info.make({
              message: `story plan: ${plan.stories.length} stories at ${planPath} (edit and rerun to re-plan)`
            })
          )
          if (flags.planOnly && action._tag !== "PlanRound") {
            return
          }
          const epicBranch = `epic/${plan.epicId}`
          // An approved retro of an earlier run (epic-retro) is applied before
          // any story runs: tasks onto story plans, story edits onto the plan.
          const retroState =
            action._tag === "RunRound"
              ? (rounds.find((round) => round.round === action.round)?.stateDir ?? stateDir)
              : stateDir
          const retroPlan =
            action._tag === "RunRound"
              ? rounds.find((round) => round.round === action.round)?.plan
              : action._tag === "RunPlan"
                ? plan
                : undefined
          const applied =
            retroPlan === undefined
              ? undefined
              : yield* applyApprovedRetros(files, retroState, retroPlan, events, Date.now(), {
                  rulesRoot: input.workDir
                })
          const run: EpicProgram = {
            processes,
            options,
            flags,
            settings,
            environment,
            files,
            context,
            events,
            action,
            feedback,
            rounds,
            input,
            epicId,
            stateDir,
            pack,
            localServer,
            reasoningMeter,
            guidance,
            appDir,
            orientation,
            plan,
            epicBranch,
            applied,
            contextBudget,
            estimateOptions
          }
          const unit = yield* chooseUnit(run)
          if (unit === undefined) {
            return
          }
          // Setup and gates run where the application is, in every checkout.
          if (appDir !== ".") {
            yield* events.publish(
              Info.make({
                message: `app dir: ${appDir} (setup and gates run there; LLM4TS_APP_DIR)`
              })
            )
          }
          const resolvedGates = epicGateCommands({
            environment,
            scripts: yield* appScripts(files, join(input.workDir, appDir)),
            pack
          })
          const selected =
            options.selectGates === undefined
              ? undefined
              : options.selectGates(resolvedGates.commands)
          const commands = selected?.commands ?? resolvedGates.commands
          yield* events.publish(
            Info.make({ message: gateListMessage({ ...resolvedGates, commands }) })
          )
          if (selected?.note !== undefined) {
            yield* events.publish(Info.make({ message: selected.note }))
          }
          // The Node the gates would run on is the one on PATH, not the one
          // the application pins; a mismatch is a red first story that says
          // nothing about Node. Ask now, and name both.
          if (commands.length > 0) {
            yield* nodePreflight(processes, files, events, join(input.workDir, appDir), environment)
          }
          if (flags.land !== undefined) {
            return yield* landFinishedEpic(run, flags.land, commands)
          }
          if (flags.unfreeze !== undefined) {
            yield* unfreezeStory(run, unit, flags.unfreeze)
          }
          const runner = yield* unitRunner(run, { commands, resolvedGates })
          const { deferring, runUnit, summarize, unfinished, unitContext } = runner
          const report = yield* runUnit(unit)
          yield* summarize(unit, report)
          if (options.afterUnit !== undefined) {
            yield* options.afterUnit(unitContext(unit), report)
          }
          const hint = retroHint(report, input.workDir, epicId)
          if (hint !== undefined) {
            yield* events.publish(Info.make({ message: hint }))
          }
          if (!deferring) {
            return yield* unfinished(unit, report)
          }
          return yield* runDeferredRound(run, { unit, report, runner })
        })
    )
  })

/**
 * The one command away from a red run: what to type to have the run's trace
 * and transcripts read and fixes proposed. `undefined` when every story is done.
 */
export const retroHint = (
  report: EpicReport,
  workDir: string,
  epicDir: string
): string | undefined => {
  const failed = report.count("failed")
  const waiting = report.count("waiting")
  if (failed === 0 && waiting === 0) {
    return undefined
  }
  const what = [
    ...(failed === 0 ? [] : [`${failed} failed`]),
    ...(waiting === 0 ? [] : [`${waiting} waiting`])
  ].join(", ")
  return `${what}: llm4ts run epic-retro --repo ${workDir} -- --epic ${epicDir} reads this run's trace and transcripts and proposes fixes for the next run`
}

/**
 * What a run of an epic fails with when it leaves stories failed, waiting or
 * skipped (ADR 0058, ADR 0057); `undefined` when every story is done.
 */
export const epicUnfinished = (
  report: EpicReport,
  epicId: string,
  stateDir: string
): EpicUnfinished | undefined =>
  report.count("failed") === 0 && report.count("waiting") === 0 && report.count("skipped") === 0
    ? undefined
    : EpicUnfinished.make({
        epicId,
        done: report.count("done"),
        failed: report.count("failed"),
        waiting: report.count("waiting"),
        skipped: report.count("skipped"),
        report: join(stateDir, "report.md")
      })
