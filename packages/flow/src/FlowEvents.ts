import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as PubSub from "effect/PubSub"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { TokenUsage } from "@llm4ts/core/Models"
import { RunResult } from "@llm4ts/core/blackboard/Run"
import { Answer, AnswerOrigin, Question, State } from "@llm4ts/core/judgment/Schemas"
import { Decision, JudgmentMode } from "./JudgmentTypes.ts"

export const JudgmentOutcome = Schema.Union([
  Schema.TaggedStruct("ReviewPrescreen", {
    lens: Schema.String,
    issues: Schema.Struct({ Critical: Schema.Int, Warning: Schema.Int, Info: Schema.Int })
  }),
  Schema.TaggedStruct("SatisfiedProbe", { literalMatch: Schema.Boolean }),
  Schema.TaggedStruct("ProgramJudge", { score: Schema.Number }),
  Schema.TaggedStruct("StoryBoard", {
    dimension: Schema.String,
    score: Schema.Number,
    mergeable: Schema.Boolean
  })
])
export type JudgmentOutcome = typeof JudgmentOutcome.Type

export class JudgmentObserved extends Schema.TaggedClass<JudgmentObserved>()("JudgmentObserved", {
  consumer: Schema.Literals([
    "review-prescreen",
    "satisfied-probe",
    "program-judge",
    "story-board"
  ]),
  key: Schema.String,
  state: State,
  question: Question,
  answer: Answer,
  judgmentIdentity: Schema.String,
  decision: Decision,
  certainty: Schema.Number,
  support: Schema.Number,
  origin: AnswerOrigin,
  outcome: JudgmentOutcome,
  mode: JudgmentMode
}) {}

export class StageStarted extends Schema.TaggedClass<StageStarted>()("StageStarted", {
  stage: Schema.String,
  /** The concurrent unit (a story) this event belongs to; absent for run-wide events. */
  lane: Schema.optionalKey(Schema.String),
  /** The roster executor working that lane, when there is one (ADR 0019). */
  executor: Schema.optionalKey(Schema.String)
}) {}

export class StageCompleted extends Schema.TaggedClass<StageCompleted>()("StageCompleted", {
  stage: Schema.String,
  /** The concurrent unit (a story) this event belongs to; absent for run-wide events. */
  lane: Schema.optionalKey(Schema.String),
  /** The roster executor working that lane, when there is one (ADR 0019). */
  executor: Schema.optionalKey(Schema.String)
}) {}

export class StageFailed extends Schema.TaggedClass<StageFailed>()("StageFailed", {
  stage: Schema.String,
  message: Schema.String,
  /** The concurrent unit (a story) this event belongs to; absent for run-wide events. */
  lane: Schema.optionalKey(Schema.String),
  /** The roster executor working that lane, when there is one (ADR 0019). */
  executor: Schema.optionalKey(Schema.String)
}) {}

export class Aborted extends Schema.TaggedClass<Aborted>()("Aborted", {
  message: Schema.String
}) {}

export class Info extends Schema.TaggedClass<Info>()("Info", {
  message: Schema.String,
  /** The concurrent unit (a story) this event belongs to; absent for run-wide events. */
  lane: Schema.optionalKey(Schema.String),
  /** The roster executor working that lane, when there is one (ADR 0019). */
  executor: Schema.optionalKey(Schema.String)
}) {}

export class ToolUse extends Schema.TaggedClass<ToolUse>()("ToolUse", {
  tool: Schema.String,
  args: Schema.String,
  /** The tool call this one runs inside, when a harness delegated it to a sub-agent (ADR 0033). */
  parent: Schema.optionalKey(Schema.String),
  /** The concurrent unit (a story) this event belongs to; absent for run-wide events. */
  lane: Schema.optionalKey(Schema.String),
  /** The roster executor working that lane, when there is one (ADR 0019). */
  executor: Schema.optionalKey(Schema.String)
}) {}

export class AssistantMessage extends Schema.TaggedClass<AssistantMessage>()("AssistantMessage", {
  text: Schema.String,
  /** The concurrent unit (a story) this event belongs to; absent for run-wide events. */
  lane: Schema.optionalKey(Schema.String),
  /** The roster executor working that lane, when there is one (ADR 0019). */
  executor: Schema.optionalKey(Schema.String)
}) {}

export class TokensUsed extends Schema.TaggedClass<TokensUsed>()("TokensUsed", {
  agent: Schema.String,
  model: Schema.optionalKey(Schema.String),
  usage: TokenUsage,
  /** The concurrent unit (a story) this event belongs to; absent for run-wide events. */
  lane: Schema.optionalKey(Schema.String),
  /** The roster executor working that lane, when there is one (ADR 0019). */
  executor: Schema.optionalKey(Schema.String),
  /** The executor's clone that made the call, when the lane's coder holds a slot (ADR 0033). */
  clone: Schema.optionalKey(Schema.Int)
}) {}

/** One issue a review round found, as the operator sees it. */
export class ReviewFinding extends Schema.Class<ReviewFinding>("ReviewFinding")({
  severity: Schema.Literals(["Critical", "Warning", "Info"]),
  title: Schema.String,
  file: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int)
}) {}

/**
 * What a review round found: the issues the coder is now asked to fix, or,
 * `settled`, what is left when the review stops. A bare count said the round
 * took long without saying why.
 */
