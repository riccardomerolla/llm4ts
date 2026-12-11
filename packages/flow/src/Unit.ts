// Units (ADR 0066): one small verified run on a typed brief that ends with a
// typed result, launched by an outer harness that does its own planning.
// This module holds the values: the brief, the result and its question, the
// durable state with the state machine over its phases, and the refusals.
// The loops that run a unit, writing or reading, are UnitRun.ts.
import { createHash } from "node:crypto"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { CostCell } from "./CostLedger.ts"
import { isEstimatedModel } from "./EstimatedUsage.ts"
import { Severity } from "./ReviewModel.ts"
import { settingValue } from "./Settings.ts"

// ---- The brief ----------------------------------------------------------------

const Text = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0))

/** One command as its argv, such as `["pnpm", "test"]`. */
const Command = Schema.Array(Text).check(Schema.isMinLength(1))

const NonEmptyTexts = Schema.Array(Text).check(Schema.isMinLength(1))

/** A unit's id: also the name of its folder, `.llm4ts/units/<id>/`. */
export const UnitId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u, {
    message:
      "a unit id is 1 to 100 letters, digits, dots, dashes or underscores, not starting with a dot or dash"
  })
)

/** How far a unit may go before it asks: rounds, minutes per process and questions. */
export const UnitLimits = Schema.Struct({
  /** Review rounds per coding pass, and judge rounds, granted again by each answer. Default 3. */
  fixRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  /** Wall clock per process; reached, the unit asks whether to go on. Default none. */
  minutes: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Questions a unit asks before its verdict is `failed`. Default 3. */
  questions: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 })))
})
export type UnitLimits = typeof UnitLimits.Type

/** What every brief carries beside its kind's own fields. */
const briefFields = {
  id: UnitId,
  /** The coding agent (claude, codex, pi, …); absent, `LLM4TS_CODER`. */
  coder: Schema.optionalKey(Text),
  /** A pack: its gates, judge dimensions and lenses. */
  pack: Schema.optionalKey(Text),
  /** Gate commands; they win over the pack's. */
  gates: Schema.optionalKey(Schema.Array(Command)),
  /** The command that runs the tests; absent, the gate that looks like one. */
  test: Schema.optionalKey(Command),
  limits: Schema.optionalKey(UnitLimits),
  /** `commit` (default): one commit once the judge passes. `dirty`: none, the files listed. */
  handBack: Schema.optionalKey(Schema.Literals(["commit", "dirty"])),
  /** A label the harness groups its units by. */
  swarm: Schema.optionalKey(Text)
}

/** Write red tests for the criteria, freeze them, code, gate, review and judge. */
export const CodeBrief = Schema.Struct({
  kind: Schema.Literal("code"),
  ...briefFields,
  goal: Text,
  acceptance: NonEmptyTexts,
  owned: NonEmptyTexts,
  readFirst: Schema.optionalKey(Schema.Array(Text))
})
export type CodeBrief = typeof CodeBrief.Type

/** As `code` without the red tests: findings to fix, a failing gate to turn green, or both. */
export const FixBrief = Schema.Struct({
  kind: Schema.Literal("fix"),
  ...briefFields,
  findings: Schema.optionalKey(Schema.Array(Text)),
  failing: Schema.optionalKey(Command),
  owned: NonEmptyTexts,
  readFirst: Schema.optionalKey(Schema.Array(Text))
}).check(
  Schema.makeFilter(
    (brief) =>
      (brief.findings ?? []).length > 0 ||
      brief.failing !== undefined ||
      "a fix brief names its findings, its failing gate, or both"
  )
)
export type FixBrief = typeof FixBrief.Type

/** One revision git can name: never a flag, a path (`rev:path`) or `..`. */
const revision = /^[A-Za-z0-9_@][A-Za-z0-9._/@^~{}-]*$/u

/** The commits a review reads: one commit, or `from..to`, the commits `to` has over `from`. */
export interface CommitRange {
  readonly from?: string
  readonly to: string
}

/** `abc123` or `main..feature` as a range; anything else (`a...b`, `-x`, `a:b`) is undefined. */
export const parseCommits = (commits: string): CommitRange | undefined => {
  const parts = commits.split("..")
  const valid = (part: string | undefined): part is string =>
    part !== undefined && revision.test(part) && !part.includes("..")
  if (parts.length === 1 && valid(parts[0])) {
    return { to: parts[0] }
  }
  return parts.length === 2 && valid(parts[0]) && valid(parts[1])
    ? { from: parts[0], to: parts[1] }
    : undefined
}

