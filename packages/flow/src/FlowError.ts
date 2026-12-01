import * as Schema from "effect/Schema"
import { Capability } from "@llm4ts/core/Capability"
import { LlmError } from "@llm4ts/core/Errors"

export class PersistenceError extends Schema.TaggedError<PersistenceError>()("Persistence", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

export class PlanParseError extends Schema.TaggedError<PlanParseError>()("PlanParse", {
  message: Schema.String
}) {}

export class UnsupportedSchemaVersion extends Schema.TaggedError<UnsupportedSchemaVersion>()(
  "UnsupportedSchemaVersion",
  {
    path: Schema.String,
    expected: Schema.Int,
    actual: Schema.Int
  }
) {
  get message(): string {
    return `unsupported schema version in ${this.path}: expected ${this.expected}, received ${this.actual}`
  }
}

export class WorkspacePathError extends Schema.TaggedError<WorkspacePathError>()("WorkspacePath", {
  path: Schema.String,
  message: Schema.String
}) {}

export class WorkspaceLimitError extends Schema.TaggedError<WorkspaceLimitError>()(
  "WorkspaceLimit",
  {
    operation: Schema.String,
    limit: Schema.Int,
    actual: Schema.Int,
    path: Schema.optionalKey(Schema.String)
  }
) {
  get message(): string {
    const where = this.path === undefined ? "" : ` (${this.path})`
    return `${this.operation} exceeded limit ${this.limit}; received ${this.actual}${where}`
  }
}

export class WorkspaceIoError extends Schema.TaggedError<WorkspaceIoError>()("WorkspaceIo", {
  operation: Schema.String,
  path: Schema.String,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

export class FlowAborted extends Schema.TaggedError<FlowAborted>()("Aborted", {
  message: Schema.String
}) {}

export class ProcessError extends Schema.TaggedError<ProcessError>()("Process", {
  message: Schema.String,
  detail: Schema.String
}) {}

/**
 * A failure rendered for a human. `ProcessError.message` is only the command
 * that failed — reporting it alone (`git diff --name-only main...HEAD`) says
 * nothing about why, so the process output that explains it is appended.
 */
export const describeFlowError = (error: unknown): string => {
  const base = error instanceof Error && error.message.length > 0 ? error.message : String(error)
  const detail =
    typeof error === "object" &&
    error !== null &&
    "detail" in error &&
    typeof error.detail === "string"
      ? error.detail.trim()
      : ""
  return detail.length === 0 || base.includes(detail) ? base : `${base}: ${detail}`
}

export class FlowLlmError extends Schema.TaggedError<FlowLlmError>()("Llm", {
  message: Schema.String,
  cause: Schema.optionalKey(LlmError)
}) {
  static readonly from = (cause?: typeof LlmError.Type): FlowLlmError =>
    FlowLlmError.make({
      message: cause?.message ?? "LLM request failed",
      ...(cause === undefined ? {} : { cause })
    })
}

export class FlowCapabilityDenied extends Schema.TaggedError<FlowCapabilityDenied>()(
  "CapabilityDenied",
  {
    capability: Capability,
    operation: Schema.String
  }
) {
  get message(): string {
    const capability =
      this.capability._tag === "Exec" ? `Exec(${this.capability.command})` : this.capability._tag
    return `capability ${capability} denied for ${this.operation}`
  }
}

export class ColumnNotFound extends Schema.TaggedError<ColumnNotFound>()("ColumnNotFound", {
  title: Schema.String,
  available: Schema.Array(Schema.String)
}) {
  get message(): string {
    return `column "${this.title}" not found on the card table; available: ${this.available.join(", ")}`
  }
}

export class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()("BudgetExceeded", {
  metric: Schema.Literals(["tokens", "costUsd"]),
  limit: Schema.Number,
  actual: Schema.Number
}) {
  get message(): string {
    return `${this.metric} budget exceeded: limit ${this.limit}, actual ${this.actual}`
  }
}

/** A story plan that failed deterministic validation — every violation, not the first (ADR 0013). */
export class StoryPlanInvalid extends Schema.TaggedError<StoryPlanInvalid>()("StoryPlanInvalid", {
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    return `story plan invalid:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** A story branch changed paths outside the story's declared `owned` set. */
export class PerimeterViolation extends Schema.TaggedError<PerimeterViolation>()(
  "PerimeterViolation",
  {
    story: Schema.String,
    outside: Schema.Array(Schema.String),
    sharedReadOnly: Schema.Array(Schema.String)
  }
) {
  get message(): string {
    const lines = [`story '${this.story}' changed paths outside its perimeter:`]
    for (const path of this.sharedReadOnly) {
      lines.push(`- ${path} (shared read-only: revert it, or request it as a dedicated story)`)
    }
    for (const path of this.outside) {
      lines.push(`- ${path} (not in the story's owned paths)`)
    }
    return lines.join("\n")
  }
}

/** The coder ended a story with `BLOCKED_ON:` — unplanned work belongs to another story. */
export class MissingDependency extends Schema.TaggedError<MissingDependency>()(
  "MissingDependency",
  {
    story: Schema.String,
    need: Schema.String
  }
) {
  get message(): string {
    return `story '${this.story}' is blocked on unplanned work: ${this.need}`
  }
}

/** A story branch did not merge cleanly into the epic branch; the merge was aborted. */
export class MergeConflict extends Schema.TaggedError<MergeConflict>()("MergeConflict", {
  branch: Schema.String,
  into: Schema.String,
  paths: Schema.Array(Schema.String),
  /** What git said when no path is in conflict — a merge refused before it started. */
  detail: Schema.optionalKey(Schema.String)
}) {
  get message(): string {
    if (this.paths.length > 0) {
      return `merging '${this.branch}' into '${this.into}' conflicted: ${this.paths.join(", ")}`
    }
    const why = this.detail === undefined || this.detail.length === 0 ? "" : `: ${this.detail}`
    return `merging '${this.branch}' into '${this.into}' failed${why}`
  }
}

/**
 * The epic checkout holds changes no story may make there — a coder worked
 * outside its worktree. Every later merge and epic gate would inherit them,
 * so the executor stops launching stories until an operator cleans it.
 */
export class EpicCheckoutDirty extends Schema.TaggedError<EpicCheckoutDirty>()(
  "EpicCheckoutDirty",
  {
    checkout: Schema.String,
    paths: Schema.Array(Schema.String),
    /** The story that had just finished when the change was found. */
    story: Schema.optionalKey(Schema.String)
  }
) {
  get message(): string {
    const suspect = this.story === undefined ? "" : ` (found after story '${this.story}' finished)`
    return [
      `the epic checkout ${this.checkout} has uncommitted changes${suspect} — a coder worked outside its worktree:`,
      ...this.paths.map((path) => `- ${path}`),
      "Move each change into the owning story's worktree or discard it, then rerun."
    ].join("\n")
  }
}

/** A roster file that failed to load or validate — every violation, not the first (ADR 0019). */
export class RosterInvalid extends Schema.TaggedError<RosterInvalid>()("RosterInvalid", {
  path: Schema.optionalKey(Schema.String),
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    const where = this.path === undefined ? "" : ` (${this.path})`
    return `roster invalid${where}:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** An epic asked to land while some of its stories are not merged into the epic branch yet. */
export class EpicIncomplete extends Schema.TaggedError<EpicIncomplete>()("EpicIncomplete", {
  epicId: Schema.String,
  stories: Schema.Array(Schema.String)
}) {
  get message(): string {
    return `epic '${this.epicId}' is not finished; not merged yet: ${this.stories.join(", ")} — run the epic until every story merges, then land it`
  }
}

/**
 * A run of an epic ended with stories failed, waiting or skipped (ADR 0058). Raised
 * after the board, the report and the retro hint are written, so the run
 * ends `failed` and its process exits non-zero.
 */
export class EpicUnfinished extends Schema.TaggedError<EpicUnfinished>()("EpicUnfinished", {
  epicId: Schema.String,
  done: Schema.Int,
  failed: Schema.Int,
  waiting: Schema.Int,
  skipped: Schema.Int,
  report: Schema.String
}) {
  get message(): string {
    return `epic '${this.epicId}' is not finished: ${this.done} done, ${this.failed} failed, ${this.waiting} waiting${
      this.skipped === 0 ? "" : `, ${this.skipped} skipped`
    } — see ${this.report}; run the epic again to resume`
  }
}

/** Landing an epic failed; the target branch was left untouched. */
export class LandingFailed extends Schema.TaggedError<LandingFailed>()("LandingFailed", {
  epicBranch: Schema.String,
  target: Schema.String,
  reason: Schema.String
}) {
  get message(): string {
    return `landing '${this.epicBranch}' on '${this.target}' failed, '${this.target}' is untouched: ${this.reason}`
  }
}

/** A refine round cannot start, or the epic cannot take one; the reason says what to do next (ADR 0021). */
export class RefineRefused extends Schema.TaggedError<RefineRefused>()("RefineRefused", {
  epicId: Schema.String,
  reason: Schema.String
}) {
  get message(): string {
    return `epic '${this.epicId}' cannot be refined: ${this.reason}`
  }
}

/** The start of every `RosterExhausted` message, so it is recognisable once wrapped. */
export const rosterExhaustedPrefix = "roster exhausted: no executor can ever take the role"

/**
 * No executor of the roster can ever take `role` in this run: none has the
 * role, or every one that has it is excluded for the run (ADR 0019). A
 * roster waits for an executor that will come back; this is the case where
 * none will.
 */
export class RosterExhausted extends Schema.TaggedError<RosterExhausted>()("RosterExhausted", {
  role: Schema.String,
  reasons: Schema.Array(Schema.String)
}) {
  get message(): string {
    const why = this.reasons.length === 0 ? "" : `: ${this.reasons.join("; ")}`
    return `${rosterExhaustedPrefix} '${this.role}'${why}`
  }
}

/** One story failed; carries the story id so a fail-fast run names its cause. */
/**
 * A loop that stopped making progress (ADR 0027 decision 11): the review
 * round saw the same diff twice, the coder repeated one tool call too many
 * times, or the seat went silent for too long. A stopping condition the
 * model does not control; the story fails and the retro diagnoses.
 */
export class Stalled extends Schema.TaggedError<Stalled>()("Stalled", {
  signal: Schema.Literals(["identical-diff", "repeated-tool-call", "silence", "no-progress"]),
  detail: Schema.String
}) {
  get message(): string {
    return `stalled (${this.signal}): ${this.detail}`
  }
}

/** What stopped a story, for a caller that decides by it instead of reading `reason`. */
export const StoryFailureKind = Schema.Literals([
  "setup",
  "red-phase",
  "gates",
  "judge",
  "rescue",
  "merge"
])
export type StoryFailureKind = typeof StoryFailureKind.Type

/** The worktree could not be made ready, the coder's one turn at it included. */
export class StorySetupFailed extends Schema.TaggedError<StorySetupFailed>()("StorySetupFailed", {
  message: Schema.String
}) {}

/** The red phase wrote no test, or under a strict policy left a criterion without one. */
export class StoryRedPhaseFailed extends Schema.TaggedError<StoryRedPhaseFailed>()(
  "StoryRedPhaseFailed",
  { message: Schema.String }
) {}

/** The story's own gates were red where they had to be green. */
export class StoryGatesRed extends Schema.TaggedError<StoryGatesRed>()("StoryGatesRed", {
  message: Schema.String
}) {}

/** The judge did not clear the story within its rounds, and no rescue was tried. */
export class StoryJudgeNotCleared extends Schema.TaggedError<StoryJudgeNotCleared>()(
  "StoryJudgeNotCleared",
  { message: Schema.String }
) {}

/** The rescue turn (ADR 0054) left the gates red or the judge not cleared. */
export class StoryRescueFailed extends Schema.TaggedError<StoryRescueFailed>()(
  "StoryRescueFailed",
  { message: Schema.String }
) {}

/** The epic gates were red with the story merged, after its merge revisions. */
export class StoryMergeRed extends Schema.TaggedError<StoryMergeRed>()("StoryMergeRed", {
  message: Schema.String
}) {}

/** A failure the executor has only the text of: one read back from a story's recorded outcome. */
export class StoryStopped extends Schema.TaggedError<StoryStopped>()("StoryStopped", {
  message: Schema.String
}) {}

/** Why a story failed, as a tagged reason (ADR 0062): recover by it with `Effect.catchReason`. */
export const StoryFailureReason = Schema.Union([
  StorySetupFailed,
  StoryRedPhaseFailed,
  StoryGatesRed,
  StoryJudgeNotCleared,
  StoryRescueFailed,
  StoryMergeRed,
  StoryStopped
])
export type StoryFailureReason = typeof StoryFailureReason.Type

const failureKinds: Readonly<Record<StoryFailureReason["_tag"], StoryFailureKind | undefined>> = {
  StorySetupFailed: "setup",
  StoryRedPhaseFailed: "red-phase",
  StoryGatesRed: "gates",
  StoryJudgeNotCleared: "judge",
  StoryRescueFailed: "rescue",
  StoryMergeRed: "merge",
  StoryStopped: undefined
}

/** The reason for a failure of `kind` with this text; `StoryStopped` when the kind is not known. */
export const storyFailureReason = (
  kind: StoryFailureKind | undefined,
  message: string
): StoryFailureReason => {
  switch (kind) {
    case "setup":
      return StorySetupFailed.make({ message })
    case "red-phase":
      return StoryRedPhaseFailed.make({ message })
    case "gates":
      return StoryGatesRed.make({ message })
    case "judge":
      return StoryJudgeNotCleared.make({ message })
    case "rescue":
      return StoryRescueFailed.make({ message })
    case "merge":
      return StoryMergeRed.make({ message })
    case undefined:
      return StoryStopped.make({ message })
  }
}

export class StoryFailed extends Schema.TaggedError<StoryFailed>()("StoryFailed", {
  story: Schema.String,
  /** A string until 4.19; the text it held is this reason's `message`. */
  reason: StoryFailureReason
}) {
  get message(): string {
    return `story '${this.story}' failed: ${this.reason.message}`
  }
  /** What stopped the story, as the report records it; undefined for `StoryStopped`. */
  get kind(): StoryFailureKind | undefined {
    return failureKinds[this.reason._tag]
  }
}

/** A decisions or domains overlay that failed to parse or validate — every violation, not the first (ADR 0015). */
export class DecisionsInvalid extends Schema.TaggedError<DecisionsInvalid>()("DecisionsInvalid", {
  path: Schema.optionalKey(Schema.String),
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    const where = this.path === undefined ? "" : ` in ${this.path}`
    return `decisions invalid${where}:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** A refinement halted on questions only a human can answer; answer them in the file and rerun. */
export class OpenPointsPending extends Schema.TaggedError<OpenPointsPending>()(
  "OpenPointsPending",
  {
    path: Schema.String,
    points: Schema.Array(Schema.String)
  }
) {
  get message(): string {
    return (
      `${this.points.length} open point(s) in ${this.path} — answer them under '## Open points' and rerun:\n` +
      this.points.map((point) => `- ${point}`).join("\n")
    )
  }
}

/** `epic-design` needs the legacy repository's extract pack (docs/modernization/). */
export class ExtractPackMissing extends Schema.TaggedError<ExtractPackMissing>()(
  "ExtractPackMissing",
  {
    legacyRepo: Schema.String
  }
) {
  get message(): string {
    return `no extract pack under ${this.legacyRepo}/docs/modernization/specs — run modernize-extract on the legacy repository first`
  }
}

/** An epic brief that does not parse, or an approved one that fails its checks. */
export class EpicBriefInvalid extends Schema.TaggedError<EpicBriefInvalid>()("EpicBriefInvalid", {
  path: Schema.optionalKey(Schema.String),
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    const where = this.path === undefined ? "" : ` in ${this.path}`
    return `epic brief invalid${where}:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** `epic-stories` found a draft brief in the epic's folder; it plans only from an approved one. */
export class EpicBriefNotApproved extends Schema.TaggedError<EpicBriefNotApproved>()(
  "EpicBriefNotApproved",
  {
    path: Schema.String
  }
) {
  get message(): string {
    return `the epic brief at ${this.path} is a draft — set \`Status: approved\` once it is right, or run epic-design to revise it`
  }
}

/** Two page specs of one domain feature disagree on an API operation — never merged silently (ADR 0012 addendum). */
export class ContractConflict extends Schema.TaggedError<ContractConflict>()("ContractConflict", {
  feature: Schema.String,
  conflicts: Schema.Array(Schema.String)
}) {
  get message(): string {
    return `feature '${this.feature}' has conflicting API contracts:\n${this.conflicts.map((c) => `- ${c}`).join("\n")}`
  }
}

/** A persona card that does not parse: the file name is what the user asked for. */
export class PersonaInvalid extends Schema.TaggedError<PersonaInvalid>()("PersonaInvalid", {
  name: Schema.String,
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    return `persona card ${this.name} invalid:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** A roundtable meeting file that does not parse. */
export class MeetingInvalid extends Schema.TaggedError<MeetingInvalid>()("MeetingInvalid", {
  path: Schema.optionalKey(Schema.String),
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    const where = this.path === undefined ? "" : ` in ${this.path}`
    return `meeting invalid${where}:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** A roundtable turn record (`turns.jsonl`) with a line that does not decode. */
export class TurnsInvalid extends Schema.TaggedError<TurnsInvalid>()("TurnsInvalid", {
  path: Schema.optionalKey(Schema.String),
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    const where = this.path === undefined ? "" : ` in ${this.path}`
    return `turn record invalid${where}:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** A roundtable proposed its agenda and stopped for the owner to edit it. */
export class AgendaPending extends Schema.TaggedError<AgendaPending>()("AgendaPending", {
  path: Schema.String,
  items: Schema.Int
}) {
  get message(): string {
    return `${this.items} agenda item(s) proposed in ${this.path} — edit them under '## Agenda' and rerun, or pass --no-pause`
  }
}

/** A taskforce plan file that does not parse, or a proposal that does not hold (ADR 0047). */
export class PlanInvalid extends Schema.TaggedError<PlanInvalid>()("PlanInvalid", {
  path: Schema.optionalKey(Schema.String),
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    const where = this.path === undefined ? "" : ` in ${this.path}`
    return `taskforce plan invalid${where}:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** A taskforce report (`reports/<brief>.md`) that does not parse. */
export class ReportInvalid extends Schema.TaggedError<ReportInvalid>()("ReportInvalid", {
  path: Schema.optionalKey(Schema.String),
  violations: Schema.Array(Schema.String)
}) {
  get message(): string {
    const where = this.path === undefined ? "" : ` in ${this.path}`
    return `report invalid${where}:\n${this.violations.map((violation) => `- ${violation}`).join("\n")}`
  }
}

/** A taskforce proposed its plan and stopped for the owner to edit it. */
export class PlanPending extends Schema.TaggedError<PlanPending>()("PlanPending", {
  path: Schema.String,
  briefs: Schema.Int
}) {
  get message(): string {
    return `${this.briefs} brief(s) proposed in ${this.path} — edit them under '## Briefs' and rerun, or pass --no-pause`
  }
}

/** A writing run was asked for on a checkout another run is writing (ADR 0058). */
export class CheckoutBusy extends Schema.TaggedError<CheckoutBusy>()("CheckoutBusy", {
  workDir: Schema.String,
  lockPath: Schema.String,
  pid: Schema.Int,
  runId: Schema.String,
  flow: Schema.optionalKey(Schema.String),
  /** `children`: the run is gone, processes it started are not. */
  alive: Schema.Literals(["run", "children"]),
  groups: Schema.Array(Schema.Int)
}) {
  get message(): string {
    const run = `run ${this.runId}${this.flow === undefined ? "" : ` (${this.flow})`}`
    return this.alive === "run"
      ? `${this.workDir} is being written by ${run}, pid ${this.pid}; a second writing run is not started. Stop that run first`
      : `${run} is gone, but processes it started are still running and may write to ${this.workDir} (process group ${this.groups.join(", ")}). End them and run again; if they are not that run's, remove ${this.lockPath}`
  }
}

/** A task whose runs were cut off too often is not started again (ADR 0056). */
export class TaskCutOff extends Schema.TaggedError<TaskCutOff>()("TaskCutOff", {
  task: Schema.String,
  cutOff: Schema.Int,
  /** The journal to delete to run the task once more. */
  journalPath: Schema.String
}) {
  get message(): string {
    return `task "${this.task}" was cut off ${this.cutOff} time(s) before it finished and is not started again; delete ${this.journalPath} to run it once more`
  }
}

export const FlowError = Schema.Union([
  PersistenceError,
  PlanParseError,
  UnsupportedSchemaVersion,
  WorkspacePathError,
  WorkspaceLimitError,
  WorkspaceIoError,
  FlowAborted,
  ProcessError,
  FlowLlmError,
  FlowCapabilityDenied,
  ColumnNotFound,
  BudgetExceeded,
  StoryPlanInvalid,
  PerimeterViolation,
  MissingDependency,
  MergeConflict,
  EpicCheckoutDirty,
  RosterExhausted,
  RosterInvalid,
  EpicIncomplete,
  EpicUnfinished,
  LandingFailed,
  StoryFailed,
  Stalled,
  DecisionsInvalid,
  OpenPointsPending,
  ContractConflict,
  ExtractPackMissing,
  EpicBriefInvalid,
  EpicBriefNotApproved,
  RefineRefused,
  PersonaInvalid,
  MeetingInvalid,
  TurnsInvalid,
  AgendaPending,
  PlanInvalid,
  ReportInvalid,
  PlanPending,
  CheckoutBusy,
  TaskCutOff
])
export type FlowError = typeof FlowError.Type