export class ReviewFindings extends Schema.TaggedClass<ReviewFindings>()("ReviewFindings", {
  round: Schema.Int,
  settled: Schema.Boolean,
  issues: Schema.Array(ReviewFinding),
  lane: Schema.optionalKey(Schema.String),
  executor: Schema.optionalKey(Schema.String),
  /** Lines of the diff the reviewers read, on a round where they ran (ADR 0044). */
  diffLines: Schema.optionalKey(Schema.Int)
}) {}

/**
 * Display only: a model call's running usage while it is still streaming
 * (a harness that reports usage per model message, such as pi), and `done`
 * when the call's stream ends. The call's final `TokensUsed` is what costs,
 * ledgers and budgets count; the trace does not record progress.
 */
export class UsageProgress extends Schema.TaggedClass<UsageProgress>()("UsageProgress", {
  /** One streaming call: progress of the same call replaces, never adds. */
  call: Schema.String,
  usage: Schema.optionalKey(TokenUsage),
  done: Schema.optionalKey(Schema.Boolean),
  lane: Schema.optionalKey(Schema.String),
  executor: Schema.optionalKey(Schema.String)
}) {}

export class CapabilityUsedEvent extends Schema.TaggedClass<CapabilityUsedEvent>()(
  "CapabilityUsed",
  {
    capability: Schema.String,
    operation: Schema.String
  }
) {}

export class CapabilityDeniedEvent extends Schema.TaggedClass<CapabilityDeniedEvent>()(
  "CapabilityDenied",
  {
    capability: Schema.String,
    operation: Schema.String
  }
) {}

export class CapabilityUnenforceable extends Schema.TaggedClass<CapabilityUnenforceable>()(
  "CapabilityUnenforceable",
  {
    detail: Schema.String
  }
) {}

/** A review finding moved down a severity because it could not be placed in the diff (ADR 0027). */
export class ReviewFindingDemoted extends Schema.TaggedClass<ReviewFindingDemoted>()(
  "ReviewFindingDemoted",
  {
    lens: Schema.String,
    title: Schema.String,
    from: Schema.Literals(["Critical", "Warning", "Info"]),
    to: Schema.Literals(["Critical", "Warning", "Info"]),
    reason: Schema.String,
    lane: Schema.optionalKey(Schema.String)
  }
) {}

/** A task's `verified:` claims against the tool calls its transcript shows (ADR 0027). */
export class EvidenceChecked extends Schema.TaggedClass<EvidenceChecked>()("EvidenceChecked", {
  task: Schema.String,
  claimed: Schema.Int,
  /** Claims no tool call carried: fabricated status. */
  unverified: Schema.Int,
  confidence: Schema.optionalKey(Schema.Literals(["high", "medium", "low"])),
  /** The run kept no tool transcript for this coder (an API seat), so nothing was checked. */
  unchecked: Schema.optionalKey(Schema.Boolean),
  lane: Schema.optionalKey(Schema.String)
}) {}

/** A blackboard ruleset ran (ADR 0020): its board, trace and failures, for the trace file. */
export class BlackboardRun extends Schema.TaggedClass<BlackboardRun>()("BlackboardRun", {
  ruleset: Schema.String,
  result: RunResult
}) {}

/**
 * How long something took, published when it ends: a model call,
 * a coder's tool, a gate command, git or a merge, a wait, a process start.
 * `llm4ts profile` and the agent tree add these up; nothing else depends on
 * them, and none carries content — only names, numbers and an exit code.
 */
export const TimedKind = Schema.Literals(["model", "tool", "gate", "git", "merge", "wait", "spawn"])
export type TimedKind = typeof TimedKind.Type

export class Timed extends Schema.TaggedClass<Timed>()("Timed", {
  kind: TimedKind,
  /** What was timed: the seat's role, the tool, the gate command as configured, the wait. */
  label: Schema.String,
  ms: Schema.Number,
  /** A model call: when its first output came. */
  firstMs: Schema.optionalKey(Schema.Number),
  /** As the backend itself reported them (Gemini's stats): model API time and tool time. */
  apiMs: Schema.optionalKey(Schema.Number),
  toolMs: Schema.optionalKey(Schema.Number),
  exitCode: Schema.optionalKey(Schema.Int),
  /** A coder tool's kind of work: explore, edit, test, build, install, git, other. */
  category: Schema.optionalKey(Schema.String),
  /** It ended in a failure (the time was still spent). */
  failed: Schema.optionalKey(Schema.Boolean),
  lane: Schema.optionalKey(Schema.String),
  executor: Schema.optionalKey(Schema.String)
}) {}

/**
 * Something timed started: published when the work begins, so a screen can
 * show what runs and for how long while it runs; the `Timed` of the same
 * kind and label ends it. Names only, like `Timed`: never content.
 */
export class Began extends Schema.TaggedClass<Began>()("Began", {
  kind: TimedKind,
  /** As the matching `Timed` will name it: the seat's role, the gate command, the wait. */
  label: Schema.String,
  lane: Schema.optionalKey(Schema.String),
  executor: Schema.optionalKey(Schema.String)
}) {}

export const RoundtableTurnKind = Schema.Literals([
  "position",
  "question",
  "objection",
  "agreement",
  "proposal",
  "pass"
])
export type RoundtableTurnKind = typeof RoundtableTurnKind.Type