/** A commit or a range of commits, read by the lenses and the judge; writes nothing. */
export const ReviewBrief = Schema.Struct({
  kind: Schema.Literal("review"),
  ...briefFields,
  /** `abc123`, or `main..feature`: never the working tree. */
  commits: Schema.String.check(
    Schema.makeFilter(
      (commits) =>
        parseCommits(commits) !== undefined ||
        "commits is one commit (`abc123`, `HEAD~1`) or a range `from..to`"
    )
  ),
  /** What the review should look at hardest; the judge is told it too. */
  focus: Schema.optionalKey(Text)
})
export type ReviewBrief = typeof ReviewBrief.Type

/** A question about the code, answered with files and lines; writes nothing. */
export const ExploreBrief = Schema.Struct({
  kind: Schema.Literal("explore"),
  ...briefFields,
  question: Text,
  /** Where to start looking. */
  paths: Schema.optionalKey(Schema.Array(Text))
})
export type ExploreBrief = typeof ExploreBrief.Type

export const UnitBrief = Schema.Union([CodeBrief, FixBrief, ReviewBrief, ExploreBrief])
export type UnitBrief = typeof UnitBrief.Type
export type UnitKind = UnitBrief["kind"]

/** The kinds that change the checkout: they take the writer lock and commit once or never. */
export type WritingBrief = CodeBrief | FixBrief

/** The kinds that write nothing: no writer lock, a read-only seat (ADR 0066 decision 7). */
export type ReadingBrief = ReviewBrief | ExploreBrief

export const isWritingKind = (kind: UnitKind): kind is WritingBrief["kind"] =>
  kind === "code" || kind === "fix"

export const isWritingBrief = (brief: UnitBrief): brief is WritingBrief => isWritingKind(brief.kind)

export const defaultFixRounds = 3
export const defaultQuestions = 3

/** The brief's limits with the defaults filled in; `minutes` stays absent when unset. */
export const limitsOf = (
  brief: UnitBrief
): { readonly fixRounds: number; readonly questions: number; readonly minutes?: number } => ({
  fixRounds: brief.limits?.fixRounds ?? defaultFixRounds,
  questions: brief.limits?.questions ?? defaultQuestions,
  ...(brief.limits?.minutes === undefined ? {} : { minutes: brief.limits.minutes })
})

/** The first line of what the unit is for: its commit subject and its task's title. */
export const unitTitle = (brief: WritingBrief): string => {
  const first = (text: string) => text.trim().split("\n")[0]?.trim() ?? text
  if (brief.kind === "code") {
    return first(brief.goal)
  }
  const finding = brief.findings?.[0]
  return finding !== undefined
    ? `fix: ${first(finding)}`
    : `fix: make \`${(brief.failing ?? []).join(" ")}\` pass`
}

/**
 * The commands a writing unit is held to (ADR 0066 decision 5): the brief's
 * gates, else the pack's, then its test command and a fix's failing one.
 * None at all is a refusal, `UnitGatesMissing`.
 */