/**
 * Someone spoke in a roundtable (ADR 0046): one event per turn. `lane` is
 * the speaker — an attendee has a lane of its own, the Chair and the Owner
 * do not — so the dashboard shows the room as it shows stories. `summary`
 * is the first line of the body, cut short.
 */
export class RoundtableTurn extends Schema.TaggedClass<RoundtableTurn>()("RoundtableTurn", {
  lane: Schema.String,
  meeting: Schema.String,
  item: Schema.Int,
  itemTitle: Schema.String,
  round: Schema.Int,
  turn: Schema.Int,
  kind: RoundtableTurnKind,
  blocking: Schema.Boolean,
  answers: Schema.Array(Schema.Int),
  summary: Schema.String
}) {}

export const BriefStatus = Schema.Literals(["PASS", "ISSUES", "BLOCKED"])
export type BriefStatus = typeof BriefStatus.Type

/**
 * A taskforce specialist handed in a report (ADR 0047): one event per
 * report. `lane` is the owner — every specialist has a lane of its own —
 * so the dashboard shows the team as it shows stories. `summary` is the
 * report's one-line summary, cut short.
 */
export class BriefReported extends Schema.TaggedClass<BriefReported>()("BriefReported", {
  lane: Schema.String,
  run: Schema.String,
  brief: Schema.String,
  title: Schema.String,
  wave: Schema.Int,
  attempt: Schema.Int,
  status: BriefStatus,
  summary: Schema.String
}) {}

/** One rubric dimension of a story verdict: its score out of `max`. */
export const JudgedDimension = Schema.Struct({
  id: Schema.String,
  score: Schema.Number,
  max: Schema.Number
})
export type JudgedDimension = typeof JudgedDimension.Type

/** The story judge ruled on a story's branch (ADR 0022): one event per judge round. */
export class StoryJudged extends Schema.TaggedClass<StoryJudged>()("StoryJudged", {
  lane: Schema.String,
  round: Schema.Int,
  cleared: Schema.Boolean,
  /** Issues the coder gets back when it is not cleared. */
  issues: Schema.Int,
  /** The rubric's scores, when the judge reports them. */
  dimensions: Schema.Array(JudgedDimension)
}) {}

/**
 * The epic's supervisor acted on a story (ADR 0063): it sent a failed story
 * back with tasks, declined to, or gave a stalled review a note.
 */
export class SupervisorActed extends Schema.TaggedClass<SupervisorActed>()("SupervisorActed", {
  lane: Schema.String,
  /** `watching` is said once, when a supervised run starts, so a view can show the seat. */
  action: Schema.Literals(["watching", "retried", "declined", "advised"]),
  /** Its diagnosis of the failure, or its note for the review. */
  note: Schema.String,
  /** Tasks it put on the story's plan; 0 unless it retried. */
  tasks: Schema.Int,
  /** What it said a person has to decide, when the story cannot be fixed inside it. */
  needsPerson: Schema.optionalKey(Schema.String),
  /** Supervised retries spent in the run so far, and how many it may spend; absent for a note. */
  spent: Schema.optionalKey(Schema.Int),
  budget: Schema.optionalKey(Schema.Int)
}) {}

/**
 * The executor roster's events (ADR 0019, 0022). `label` names who holds the
 * lease — a story's id, or "the run" — so a view can put an executor on its lane.
 */
/** One task of a story's plan as the task loop announces it (ADR 0033). */
export const PlannedTask = Schema.Struct({
  title: Schema.String,
  completed: Schema.Boolean,
  /** The acceptance criteria the task's description names (`Satisfies: 1, 3`). */
  satisfies: Schema.optionalKey(Schema.Array(Schema.Int))
})

/** The task loop's plan, before its first task: every task in order (ADR 0033). */
export class TasksPlanned extends Schema.TaggedClass<TasksPlanned>()("TasksPlanned", {
  tasks: Schema.Array(PlannedTask),
  lane: Schema.optionalKey(Schema.String),
  executor: Schema.optionalKey(Schema.String)
}) {}

/** A task begins: its position in the plan, from 1, and the plan's size (ADR 0033). */
export class TaskStarted extends Schema.TaggedClass<TaskStarted>()("TaskStarted", {
  index: Schema.Int,
  count: Schema.Int,
  title: Schema.String,
  satisfies: Schema.optionalKey(Schema.Array(Schema.Int)),
  /** The task runs beside the story's held coder, in its own worktree (ADR 0034). */
  parallel: Schema.optionalKey(Schema.Boolean),
  /** The clone of the extra coder a parallel task holds (ADR 0034). */
  clone: Schema.optionalKey(Schema.Int),
  lane: Schema.optionalKey(Schema.String),
  executor: Schema.optionalKey(Schema.String)
}) {}

/** A task is ticked in the plan (ADR 0033). */
export class TaskCompleted extends Schema.TaggedClass<TaskCompleted>()("TaskCompleted", {
  index: Schema.Int,
  count: Schema.Int,
  title: Schema.String,
  lane: Schema.optionalKey(Schema.String),
  executor: Schema.optionalKey(Schema.String)
}) {}

/**
 * An MVP acceptance criterion's test evidence (ADR 0042): `red` after the
 * story's red phase proved its tests fail, `green` once they all pass.
 */
export class CriterionChecked extends Schema.TaggedClass<CriterionChecked>()("CriterionChecked", {
  story: Schema.String,
  /** The criterion's tag, `[story-id#n]`. */
  tag: Schema.String,
  status: Schema.Literals(["missing", "red", "green"]),
  lane: Schema.optionalKey(Schema.String)
}) {}

/** An outcome left for a later iteration, with why (ADR 0042): written to `parked.md`. */
export class Parked extends Schema.TaggedClass<Parked>()("Parked", {
  story: Schema.String,
  item: Schema.String,
  reason: Schema.String,
  /** It was part of the MVP: the run cannot call the MVP reached. */
  mvp: Schema.Boolean,
  lane: Schema.optionalKey(Schema.String)
}) {}

/** A story moved on the epic's board (ADR 0033); the statuses are `BoardSync`'s. */
export class StoryStatusChanged extends Schema.TaggedClass<StoryStatusChanged>()(
  "StoryStatusChanged",
  {
    id: Schema.String,
    status: Schema.Literals(["planned", "active", "waiting", "done", "failed", "skipped"]),
    /** Why a story failed, waits or was skipped (ADR 0057). */
    reason: Schema.optionalKey(Schema.String)
  }
) {}

const controlFields = {
  /** The command's id in the control log. */
  id: Schema.String,
  command: Schema.Literals(["RetryStory", "SkipStory"]),
  story: Schema.String,
  /** Where the command came from, as its writer said. */
  by: Schema.String,
  reason: Schema.optionalKey(Schema.String)
}

/** A command from the control inbox changed the run (ADR 0057). */
export class ControlApplied extends Schema.TaggedClass<ControlApplied>()(
  "ControlApplied",
  controlFields
) {}

/** A command from the control inbox was refused; `reason` says why (ADR 0057). */
export class ControlRefused extends Schema.TaggedClass<ControlRefused>()(
  "ControlRefused",
  controlFields
) {}

export class ExecutorLeased extends Schema.TaggedClass<ExecutorLeased>()("ExecutorLeased", {
  executor: Schema.String,
  role: Schema.String,
  /** Which of the executor's clones took the slot, from 1 (ADR 0033); absent when borrowed or before 2.41. */
  clone: Schema.optionalKey(Schema.Int),
  label: Schema.optionalKey(Schema.String),
  /** What the call is for beyond its role: a review lens, a vote. */
  purpose: Schema.optionalKey(Schema.String),
  /** Took the role on its own context's coder slot, no slot of its own free: nobody independent could. */
  borrowed: Schema.optionalKey(Schema.Boolean),
  /**
   * Set when the executor is the context's own coder, so the call is not
   * independent: `nobody` else takes the role (or all are out for the run);
   * `held`: every other executor that could has its slots held by coders;
   * `out`: every other executor that could is out of the round for now.
   */
  because: Schema.optionalKey(Schema.Literals(["nobody", "held", "out"]))
}) {}

export class ExecutorReleased extends Schema.TaggedClass<ExecutorReleased>()("ExecutorReleased", {
  executor: Schema.String,
  role: Schema.String,
  /** Which of the executor's clones freed the slot (ADR 0033); absent when borrowed or before 2.41. */
  clone: Schema.optionalKey(Schema.Int),
  label: Schema.optionalKey(Schema.String)
}) {}

export class ExecutorExcluded extends Schema.TaggedClass<ExecutorExcluded>()("ExecutorExcluded", {
  executor: Schema.String,
  /** How long and why, as the roster describes it ("for this run: not logged in"). */
  reason: Schema.String
}) {}

export class ExecutorResumed extends Schema.TaggedClass<ExecutorResumed>()("ExecutorResumed", {
  executor: Schema.String,
  /** `expired`: its exclusion ran out; `health`: its engine answers again; `resumed`: by hand. */
  why: Schema.Literals(["expired", "health", "resumed"])
}) {}

export class ExecutorHandedOver extends Schema.TaggedClass<ExecutorHandedOver>()(
  "ExecutorHandedOver",
  {
    from: Schema.String,
    role: Schema.String,
    label: Schema.optionalKey(Schema.String),
    reason: Schema.String,
    /** `call`: one call moves to another executor; `coder`: a context's coder changes hands. */
    scope: Schema.Literals(["call", "coder"])
  }
) {}

export type RosterEvent =
  ExecutorLeased | ExecutorReleased | ExecutorExcluded | ExecutorResumed | ExecutorHandedOver

const resumedWords: Readonly<Record<ExecutorResumed["why"], string>> = {
  expired: "back in the round",
  health: "answers its health check again; back in the round",
  resumed: "resumed"
}

/**
 * The line the classic terminal shows for a roster event — the same words
 * the roster used to publish as `Info` — or `undefined` for one it does not
 * show (a release) and for any other event.
 */
/** `codex#2` for a numbered clone, the bare executor otherwise (ADR 0033). */
export const cloneName = (executor: string, clone: number | undefined): string =>
  clone === undefined ? executor : `${executor}#${clone}`