export const unitGateCommands = (
  brief: WritingBrief,
  packGates: ReadonlyArray<ReadonlyArray<string>>
): ReadonlyArray<ReadonlyArray<string>> => {
  const listed = [
    ...(brief.gates ?? packGates),
    ...(brief.test === undefined ? [] : [brief.test]),
    ...(brief.kind === "fix" && brief.failing !== undefined ? [brief.failing] : [])
  ]
  const seen = new Set<string>()
  return listed.filter((command) => {
    const key = command.join("\u0000")
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
}

/**
 * The brief's hash: what the work is (ADR 0066 decision 3). Kind, goal or
 * findings, acceptance criteria, owned paths and gates, the test command and
 * the pack the gates may come from. The coder, the limits, `handBack`,
 * `swarm` and the files to read first stay out, so a unit that asked can be
 * resumed on another executor or with more time.
 */
export const briefHash = (brief: UnitBrief): string => {
  const what =
    brief.kind === "code"
      ? { goal: brief.goal, acceptance: brief.acceptance, owned: brief.owned }
      : brief.kind === "fix"
        ? { findings: brief.findings ?? [], failing: brief.failing, owned: brief.owned }
        : brief.kind === "review"
          ? { commits: brief.commits, focus: brief.focus }
          : { question: brief.question, paths: brief.paths }
  const canonical = JSON.stringify({
    kind: brief.kind,
    ...what,
    gates: brief.gates,
    test: brief.test,
    pack: brief.pack
  })
  return createHash("sha256").update(canonical).digest("hex")
}

// ---- Refusals ---------------------------------------------------------------

/** The brief did not decode; nothing was called. */
export class UnitBriefInvalid extends Schema.TaggedError<UnitBriefInvalid>()("UnitBriefInvalid", {
  message: Schema.String
}) {}

/** The same id names a unit whose brief was another (ADR 0066 decision 3). */
export class UnitBriefChanged extends Schema.TaggedError<UnitBriefChanged>()("UnitBriefChanged", {
  id: Schema.String,
  was: Schema.String,
  now: Schema.String
}) {
  get message(): string {
    return `unit ${this.id} ran on another brief (hash ${this.was.slice(0, 12)}, this one ${this.now.slice(0, 12)}): give the new work a new id, or \`llm4ts unit --drop ${this.id}\` first`
  }
}

/** A unit's agent tried to start a unit (ADR 0066 decision 9). */
export class UnitNested extends Schema.TaggedError<UnitNested>()("UnitNested", {
  outer: Schema.String
}) {
  get message(): string {
    return `this process runs under unit ${this.outer}: a unit cannot launch units; the harness that started it can, once it returns`
  }
}

/** A writing unit with nothing to hold its change to (ADR 0066 decision 5). */
export class UnitGatesMissing extends Schema.TaggedError<UnitGatesMissing>()("UnitGatesMissing", {
  id: Schema.String
}) {
  get message(): string {
    return `unit ${this.id} has no gates: add "gates" (and a "test" command) to the brief, or name a "pack" whose ## Gates lists them`
  }
}

/** A `review` or `explore` unit's agent whose harness would not keep it from writing. */
export class UnitSeatNotReadOnly extends Schema.TaggedError<UnitSeatNotReadOnly>()(
  "UnitSeatNotReadOnly",
  { id: Schema.String, problem: Schema.String }
) {
  get message(): string {
    return `unit ${this.id} writes nothing, so its agent must be read-only: ${this.problem}; name another "coder" in the brief`
  }
}

/**
 * A new writing unit found uncommitted changes: they would be swept into its
 * commit and charged to its perimeter. A resumed unit's own changes are fine.
 */
export class UnitCheckoutDirty extends Schema.TaggedError<UnitCheckoutDirty>()(
  "UnitCheckoutDirty",
  { id: Schema.String, paths: Schema.Array(Schema.String) }
) {
  get message(): string {
    const shown = this.paths.slice(0, 10).join(", ")
    const more = this.paths.length > 10 ? ` and ${this.paths.length - 10} more` : ""
    return `unit ${this.id} needs a clean checkout to start: commit or stash ${shown}${more}`
  }
}

/** Every reason a unit stops before a verdict, with no result written. */
export const UnitRefusal = Schema.Union([
  UnitBriefInvalid,
  UnitBriefChanged,
  UnitNested,
  UnitGatesMissing,
  UnitSeatNotReadOnly,
  UnitCheckoutDirty
])
export type UnitRefusal = typeof UnitRefusal.Type

/** Refuses with `UnitNested` when this process runs under a unit's agent. */
export const refuseNested = (
  environment: Readonly<Record<string, string | undefined>>
): Effect.Effect<void, UnitNested> => {
  const outer = settingValue("LLM4TS_UNIT", environment)
  return outer === undefined ? Effect.void : Effect.fail(UnitNested.make({ outer }))
}

/** Decodes a brief from the text of its JSON file. */
export const decodeBrief = (text: string): Effect.Effect<UnitBrief, UnitBriefInvalid> =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(UnitBrief))(text).pipe(
    Effect.mapError((error) => UnitBriefInvalid.make({ message: `brief: ${error.message}` }))
  )

/** A brief as the JSON file `llm4ts unit --brief` reads. */
export const encodeBrief = (brief: UnitBrief): Effect.Effect<string, Schema.SchemaError> =>
  Effect.map(Schema.encodeEffect(UnitBrief)(brief), (encoded) =>
    JSON.stringify(encoded, undefined, 2)
  )

// ---- The result -------------------------------------------------------------

/** What is undecided, the options the unit sees and the evidence (ADR 0066 decision 3). */
export const UnitQuestion = Schema.Struct({
  /** What stopped the unit: gates still red, the judge still below the bar, or the clock. */
  cause: Schema.Literals(["gates", "judge", "timeout"]),
  asked: Schema.String,
  options: Schema.Array(Schema.String),
  evidence: Schema.Array(Schema.String)
})
export type UnitQuestion = typeof UnitQuestion.Type

/** One thing a lens, a gate or the judge found, with the round it was found in. */
export const UnitFinding = Schema.Struct({
  source: Schema.Literals(["review", "judge"]),
  round: Schema.Int,
  severity: Severity,
  title: Schema.String,
  description: Schema.String,
  /** Where, when the lens said. */
  file: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int)
})
export type UnitFinding = typeof UnitFinding.Type