export const rosterEventMessage = (event: FlowEvent): string | undefined => {
  const forLabel = (label: string | undefined): string =>
    label === undefined ? "" : ` for ${label}`
  switch (event._tag) {
    case "ExecutorLeased": {
      const taken = `roster: ${cloneName(event.executor, event.clone)} takes ${event.role}${forLabel(event.label)}${
        event.purpose === undefined ? "" : ` · ${event.purpose}`
      }`
      if (event.because === undefined && event.borrowed !== true) {
        return taken
      }
      const why =
        event.because === "held"
          ? `every other executor that takes ${event.role} is held by a coder`
          : event.because === "out"
            ? `every other executor that takes ${event.role} is out of the round`
            : `no other executor can take ${event.role}`
      return event.borrowed === true
        ? `${taken} on its own coder's slot — not independent (${why})`
        : `${taken} on its own slot — not independent (${why})`
    }
    case "ExecutorExcluded":
      return `roster: ${event.executor} out of the round ${event.reason}`
    case "ExecutorResumed":
      return `roster: ${event.executor} ${resumedWords[event.why]}`
    case "ExecutorHandedOver":
      return event.scope === "coder"
        ? `roster: ${event.label ?? "the run"}: handing the coder over from ${event.from} (${event.reason})`
        : `roster: ${event.role}${forLabel(event.label)} moves off ${event.from} (${event.reason})`
    default:
      return undefined
  }
}

export const FlowEvent = Schema.Union([
  JudgmentObserved,
  BlackboardRun,
  StageStarted,
  StageCompleted,
  StageFailed,
  Aborted,
  Info,
  ToolUse,
  AssistantMessage,
  TokensUsed,
  UsageProgress,
  ReviewFindings,
  CapabilityUsedEvent,
  CapabilityDeniedEvent,
  CapabilityUnenforceable,
  EvidenceChecked,
  ReviewFindingDemoted,
  ExecutorLeased,
  ExecutorReleased,
  ExecutorExcluded,
  ExecutorResumed,
  ExecutorHandedOver,
  StoryJudged,
  SupervisorActed,
  RoundtableTurn,
  BriefReported,
  Timed,
  Began,
  TasksPlanned,
  TaskStarted,
  TaskCompleted,
  StoryStatusChanged,
  ControlApplied,
  ControlRefused,
  CriterionChecked,
  Parked
])
export type FlowEvent = typeof FlowEvent.Type

export const FlowEventsValues = Object.freeze({
  CapabilityUsed: (capability: string, operation: string): CapabilityUsedEvent =>
    new CapabilityUsedEvent({ capability, operation }),
  CapabilityDenied: (capability: string, operation: string): CapabilityDeniedEvent =>
    new CapabilityDeniedEvent({ capability, operation }),
  CapabilityUnenforceable: (detail: string): CapabilityUnenforceable =>
    new CapabilityUnenforceable({ detail })
})

export interface FlowEventsShape {
  readonly publish: (event: FlowEvent) => Effect.Effect<void>
}

/** A concurrent unit of work whose events should say so (a story, ADR 0013/0019). */
export interface Lane {
  /** Stable key: the story id. */
  readonly lane: string
  /** The executor working it now; read at every publish, so a handover shows. */
  readonly executor?: Effect.Effect<string | undefined>
  /** The coder's clone number, read at every publish as `executor` is (ADR 0033). */
  readonly clone?: Effect.Effect<number | undefined>
  /** The lane's working directory, dropped from tool arguments (the lane already names it). */
  readonly workDir?: string
}

/** Tool arguments without the lane's own directory: `cd <dir> && x` → `x`, `<dir>/src/a` → `src/a`. */
export const shortenLaneArgs = (args: string, workDir: string | undefined): string => {
  if (workDir === undefined || workDir.length === 0) {
    return args
  }
  const root = workDir.replace(/\/+$/, "")
  return args.split(`cd ${root} && `).join("").split(`${root}/`).join("")
}

export type FlowEventTag = FlowEvent["_tag"]
/** Each event class by its tag: what a table keyed by tag is typed over. */
export type FlowEventByTag = {
  readonly [K in FlowEventTag]: Extract<FlowEvent, { readonly _tag: K }>
}
type Tag = FlowEventTag
type EventOf = FlowEventByTag

/** The lane an event is in, and the executor working it when the event names one. */
export interface LaneRef {
  readonly lane: string
  readonly executor?: string
}

/** What `withLane` knows of its lane when an event passes through it. */
export interface LaneTags {
  readonly lane: string
  readonly executor: string | undefined
  readonly clone: number | undefined
  readonly workDir: string | undefined
}

/**
 * How an event stands to lanes. `none`: it has no lane. `carried`: its
 * producer names the lane, and `withLane` leaves it alone. `stamped`:
 * `withLane` names the lane on one published without, through `stamp`.
 */
export interface LaneRule<E> {
  readonly lane: "none" | "carried" | "stamped"
  readonly read?: (event: E) => LaneRef | undefined
  readonly stamp?: (event: E, tags: LaneTags) => E
}

interface Unlaned {
  readonly lane: "none"
}
interface Carried<E> {
  readonly lane: "carried"
  readonly read: (event: E) => LaneRef | undefined
}
interface Stamped<E> extends Omit<Carried<E>, "lane"> {
  readonly lane: "stamped"
  readonly stamp: (event: E, tags: LaneTags) => E
}

const readLane = (event: {
  readonly lane?: string
  readonly executor?: string
}): LaneRef | undefined =>
  event.lane === undefined
    ? undefined
    : { lane: event.lane, ...(event.executor === undefined ? {} : { executor: event.executor }) }

const unlaned: Unlaned = { lane: "none" }
const carried: Carried<{ readonly lane?: string }> = { lane: "carried", read: readLane }
const stamped = <E extends { readonly lane?: string; readonly executor?: string }>(
  stamp: (event: E, tags: LaneTags) => E
): Stamped<E> => ({ lane: "stamped", read: readLane, stamp })

/** The lane and, when it has one, the executor working it. */
const seat = (tags: LaneTags): LaneRef => ({
  lane: tags.lane,
  ...(tags.executor === undefined ? {} : { executor: tags.executor })
})

const laneRules = {
  JudgmentObserved: unlaned,
  BlackboardRun: unlaned,
  StageStarted: stamped<StageStarted>((event, tags) =>
    StageStarted.make({ stage: event.stage, ...seat(tags) })
  ),
  StageCompleted: stamped<StageCompleted>((event, tags) =>
    StageCompleted.make({ stage: event.stage, ...seat(tags) })
  ),
  StageFailed: stamped<StageFailed>((event, tags) =>
    StageFailed.make({ stage: event.stage, message: event.message, ...seat(tags) })
  ),
  Aborted: unlaned,
  Info: stamped<Info>((event, tags) => Info.make({ message: event.message, ...seat(tags) })),
  ToolUse: stamped<ToolUse>((event, tags) =>
    ToolUse.make({
      tool: event.tool,
      args: shortenLaneArgs(event.args, tags.workDir),
      ...(event.parent === undefined ? {} : { parent: event.parent }),
      ...seat(tags)
    })
  ),
  AssistantMessage: stamped<AssistantMessage>((event, tags) =>
    AssistantMessage.make({ text: event.text, ...seat(tags) })
  ),
  TokensUsed: stamped<TokensUsed>((event, tags) =>
    TokensUsed.make({
      agent: event.agent,
      usage: event.usage,
      ...(event.model === undefined ? {} : { model: event.model }),
      ...seat(tags),
      // The lane's clone is its coder's: a reviewer or judge on the
      // lane's events ran on another executor (ADR 0033).
      ...(event.agent === "coder" && tags.clone !== undefined ? { clone: tags.clone } : {})
    })
  ),
  UsageProgress: stamped<UsageProgress>((event, tags) =>
    UsageProgress.make({
      call: event.call,
      ...(event.usage === undefined ? {} : { usage: event.usage }),
      ...(event.done === undefined ? {} : { done: event.done }),
      ...seat(tags)
    })
  ),
  ReviewFindings: stamped<ReviewFindings>((event, tags) =>
    ReviewFindings.make({
      round: event.round,
      settled: event.settled,
      issues: event.issues,
      ...(event.diffLines === undefined ? {} : { diffLines: event.diffLines }),
      ...seat(tags)
    })
  ),
  CapabilityUsed: unlaned,
  CapabilityDenied: unlaned,
  CapabilityUnenforceable: unlaned,
  EvidenceChecked: carried,
  ReviewFindingDemoted: carried,
  ExecutorLeased: unlaned,
  ExecutorReleased: unlaned,
  ExecutorExcluded: unlaned,
  ExecutorResumed: unlaned,
  ExecutorHandedOver: unlaned,
  StoryJudged: carried,
  SupervisorActed: carried,
  RoundtableTurn: carried,
  BriefReported: carried,
  // The lane's executor is its coder's: it names a coder call or tool, not
  // a reviewer's or judge's call made on another executor.
  Timed: stamped<Timed>((event, tags) =>
    Timed.make({
      ...event,
      lane: tags.lane,
      ...(tags.executor !== undefined &&
      ((event.kind === "model" && event.label === "coder") || event.kind === "tool")
        ? { executor: tags.executor }
        : {})
    })
  ),
  Began: stamped<Began>((event, tags) =>
    Began.make({
      ...event,
      lane: tags.lane,
      ...(tags.executor !== undefined && event.kind === "model" && event.label === "coder"
        ? { executor: tags.executor }
        : {})
    })
  ),
  TasksPlanned: stamped<TasksPlanned>((event, tags) =>
    TasksPlanned.make({ tasks: event.tasks, ...seat(tags) })
  ),
  TaskStarted: stamped<TaskStarted>((event, tags) =>
    TaskStarted.make({
      index: event.index,
      count: event.count,
      title: event.title,
      ...(event.satisfies === undefined ? {} : { satisfies: event.satisfies }),
      ...seat(tags),
      // A parallel task names its own coder, not the lane's (ADR 0034).
      ...(event.parallel === undefined ? {} : { parallel: event.parallel }),
      ...(event.executor === undefined ? {} : { executor: event.executor }),
      ...(event.clone === undefined ? {} : { clone: event.clone })
    })
  ),
  TaskCompleted: stamped<TaskCompleted>((event, tags) =>
    TaskCompleted.make({
      index: event.index,
      count: event.count,
      title: event.title,
      ...seat(tags)
    })
  ),
  StoryStatusChanged: unlaned,
  ControlApplied: unlaned,
  ControlRefused: unlaned,
  CriterionChecked: carried,
  Parked: carried
} satisfies {
  // An event with a `lane` field cannot be declared unlaned, nor the reverse.
  readonly [K in Tag]: "lane" extends keyof EventOf[K]
    ? Carried<EventOf[K]> | Stamped<EventOf[K]>
    : Unlaned
}

/**
 * Every event's standing to lanes. Exhaustive by type: adding an event class
 * without an entry here fails `pnpm typecheck`.
 */
export const eventLanes: { readonly [K in Tag]: LaneRule<EventOf[K]> } = laneRules