/** A gate command as it last ran, and the tail of what it printed. */
export const UnitGate = Schema.Struct({
  command: Schema.String,
  passed: Schema.Boolean,
  tail: Schema.String
})
export type UnitGate = typeof UnitGate.Type

/** One judge dimension as it was last scored. */
export const UnitDimension = Schema.Struct({
  id: Schema.String,
  score: Schema.Number,
  max: Schema.Number
})
export type UnitDimension = typeof UnitDimension.Type

/** Tokens and money every seat spent on the unit, over all its processes. */
export const UnitCost = Schema.Struct({
  prompt: Schema.Int,
  completion: Schema.Int,
  total: Schema.Int,
  /** Total tokens by seat: coder, reviewer, judge, judgment. */
  byAgent: Schema.Record(Schema.String, Schema.Int),
  /** What the backends reported in dollars, where any did. */
  usd: Schema.optionalKey(Schema.Number),
  /** Some of it was counted from characters, not reported by a backend. */
  estimated: Schema.Boolean
})
export type UnitCost = typeof UnitCost.Type

export const noCost: UnitCost = {
  prompt: 0,
  completion: 0,
  total: 0,
  byAgent: {},
  estimated: false
}

export const addCost = (left: UnitCost, right: UnitCost): UnitCost => {
  const byAgent: Record<string, number> = { ...left.byAgent }
  for (const [agent, total] of Object.entries(right.byAgent)) {
    byAgent[agent] = (byAgent[agent] ?? 0) + total
  }
  const usd =
    left.usd === undefined && right.usd === undefined
      ? undefined
      : (left.usd ?? 0) + (right.usd ?? 0)
  return {
    prompt: left.prompt + right.prompt,
    completion: left.completion + right.completion,
    total: left.total + right.total,
    byAgent,
    ...(usd === undefined ? {} : { usd }),
    estimated: left.estimated || right.estimated
  }
}

/** What one process spent, from its run's cost cells: every seat that published usage. */
export const costOfCells = (cells: ReadonlyArray<CostCell>): UnitCost => {
  const byAgent: Record<string, number> = {}
  let usd: number | undefined
  for (const cell of cells) {
    byAgent[cell.agent] = (byAgent[cell.agent] ?? 0) + cell.total
    if (cell.costUsd !== undefined) {
      usd = (usd ?? 0) + cell.costUsd
    }
  }
  return {
    prompt: cells.reduce((sum, cell) => sum + cell.prompt, 0),
    completion: cells.reduce((sum, cell) => sum + cell.completion, 0),
    total: cells.reduce((sum, cell) => sum + cell.total, 0),
    byAgent,
    ...(usd === undefined ? {} : { usd }),
    estimated: cells.some((cell) => isEstimatedModel(cell.model))
  }
}

const resultFields = {
  id: UnitId,
  /** The run of the process that wrote this result; `runs` in the state lists them all. */
  runId: Schema.String,
  /** The commit the unit started from: what the harness resets to. */
  base: Schema.String,
  swarm: Schema.optionalKey(Schema.String),
  findings: Schema.Array(UnitFinding),
  /** Review and judge rounds used, over all the unit's processes. */
  rounds: Schema.Int,
  cost: UnitCost
}

const writingFields = {
  ...resultFields,
  gates: Schema.Array(UnitGate),
  judge: Schema.Array(UnitDimension),
  /** The red tests, frozen by hash. */
  frozen: Schema.Array(Schema.String),
  /** Every path the unit changed: in its commit, or left in the working tree. */
  changed: Schema.Array(Schema.String)
}

const writingKind = Schema.Literals(["code", "fix"])

const writingResults = [
  Schema.Struct({
    kind: writingKind,
    verdict: Schema.Literal("accepted"),
    ...writingFields,
    /** Absent with `handBack: dirty`. */
    commit: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    kind: writingKind,
    verdict: Schema.Literal("question"),
    ...writingFields,
    question: UnitQuestion
  }),
  Schema.Struct({
    kind: writingKind,
    verdict: Schema.Literal("failed"),
    ...writingFields,
    reason: Schema.String
  })
] as const