// A tag and its event are one value's, so the rule found by the tag takes the
// event. TypeScript does not correlate the two across the union; reading the
// rule through a generic key is the step that lets it.
const ruleOf = <K extends Tag>(tag: K): LaneRule<EventOf[K]> => eventLanes[tag]

/** The lane of any event that is in one, and its executor when the event names it. */
export const laneOf = (event: FlowEvent): LaneRef | undefined => ruleOf(event._tag).read?.(event)

const stampedWith = (event: FlowEvent, tags: LaneTags): FlowEvent => {
  const rule = ruleOf(event._tag)
  return rule.stamp === undefined || rule.read?.(event) !== undefined
    ? event
    : rule.stamp(event, tags)
}

export const LaneKind = Schema.Literals(["story", "attendee", "specialist"])
/** What a lane stands for: a story's coder (ADR 0022), a roundtable attendee (ADR 0046), or a taskforce specialist (ADR 0047). */
export type LaneKind = typeof LaneKind.Type

/** A lane as its opening stage names it. */
export interface LaneName {
  readonly kind: LaneKind
  readonly id: string
}

const isLaneKind = Schema.is(LaneKind)
const laneStagePattern = /^(\S+) (.+)$/u

/**
 * The lane protocol, read side: a lane opens with a `StageStarted` whose stage
 * is `<kind> <id>` and whose lane is that id (names may hold spaces), and
 * closes when the same stage completes or fails.
 */
const laneNamed = (stage: string, lane: string | undefined): LaneName | undefined => {
  const [, kind, id] = laneStagePattern.exec(stage) ?? []
  return kind !== undefined && isLaneKind(kind) && id !== undefined && id === lane
    ? { kind, id }
    : undefined
}

/** The lane this event opens, when it is the `StageStarted` that opens one. */
export const laneOpened = (event: FlowEvent): LaneName | undefined =>
  event._tag === "StageStarted" ? laneNamed(event.stage, event.lane) : undefined

/** The lane this event closes, when it is the end of the stage that opened one. */
export const laneClosed = (
  event: FlowEvent
): (LaneName & { readonly failed: boolean }) | undefined => {
  if (event._tag !== "StageCompleted" && event._tag !== "StageFailed") {
    return undefined
  }
  const named = laneNamed(event.stage, event.lane)
  return named === undefined ? undefined : { ...named, failed: event._tag === "StageFailed" }
}

/**
 * The same events, stamped with a lane: every stage, message, tool call and
 * token report says which story it belongs to and which executor works it.
 * An event already stamped (a nested context) keeps its own lane.
 */
export const withLane = (events: FlowEventsShape, lane: Lane): FlowEventsShape => ({
  publish: (event) =>
    Effect.flatMap(lane.executor ?? Effect.succeed(undefined), (executor) =>
      Effect.flatMap(lane.clone ?? Effect.succeed(undefined), (clone) =>
        events.publish(
          stampedWith(event, { lane: lane.lane, executor, clone, workDir: lane.workDir })
        )
      )
    )
})

/** Publish an observation, rendering the same decision and outcome in advise mode. */
export const publishJudgmentObserved = Effect.fn("@llm4ts/flow/FlowEvents.publishJudgmentObserved")(
  function* (events: FlowEventsShape, observation: JudgmentObserved): Effect.fn.Return<void> {
    yield* events.publish(observation)
    if (observation.mode === "advise") {
      yield* events.publish(
        Info.make({
          message: `judgment ${observation.consumer} '${observation.key}': ${observation.decision}; outcome ${JSON.stringify(observation.outcome)}`
        })
      )
    }
  }
)

export class FlowEvents extends Context.Service<FlowEvents, FlowEventsShape>()(
  "@llm4ts/flow/FlowEvents"
) {}

const noopFlowEvents = FlowEvents.of({
  publish: (_event) => Effect.void
})

export const FlowEventsNoop = Layer.succeed(FlowEvents)(noopFlowEvents)

export interface CollectingFlowEvents extends FlowEventsShape {
  readonly recorded: Effect.Effect<ReadonlyArray<FlowEvent>>
}

export const makeCollectingFlowEvents: Effect.Effect<CollectingFlowEvents> = Effect.map(
  Ref.make<ReadonlyArray<FlowEvent>>([]),
  (events) => ({
    publish: (event) => Ref.update(events, (recorded) => [...recorded, event]),
    recorded: Ref.get(events)
  })
)

/** How a consumer stands against what the hub published; see `FlowEventHub.drained`. */
export interface DrainReport {
  /** Every consumer handled every event it was owed, and none joined late. */
  readonly complete: boolean
  /** Consumers still short when the wait ended, and by how many events. */
  readonly behind: ReadonlyArray<{ readonly name: string; readonly missing: number }>
  /**
   * Consumers meant to see the whole run that subscribed after events were
   * published: those events never reached them, however long anyone waits.
   */
  readonly late: ReadonlyArray<{ readonly name: string; readonly missed: number }>
}

export interface FlowEventConsumer {
  readonly name: string
  /** Whether this consumer alone handled everything it was owed, within `timeout`. */
  readonly caughtUp: (timeout?: Duration.Input) => Effect.Effect<boolean>
}

export interface ConsumeOptions {
  /**
   * `start` (the default): the consumer accounts for the whole run, so
   * joining after an event was published is reported by `drained`. `now`:
   * it is owed only what is published from here on.
   */
  readonly from?: "start" | "now"
}