/** What a review read: the commits from `from` (excluded) to `to`, and the files they change. */
export const ReviewedRange = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  files: Schema.Array(Schema.String)
})
export type ReviewedRange = typeof ReviewedRange.Type

const reviewResults = [
  Schema.Struct({
    kind: Schema.Literal("review"),
    /** `fail` is an answer: the review found a blocking problem. */
    verdict: Schema.Literals(["pass", "fail"]),
    ...resultFields,
    judge: Schema.Array(UnitDimension),
    reviewed: ReviewedRange
  }),
  Schema.Struct({
    kind: Schema.Literal("review"),
    /** The unit could not review: the commits did not resolve, or changed nothing. */
    verdict: Schema.Literal("failed"),
    ...resultFields,
    reason: Schema.String
  })
] as const

const Line = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/** A place an answer points at: a file of the checkout and a line in it, checked to exist. */
export const UnitAnchor = Schema.Struct({
  path: Schema.String,
  line: Line,
  endLine: Schema.optionalKey(Line),
  /** What is there. */
  note: Schema.String
})
export type UnitAnchor = typeof UnitAnchor.Type

/** An `explore` unit's answer: what the agent found, anchored in the code. */
export const UnitAnswer = Schema.Struct({
  answer: Text,
  anchors: Schema.Array(UnitAnchor).check(Schema.isMinLength(1))
})
export type UnitAnswer = typeof UnitAnswer.Type

const exploreResults = [
  Schema.Struct({
    kind: Schema.Literal("explore"),
    verdict: Schema.Literal("answered"),
    ...resultFields,
    answer: UnitAnswer
  }),
  Schema.Struct({
    kind: Schema.Literal("explore"),
    verdict: Schema.Literal("failed"),
    ...resultFields,
    reason: Schema.String
  })
] as const

/** What a unit ends with, by kind; each kind has its own verdicts (ADR 0066 decision 2). */
export const UnitResult = Schema.Union([...writingResults, ...reviewResults, ...exploreResults])
export type UnitResult = typeof UnitResult.Type
export type UnitVerdict = UnitResult["verdict"]
/** What a `code` or `fix` unit ends with. */
export type WritingResult = Extract<UnitResult, { readonly kind: "code" | "fix" }>

/**
 * The process's exit code per verdict: 0 on an answer the harness can take,
 * 1 on a review's `fail`, 2 on a question, 3 on `failed`.
 */
export const unitExitCodes = {
  accepted: 0,
  pass: 0,
  answered: 0,
  fail: 1,
  question: 2,
  failed: 3
} as const

/** The exit code of a unit that stopped before any verdict: refused, or broken off. */
export const unitRefusedExitCode = 4

export const unitExitCode = (result: UnitResult): number => unitExitCodes[result.verdict]

export const encodeUnitResult = (result: UnitResult): Effect.Effect<string, Schema.SchemaError> =>
  Effect.map(Schema.encodeEffect(UnitResult)(result), (encoded) =>
    JSON.stringify(encoded, undefined, 2)
  )

const firstLine = (text: string): string => text.split("\n")[0] ?? ""

/** ` (calc.mjs:3)` after a finding that names its place, else nothing. */
const findingPlace = (finding: UnitFinding): string =>
  finding.file === undefined
    ? ""
    : ` (${finding.file}${finding.line === undefined ? "" : `:${finding.line}`})`

/** The lines a verdict adds under the head, for a person at a terminal. */
const verdictLines = (result: UnitResult, head: string): ReadonlyArray<string> => {
  switch (result.verdict) {
    case "accepted":
      return [
        result.commit === undefined
          ? `${head}, left uncommitted: ${result.changed.join(", ") || "no change"}`
          : `${head}, commit ${result.commit.slice(0, 12)}`
      ]
    case "question":
      return [
        `${head} (${result.question.cause})`,
        `  ${result.question.asked}`,
        ...result.question.options.map((option) => `  - ${option}`),
        ...result.question.evidence.slice(0, 10).map((line) => `  > ${firstLine(line)}`),
        "  answer with --answer <file> on the same brief"
      ]
    case "pass":
    case "fail":
      return [
        `${head}, reviewed ${result.reviewed.from.slice(0, 12)}..${result.reviewed.to.slice(0, 12)} (${result.reviewed.files.length} file(s))`,
        ...result.findings
          .filter((finding) => result.verdict === "pass" || finding.severity === "Critical")
          .slice(0, 10)
          .map((finding) => `  [${finding.severity}] ${finding.title}${findingPlace(finding)}`)
      ]
    case "answered":
      return [
        head,
        ...result.answer.answer.split("\n").map((line) => `  ${line}`),
        ...result.answer.anchors.map(
          (anchor) =>
            `  ${anchor.path}:${anchor.line}${anchor.endLine === undefined ? "" : `-${anchor.endLine}`} ${anchor.note}`
        )
      ]
    case "failed":
      return [`${head}: ${result.reason}`]
  }
}