export interface FlowEventHub extends FlowEventsShape {
  readonly subscribe: Effect.Effect<PubSub.Subscription<FlowEvent>, never, Scope.Scope>
  readonly stream: Stream.Stream<FlowEvent>
  readonly publishedCount: Effect.Effect<number>
  /**
   * Runs `handle` on every event published from here on, in order, on a fiber
   * of the scope. The one consumer loop: the hub counts what each consumer
   * handled, so nobody keeps a counter of their own.
   */
  readonly consume: (
    name: string,
    handle: (event: FlowEvent) => Effect.Effect<void>,
    options?: ConsumeOptions
  ) => Effect.Effect<FlowEventConsumer, never, Scope.Scope>
  /**
   * Waits, at most `timeout`, for every live consumer to handle what it was
   * owed, then says who fell short. A late subscriber ends the wait at once:
   * no wait can bring back what it missed.
   */
  readonly drained: (timeout?: Duration.Input) => Effect.Effect<DrainReport>
}

interface ConsumerState {
  readonly name: string
  /** Events published before this consumer subscribed. */
  readonly baseline: number
  readonly wholeRun: boolean
  readonly handled: Ref.Ref<number>
}

export const makeFlowEventHub = Effect.fn("@llm4ts/flow/FlowEvents.makeHub")(function* (
  capacity = 64
): Effect.fn.Return<FlowEventHub> {
  const events = yield* PubSub.bounded<FlowEvent>(capacity)
  const published = yield* Ref.make(0)
  const consumers = yield* Ref.make<ReadonlyArray<ConsumerState>>([])
  // Held across a publish and its count, and across a subscription and the
  // count it reads, so a consumer's baseline is exact: every event counted in
  // it was published before the subscription, every later one reaches it.
  const order = yield* Semaphore.make(1)

  const missingOf = (consumer: ConsumerState, target: number): Effect.Effect<number> =>
    Effect.map(Ref.get(consumer.handled), (handled) =>
      Math.max(0, target - consumer.baseline - handled)
    )

  const waitFor = (
    who: Effect.Effect<ReadonlyArray<ConsumerState>>,
    timeout: Duration.Input
  ): Effect.Effect<ReadonlyArray<{ readonly name: string; readonly missing: number }>> =>
    Effect.gen(function* () {
      const target = yield* Ref.get(published)
      const behind = Effect.flatMap(who, (all) =>
        Effect.forEach(all, (consumer) =>
          Effect.map(missingOf(consumer, target), (missing) => ({ name: consumer.name, missing }))
        ).pipe(Effect.map((rows) => rows.filter((row) => row.missing > 0)))
      )
      const poll: Effect.Effect<void> = Effect.suspend(() =>
        Effect.flatMap(behind, (rows) =>
          rows.length === 0 ? Effect.void : Effect.yieldNow.pipe(Effect.andThen(poll))
        )
      )
      // Bounded on purpose. A consumer can fall permanently short, a handler
      // that never returns among the ways, and an unbounded wait then pegs a
      // core forever and swallows the end of the run.
      yield* Effect.timeoutOption(poll, timeout)
      return yield* behind
    })

  return {
    // Counted AFTER delivery, and only when the PubSub accepted the event.
    // Tallying first meant a publish interrupted while backpressured (a
    // bounded PubSub suspends when a subscriber is behind) left `published`
    // permanently above anything a consumer could ever reach, and every
    // drain waiting on it never finished.
    publish: (event) =>
      order.withPermit(
        PubSub.publish(events, event).pipe(
          Effect.flatMap((accepted) =>
            accepted ? Ref.update(published, (count) => count + 1) : Effect.void
          ),
          Effect.asVoid
        )
      ),
    subscribe: PubSub.subscribe(events),
    stream: Stream.fromPubSub(events),
    publishedCount: Ref.get(published),
    consume: (name, handle, options) =>
      Effect.gen(function* () {
        const handled = yield* Ref.make(0)
        const [subscription, baseline] = yield* order.withPermit(
          Effect.all([PubSub.subscribe(events), Ref.get(published)])
        )
        const state: ConsumerState = {
          name,
          baseline,
          wholeRun: options?.from !== "now",
          handled
        }
        yield* Ref.update(consumers, (all) => [...all, state])
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((event) =>
            handle(event).pipe(Effect.andThen(Ref.update(handled, (count) => count + 1)))
          ),
          Effect.forkScoped
        )
        // A consumer whose scope closed handles nothing more: nobody waits on it.
        yield* Effect.addFinalizer(() =>
          Ref.update(consumers, (all) => all.filter((other) => other !== state))
        )
        return {
          name,
          caughtUp: (timeout = defaultDrainTimeout) =>
            Effect.map(waitFor(Effect.succeed([state]), timeout), (rows) => rows.length === 0)
        }
      }),
    drained: (timeout = defaultDrainTimeout) =>
      Effect.gen(function* () {
        const late = (yield* Ref.get(consumers))
          .filter((consumer) => consumer.wholeRun && consumer.baseline > 0)
          .map((consumer) => ({ name: consumer.name, missed: consumer.baseline }))
        const behind = yield* waitFor(Ref.get(consumers), late.length === 0 ? timeout : 0)
        return { complete: behind.length === 0 && late.length === 0, behind, late }
      })
  }
})

/** How long a consumer waits to catch up before the run moves on regardless. */
export const defaultDrainTimeout = "3 seconds"