/** The result in a few lines, for a person at a terminal; `--json` prints the result itself. */
export const describeUnitResult = (result: UnitResult, resultPath: string): string => {
  const head = `unit ${result.id} (${result.kind}): ${result.verdict}`
  const cost = `${result.rounds} round(s), ${result.cost.total} tokens${result.cost.estimated ? " (some estimated)" : ""}`
  return [
    ...verdictLines(result, head),
    `  ${cost} · base ${result.base.slice(0, 12)}`,
    `  ${resultPath}`
  ].join("\n")
}

// ---- Where a unit keeps itself ------------------------------------------------

export const unitDir = (workDir: string, id: string): string =>
  join(workDir, ".llm4ts", "units", id)

export const unitStatePath = (dir: string): string => join(dir, "state.json")

export const unitResultPath = (dir: string): string => join(dir, "result.json")

// ---- The state machine --------------------------------------------------------

/** A red test frozen by its content's hash (ADR 0066 decision 6): no commit holds it. */
export const FrozenFile = Schema.Struct({ path: Schema.String, hash: Schema.String })
export type FrozenFile = typeof FrozenFile.Type

const Red = Schema.TaggedStruct("Red", {})
const Judge = Schema.TaggedStruct("Judge", {})
const Commit = Schema.TaggedStruct("Commit", {})

/** Where an asked unit goes once answered; a coding pass carries its task's text. */
export const UnitResume = Schema.Union([
  Red,
  Schema.TaggedStruct("Code", { task: Schema.String }),
  Judge,
  Commit
])
export type UnitResume = typeof UnitResume.Type

/**
 * Where a unit stands. A writing unit's working phases run in order — red
 * tests (code only), a coding pass, the judge, the hand-back — and the judge
 * sends a change below its bar back for another coding pass while it has
 * rounds. `Asked` waits for an answer, outside any process. A reading unit
 * has one working phase, `Review` or `Explore`. `Accepted`, `Reviewed`,
 * `Explored` and `Failed` are final.
 */
export const UnitPhase = Schema.Union([
  Red,
  /** Pass `entry` of the coder; its one-task plan is `plans/<entry>.md`. */
  Schema.TaggedStruct("Code", { entry: Schema.Int, task: Schema.String }),
  Judge,
  Commit,
  /** The lenses and the judge read the brief's commits. */
  Schema.TaggedStruct("Review", {}),
  /** The agent answers the brief's question; its anchors are checked. */
  Schema.TaggedStruct("Explore", {}),
  Schema.TaggedStruct("Asked", { resume: UnitResume, question: UnitQuestion }),
  Schema.TaggedStruct("Accepted", { commit: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct("Reviewed", {
    verdict: Schema.Literals(["pass", "fail"]),
    reviewed: ReviewedRange
  }),
  Schema.TaggedStruct("Explored", { answer: UnitAnswer }),
  Schema.TaggedStruct("Failed", { reason: Schema.String })
])
export type UnitPhase = typeof UnitPhase.Type
/** A phase a process works through, writing or reading. */
export type WorkingPhase = Extract<
  UnitPhase,
  { readonly _tag: "Red" | "Code" | "Judge" | "Commit" | "Review" | "Explore" }
>
/** The phases of a writing unit's loop. */
export type WritingPhase = Extract<
  WorkingPhase,
  { readonly _tag: "Red" | "Code" | "Judge" | "Commit" }
>

export const isWorkingPhase = (phase: UnitPhase): phase is WorkingPhase =>
  phase._tag === "Red" ||
  phase._tag === "Code" ||
  phase._tag === "Judge" ||
  phase._tag === "Commit" ||
  phase._tag === "Review" ||
  phase._tag === "Explore"

/** A unit in a final phase has its verdict: the same brief returns it and runs nothing. */
export const isFinalPhase = (phase: UnitPhase): boolean =>
  phase._tag === "Accepted" ||
  phase._tag === "Reviewed" ||
  phase._tag === "Explored" ||
  phase._tag === "Failed"

export const UnitStateVersion = 1

/** What a unit remembers between its processes, at `.llm4ts/units/<id>/state.json`. */
export class UnitState extends Schema.Class<UnitState>("UnitState")({
  id: UnitId,
  kind: Schema.Literals(["code", "fix", "review", "explore"]),
  briefHash: Schema.String,
  base: Schema.String,
  phase: UnitPhase,
  frozen: Schema.Array(FrozenFile),
  /** Coding passes started so far. */
  entries: Schema.Int,
  /** Review and judge rounds used, over all processes. */
  rounds: Schema.Int,
  /** Judge rounds since the last answer. */
  judgeRounds: Schema.Int,
  questions: Schema.Array(UnitQuestion),
  answers: Schema.Array(Schema.String),
  findings: Schema.Array(UnitFinding),
  gates: Schema.Array(UnitGate),
  judge: Schema.Array(UnitDimension),
  changed: Schema.Array(Schema.String),
  cost: UnitCost,
  /** The run id of every process that worked on the unit, the latest last. */
  runs: Schema.NonEmptyArray(Schema.String)
}) {}

/** What a working phase ends with. */
export type UnitEvent =
  /** Red: the tests are written and frozen; `task` is the first coding pass. */
  | {
      readonly _tag: "RedFrozen"
      readonly frozen: ReadonlyArray<FrozenFile>
      readonly task: string
    }
  /** Red: no test could be written. */
  | { readonly _tag: "RedFailed"; readonly reason: string }
  /** Code: the gates and the lenses passed in `rounds` rounds. */
  | { readonly _tag: "CodeGreen"; readonly rounds: number }
  /** Judge: no blocking finding. */
  | { readonly _tag: "JudgePassed" }
  /** Judge: below the bar; `revise` is the next coding pass, `question` what to ask without one. */
  | { readonly _tag: "JudgeRed"; readonly revise: string; readonly question: UnitQuestion }
  /** Commit: handed back, with the commit when there is one. */
  | { readonly _tag: "HandedBack"; readonly commit: string | undefined }
  /** Any working phase: it cannot go on without a decision. */
  | {
      readonly _tag: "Stuck"
      readonly question: UnitQuestion
      readonly resume: UnitResume
      readonly rounds: number
    }
  /** Asked: the harness answered. */
  | { readonly _tag: "Answered"; readonly answer: string }
  /** Review: the lenses and the judge read the commits, in `rounds` rounds. */
  | {
      readonly _tag: "Reviewed"
      readonly verdict: "pass" | "fail"
      readonly reviewed: ReviewedRange
      readonly rounds: number
    }
  /** Explore: an answer whose anchors all exist, after `rounds` attempts. */
  | { readonly _tag: "Explored"; readonly answer: UnitAnswer; readonly rounds: number }
  /** Review or explore: the work could not be done, such as commits that do not resolve. */
  | { readonly _tag: "Unable"; readonly reason: string; readonly rounds: number }

/**
 * The first phase of a new unit: the red tests for `code`, a coding pass
 * for `fix`, the one reading phase for `review` and `explore`.
 */
export const startingPhase = (brief: UnitBrief, task: string): UnitPhase => {
  switch (brief.kind) {
    case "code":
      return { _tag: "Red" }
    case "fix":
      return { _tag: "Code", entry: 1, task }
    case "review":
      return { _tag: "Review" }
    case "explore":
      return { _tag: "Explore" }
  }
}

const codePass = (state: UnitState, task: string): UnitState =>
  new UnitState({
    ...state,
    entries: state.entries + 1,
    phase: { _tag: "Code", entry: state.entries + 1, task }
  })

/** The question is asked, unless the unit has asked all it may: then it has failed. */
const ask = (
  state: UnitState,
  question: UnitQuestion,
  resume: UnitResume,
  questions: number
): UnitState =>
  state.questions.length >= questions
    ? new UnitState({
        ...state,
        phase: {
          _tag: "Failed",
          reason: `asked ${state.questions.length} question(s), the most it may; still undecided: ${question.asked}`
        }
      })
    : new UnitState({
        ...state,
        questions: [...state.questions, question],
        phase: { _tag: "Asked", resume, question }
      })

const answered = (answer: string, asked: string): string =>
  ["", `The person who briefed this unit answered its question ("${asked}"):`, answer.trim()].join(
    "\n"
  )

/**
 * The state machine. Each working phase ends in an event; the phase that
 * follows depends on the event and on the rounds and questions left.
 */
export const advance = (
  state: UnitState,
  event: UnitEvent,
  limits: { readonly fixRounds: number; readonly questions: number }
): UnitState => {
  switch (event._tag) {
    case "RedFrozen":
      return codePass(new UnitState({ ...state, frozen: [...event.frozen] }), event.task)
    case "RedFailed":
      return new UnitState({ ...state, phase: { _tag: "Failed", reason: event.reason } })
    case "CodeGreen":
      return new UnitState({
        ...state,
        rounds: state.rounds + event.rounds,
        phase: { _tag: "Judge" }
      })
    case "JudgePassed":
      return new UnitState({ ...state, phase: { _tag: "Commit" } })
    case "JudgeRed":
      return state.judgeRounds < limits.fixRounds
        ? codePass(
            new UnitState({
              ...state,
              judgeRounds: state.judgeRounds + 1,
              rounds: state.rounds + 1
            }),
            event.revise
          )
        : ask(state, event.question, { _tag: "Code", task: event.revise }, limits.questions)
    case "HandedBack":
      return new UnitState({
        ...state,
        phase:
          event.commit === undefined
            ? { _tag: "Accepted" }
            : { _tag: "Accepted", commit: event.commit }
      })
    case "Stuck":
      return ask(
        new UnitState({ ...state, rounds: state.rounds + event.rounds }),
        event.question,
        event.resume,
        limits.questions
      )
    case "Answered": {
      if (state.phase._tag !== "Asked") {
        return state
      }
      const { resume, question } = state.phase
      const next = new UnitState({
        ...state,
        answers: [...state.answers, event.answer],
        judgeRounds: 0
      })
      return resume._tag === "Code"
        ? codePass(next, `${resume.task}\n${answered(event.answer, question.asked)}`)
        : new UnitState({ ...next, phase: resume })
    }
    case "Reviewed":
      return new UnitState({
        ...state,
        rounds: state.rounds + event.rounds,
        phase: { _tag: "Reviewed", verdict: event.verdict, reviewed: event.reviewed }
      })
    case "Explored":
      return new UnitState({
        ...state,
        rounds: state.rounds + event.rounds,
        phase: { _tag: "Explored", answer: event.answer }
      })
    case "Unable":
      return new UnitState({
        ...state,
        rounds: state.rounds + event.rounds,
        phase: { _tag: "Failed", reason: event.reason }
      })
  }
}

/** The result a settled state stands for; nothing while it still works. */
export const unitResult = (state: UnitState, brief: UnitBrief): UnitResult | undefined => {
  const common = {
    id: state.id,
    runId: state.runs.at(-1) ?? state.runs[0],
    base: state.base,
    ...(brief.swarm === undefined ? {} : { swarm: brief.swarm }),
    findings: state.findings,
    rounds: state.rounds,
    cost: state.cost
  }
  const phase = state.phase
  if (brief.kind === "review") {
    return phase._tag === "Reviewed"
      ? {
          kind: "review",
          verdict: phase.verdict,
          ...common,
          judge: state.judge,
          reviewed: phase.reviewed
        }
      : phase._tag === "Failed"
        ? { kind: "review", verdict: "failed", ...common, reason: phase.reason }
        : undefined
  }
  if (brief.kind === "explore") {
    return phase._tag === "Explored"
      ? { kind: "explore", verdict: "answered", ...common, answer: phase.answer }
      : phase._tag === "Failed"
        ? { kind: "explore", verdict: "failed", ...common, reason: phase.reason }
        : undefined
  }
  const writing = {
    ...common,
    gates: state.gates,
    judge: state.judge,
    frozen: state.frozen.map((file) => file.path),
    changed: state.changed
  }
  switch (phase._tag) {
    case "Accepted":
      return phase.commit === undefined
        ? { kind: brief.kind, verdict: "accepted", ...writing }
        : { kind: brief.kind, verdict: "accepted", ...writing, commit: phase.commit }
    case "Asked":
      return { kind: brief.kind, verdict: "question", ...writing, question: phase.question }
    case "Failed":
      return { kind: brief.kind, verdict: "failed", ...writing, reason: phase.reason }
    default:
      return undefined
  }
}
