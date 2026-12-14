// @internal: the story executor's types, prompts and pure helpers
/**
 * What the story executor (`Stories.ts`) and its steps share: the state and
 * report schemas, the prompts, the options, and the pure helpers over them.
 * `Stories.ts` re-exports the public names; nothing else imports this.
 */
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { cap } from "./Context.ts"
import type { LlmChunk, TokenUsage } from "@llm4ts/core/Models"
import type { LlmError } from "@llm4ts/core/Errors"
import { type BoardSyncShape } from "./BoardSync.ts"
import { type GateLogDir } from "./Gates.ts"
import type { ContextOptions, FlowContextShape } from "./FlowContext.ts"
import { StoryFailed, StoryFailureKind, storyFailureReason, type FlowError } from "./FlowError.ts"
import { Info, JudgedDimension, type FlowEventsShape } from "./FlowEvents.ts"
import { type ControlInboxShape } from "./Control.ts"
import { type GitToolShape } from "./GitTool.ts"
import { strayTasks } from "./Perimeter.ts"
import { type PlainFileStoreShape } from "./Persistence.ts"
import { Plan } from "./Plan.ts"
import { planFrom } from "./Planner.ts"
import { ReviewIssue, ReviewResult, type FixPromptOptions } from "./Review.ts"
import { type OracleRules } from "./OracleGuard.ts"
import { type ContractProfile } from "./AutonomyContract.ts"
import type { StallOptions } from "./Stall.ts"
import type { Reviewer } from "./Reviewer.ts"
import {
  ownerOf,
  pathsNamedIn,
  relationOf,
  type Story,
  type StoryPlan,
  type StoryRelation
} from "./StoryPlan.ts"

export const join = (root: string, path: string): string =>
  `${root.replace(/[\\/]+$/, "")}/${path.replace(/^[\\/]+/, "")}`

// ---- Story seats ----------------------------------------------------------

/** A flow context rooted in a story's worktree, plus that story's own usage totals. */
/** A story judge's review with the rubric's scores; a plain `ReviewResult` has none. */
/** A dimension below the bar the story was not held to, with the judge's reasoning (ADR 0045). */
export const ExcusedDimension = Schema.Struct({
  id: Schema.String,
  score: Schema.Number,
  max: Schema.Number,
  reasoning: Schema.String
})
export type ExcusedDimension = typeof ExcusedDimension.Type

export class StoryVerdict extends ReviewResult.extend<StoryVerdict>("StoryVerdict")({
  dimensions: Schema.Array(JudgedDimension),
  excused: Schema.optionalKey(Schema.Array(ExcusedDimension))
}) {}

/** What a judge answers: a scored verdict, or a plain review result. */
export const Verdict = Schema.Union([StoryVerdict, ReviewResult])

export interface StorySeats {
  readonly context: FlowContextShape
  /** Running usage of this story's seats — estimates where the backend reports none. */
  readonly totals?: Effect.Effect<TokenUsage | undefined>
}

// ---- Durable state ----------------------------------------------------------

export const StoryStateVersion = 1

export const StoryStatus = Schema.Literals(["started", "merged", "failed"])
export type StoryStatus = typeof StoryStatus.Type

/** What the executor remembers about a story between runs. */
export class StoryState extends Schema.Class<StoryState>("StoryState")({
  id: Schema.String,
  /** `storyHash` of the plan entry the branch was created from. */
  hash: Schema.String,
  branch: Schema.String,
  worktree: Schema.String,
  status: StoryStatus,
  /** The roster executor that last held the story's coder (ADR 0019); preferred on resume. */
  executor: Schema.optionalKey(Schema.String)
}) {}

/**
 * What a story's red phase left (ADR 0042): the test paths it froze, the
 * commit that holds them, and what it parked on the way. Written once; its
 * presence is what tells a resumed story the red phase is done.
 */
export const RedTestsVersion = 1

export class RedTests extends Schema.Class<RedTests>("RedTests")({
  frozen: Schema.Array(Schema.String),
  commit: Schema.String,
  /** Criteria the red phase could not prove red, each with why: parked for the operator. */
  parked: Schema.Array(Schema.String),
  /**
   * Frozen tests released for a rewrite (ADR 0064), each with the criterion
   * tags it carried: frozen again when the story's next tasks finish.
   */
  released: Schema.optionalKey(
    Schema.Array(Schema.Struct({ path: Schema.String, tags: Schema.Array(Schema.String) }))
  ),
  /**
   * Present when the tests were written task by task (ADR 0067): each task
   * whose tests are written, with the files it wrote. A task named here is
   * not asked for its tests again.
   */
  tasks: Schema.optionalKey(
    Schema.Array(Schema.Struct({ title: Schema.String, tests: Schema.Array(Schema.String) }))
  )
}) {}

/** What a red phase answers: the test paths to freeze and the criteria it parked. */
export interface RedPhase {
  readonly frozen: ReadonlyArray<string>
  readonly parked: ReadonlyArray<string>
}

/** Where a story's red phase is recorded, beside its task plan. */
export const redTestsPath = (stateDir: string, storyId: string): string =>
  join(stateDir, `stories/${storyId}.red.json`)

/** A change to a test the red phase froze: a gate failure, whatever the change. */
export const frozenTestsGate = (
  changed: ReadonlyArray<string>,
  frozen: ReadonlyArray<string>
): ReviewResult => {
  const touched = changed.filter((path) => frozen.includes(path))
  return ReviewResult.make({
    issues: touched.map((path) =>
      ReviewIssue.make({
        severity: "Critical",
        title: `frozen red test changed: ${path}`,
        description:
          "The red phase froze this test: make it pass by changing production code, and put the test back as it was.",
        file: path
      })
    ),
    summary: touched.length === 0 ? "" : "frozen red tests"
  })
}

export const EpicReportVersion = 1

/**
 * `waiting`: on hold behind a failed or skipped predecessor, runs once that
 * is done. `skipped`: left out of this run by a control command (ADR 0057).
 */
export const OutcomeStatus = Schema.Literals(["done", "failed", "waiting", "skipped"])
export type OutcomeStatus = typeof OutcomeStatus.Type

export class StoryOutcome extends Schema.Class<StoryOutcome>("StoryOutcome")({
  id: Schema.String,
  title: Schema.String,
  status: OutcomeStatus,
  branch: Schema.optionalKey(Schema.String),
  /** Failure reason, or what a waiting story waits for. */
  reason: Schema.optionalKey(Schema.String),
  /** What stopped a failed story, when the executor knows; `reason` is the text of it. */
  failure: Schema.optionalKey(StoryFailureKind),
  judge: Schema.optionalKey(Schema.String),
  /** The roster executor(s) that coded the story, in order ("codex → claude"). */
  executor: Schema.optionalKey(Schema.String),
  /** ESTIMATES, never measurements (ADR 0012). */
  estimatedTokens: Schema.optionalKey(Schema.Int),
  estimatedCostUsd: Schema.optionalKey(Schema.Number),
  /** Gate failures already red on the story's base, not charged to it (ADR 0027). */
  inherited: Schema.optionalKey(Schema.Array(Schema.String))
}) {}

export class EpicReport extends Schema.Class<EpicReport>("EpicReport")({
  epicId: Schema.String,
  epicBranch: Schema.String,
  /** Always true: the figures come from character-count estimates. */
  estimated: Schema.Boolean,
  stories: Schema.Array(StoryOutcome)
}) {
  count(status: OutcomeStatus): number {
    return this.stories.filter((story) => story.status === status).length
  }
}

const money = (value: number): string => `~$${value.toFixed(2)}`

export const renderEpicReport = (report: EpicReport): string => {
  const lines: Array<string> = [
    `# Epic report: ${report.epicId}`,
    "",
    "> Token and cost figures are ESTIMATES from character counts (ADR 0012):",
    "> the CLI seats report no usage. They are not measurements.",
    "",
    `- Epic branch: \`${report.epicBranch}\``,
    `- Stories: ${report.stories.length} (done ${report.count("done")}, failed ${report.count("failed")}, waiting ${report.count("waiting")}${
      report.count("skipped") === 0 ? "" : `, skipped ${report.count("skipped")}`
    })`,
    "",
    "| Story | Status | Branch | Est. tokens | Est. cost | Note |",
    "| --- | --- | --- | --- | --- | --- |"
  ]
  for (const story of report.stories) {
    const note = story.reason ?? story.judge ?? ""
    lines.push(
      `| ${story.id} | ${story.status} | ${story.branch === undefined ? "—" : `\`${story.branch}\``} | ${
        story.estimatedTokens === undefined ? "—" : `~${story.estimatedTokens}`
      } | ${story.estimatedCostUsd === undefined ? "—" : money(story.estimatedCostUsd)} | ${note.replace(/\|/g, "\\|").replace(/\s+/g, " ")} |`
    )
  }
  const tokens = report.stories.flatMap((story) =>
    story.estimatedTokens === undefined ? [] : [story.estimatedTokens]
  )
  const cost = report.stories.flatMap((story) =>
    story.estimatedCostUsd === undefined ? [] : [story.estimatedCostUsd]
  )
  lines.push("")
  if (tokens.length > 0) {
    lines.push(`- Estimated tokens: ~${tokens.reduce((sum, value) => sum + value, 0)}`)
  }
  if (cost.length > 0) {
    lines.push(`- Estimated cost: ${money(cost.reduce((sum, value) => sum + value, 0))}`)
  }
  const inherited = new Map<string, Array<string>>()
  for (const story of report.stories) {
    for (const line of story.inherited ?? []) {
      inherited.set(line, [...(inherited.get(line) ?? []), story.id])
    }
  }
  if (inherited.size > 0) {
    lines.push(
      "",
      "## Inherited gate failures",
      "",
      "Red on the base before the story ran; not charged to it. A cleanup story may own them.",
      ""
    )
    for (const [line, stories] of inherited) {
      lines.push(`- ${line} (stories: ${stories.join(", ")})`)
    }
  }
  const coded = report.stories.filter((story) => story.executor !== undefined)
  if (coded.length > 0) {
    // A story is counted for the executor that finished it; a handover chain
    // is shown in full next to the story.
    const byExecutor = new Map<string, { stories: Array<string>; tokens: number; cost: number }>()
    for (const story of coded) {
      const chain = story.executor ?? ""
      const last = chain.split(" → ").at(-1) ?? chain
      const entry = byExecutor.get(last) ?? { stories: [], tokens: 0, cost: 0 }
      entry.stories.push(chain === last ? story.id : `${story.id} (${chain})`)
      entry.tokens += story.estimatedTokens ?? 0
      entry.cost += story.estimatedCostUsd ?? 0
      byExecutor.set(last, entry)
    }
    lines.push("", "## By executor", "")
    for (const [executor, entry] of byExecutor) {
      lines.push(
        `- ${executor}: ${entry.stories.join(", ")} — ~${entry.tokens} tokens, ${money(entry.cost)} (estimated)`
      )
    }
  }
  lines.push("")
  return lines.join("\n")
}

// ---- Prompts ----------------------------------------------------------------

export const blockedOnSentinel = "BLOCKED_ON:"

const blockedPattern = /^BLOCKED_ON:\s*(.+)$/

/**
 * The text after the sentinel when the coder ENDED its reply with it. A
 * sentinel followed by more work is not a stop — a coder's own skills can
 * make it announce a missing reference and then carry on, and the work it
 * carried on with is what counts. Only the reply's last non-empty line is
 * read.
 */
export const blockedOnIn = (text: string): string | undefined => {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const last = lines.at(-1)
  if (last === undefined) {
    return undefined
  }
  const match = blockedPattern.exec(last.replace(/^[`*_\s]+|[`*_\s]+$/g, ""))
  const need = match?.[1]?.trim()
  return need === undefined || need.length === 0 ? undefined : need
}

const bullets = (items: ReadonlyArray<string>): string =>
  items.length === 0 ? "- (none)" : items.map((item) => `- ${item}`).join("\n")

/** Where a story runs, which is what lets its rules name the other stories and checkouts. */
export interface StoryWhereabouts {
  readonly plan: StoryPlan
  /** The story's own worktree — the coder's working directory. */
  readonly worktree: string
  /** The epic branch's checkout, which no coder may touch. */
  readonly epicCheckout: string
}

const relationNotes: Readonly<Record<Exclude<StoryRelation, "self">, string>> = {
  dependency: "merged into the epic before you started — it is in your working tree; read it",
  dependent:
    "built AFTER you, on top of your work — leave it alone (wiring your work in is that story's job)",
  parallel: "built at the same time by another coder — leave it alone"
}

const whereaboutsRules = (story: Story, where: StoryWhereabouts): ReadonlyArray<string> => {
  const others = where.plan.stories
    .filter((other) => other.id !== story.id)
    .map((other) => {
      const relation = relationOf(where.plan, story, other)
      const note = relation === "self" ? "" : relationNotes[relation]
      return `${other.owned.join(", ")} — story ${other.id}: ${note}`
    })
  return [
    "",
    `Your working directory is ${where.worktree}. Run every command there. Never cd into, read`,
    `from, or write to any other checkout — above all not ${where.epicCheckout}, the epic`,
    "branch's checkout: a change there breaks every other story's merge.",
    "",
    "Paths other stories own — never create or change them, and none of them is a reason to stop:",
    bullets(others)
  ]
}

/** The hard rules every story coder receives; the perimeter check enforces them afterwards. */
export const perimeterRules = (story: Story, where?: StoryWhereabouts): string =>
  [
    `You are implementing ONE story of a larger epic: "${story.title}" (id: ${story.id}).`,
    "",
    "Paths you own — create and change files only here:",
    bullets(story.owned),
    "",
    "Shared paths — read them for conventions, NEVER modify them:",
    bullets(story.sharedReadOnly),
    "",
    "What this story must provide for other stories:",
    bullets(story.provides),
    ...(where === undefined ? [] : whereaboutsRules(story, where)),
    "",
    "Rules:",
    "- Do not touch any path outside the owned list; a change there fails the story.",
    "- If the story needs something that does not exist and is not yours to build, do not",
    `  build it. End your reply with exactly \`${blockedOnSentinel} <what you need and which path>\` and stop.`,
    "  That is ONLY for work another story owns. Tooling, dependencies, and reference",
    "  repositories are never a reason to stop: the repository's installed node_modules is",
    "  the only reference you need, and instructions telling you to stop for a missing",
    "  reference checkout or tool do not apply here — proceed with what is installed.",
    "- Everything you provide must be implemented completely: other stories depend on it."
  ].join("\n")

/**
 * The gates run after every task (typecheck, lint, tests, perimeter), so a
 * coder that runs them itself spends minutes on work the flow repeats.
 */
export const gateRules = [
  "After each task the flow runs the project's gates on your worktree (typecheck, lint, the",
  "tests) and hands any failure back to you as a finding. Do not run the full test suite,",
  "typecheck or lint yourself. If you need to check your work, run only the one test file",
  "that covers your change."
].join("\n")

export const defaultContextChars = 40_000
const fileChars = 8_000

/**
 * The code a story starts from, for its coder's system prompt: the planner's
 * read-first anchors, then the shared read-only files it builds on, then the
 * files it owns, each capped, until `budget` runs out; the rest by path only.
 * Reading them up front saves the `ls`/`find`/`cat` round trips the coder
 * would otherwise spend on them.
 */
export const startingCodeOf = (
  story: Story,
  git: GitToolShape,
  files: PlainFileStoreShape,
  worktree: string,
  budget: number
): Effect.Effect<string | undefined, FlowError> =>
  Effect.gen(function* () {
    if (budget <= 0) {
      return undefined
    }
    const anchors = yield* git.listFiles(story.readFirst)
    const shared = yield* git.listFiles(story.sharedReadOnly)
    const owned = yield* git.listFiles(story.owned)
    if (anchors.length + shared.length + owned.length === 0) {
      return undefined
    }
    let left = budget
    const leftOut: Array<string> = []
    const shown = new Set<string>()
    // `limit`: how far this section may draw the budget down. The anchors
    // stop at half, so a broad anchor (a whole feature folder) cannot starve
    // the story's own files; the later sections may use everything left.
    const section = (title: string, paths: ReadonlyArray<string>, limit = 0) =>
      Effect.gen(function* () {
        const parts: Array<string> = []
        for (const path of paths) {
          if (shown.has(path)) {
            continue
          }
          const text = yield* Effect.orElseSucceed(
            files.read(join(worktree, path)),
            () => undefined
          )
          if (text === undefined || left <= limit) {
            leftOut.push(path)
            continue
          }
          shown.add(path)
          const piece = cap(text, Math.min(fileChars, left - limit)).text
          left -= piece.length
          parts.push(`### ${path}\n\`\`\`\n${piece}\n\`\`\``)
        }
        return parts.length === 0 ? [] : [title, ...parts]
      })
    return [
      "## The code you start from",
      "Read this before exploring: it is the current content of the files below.",
      ...(yield* section(
        "Read first — what the planner says to imitate or build on:",
        anchors,
        Math.floor(budget / 2)
      )),
      ...(yield* section("Shared, read-only — use these as they are:", shared)),
      ...(yield* section("Yours — the story's owned files so far:", owned)),
      ...(leftOut.length === 0 ? [] : [`Not shown (over the budget): ${leftOut.join(", ")}`])
    ].join("\n\n")
  })

const numbered = (items: ReadonlyArray<string>): ReadonlyArray<string> =>
  items.map((item, index) => `${index + 1}. ${item}`)

export const storyPrompt = (story: Story): string =>
  [
    `Story: ${story.title}`,
    "",
    story.description.trim(),
    ...(story.acceptance.length === 0
      ? []
      : ["", "Done when (each must hold, observably):", ...numbered(story.acceptance)])
  ].join("\n")

export const storyTaskPlanInstructions = (story: Story): string =>
  [
    "You are planning the implementation of ONE story inside a larger epic. Break the story",
    "into an ordered list of small, independently verifiable tasks, each described by its",
    "observable outcome. Every task must stay inside the story's owned paths:",
    bullets(story.owned),
    ...(story.acceptance.length === 0
      ? []
      : [
          "The story is done when every one of these holds:",
          ...numbered(story.acceptance),
          "End every task's description with `Satisfies: <n>` naming the criteria it serves, and",
          "make sure every criterion is served by at least one task."
        ]),
    "End every task's description with a `Depends on: <n, …>` line naming the earlier tasks it",
    "needs done first (`Depends on: none` when it needs none; without the line it waits for the",
    "task before it), and an `Owns: <paths>` line naming the files it changes. Tasks that need",
    "nothing from each other and own different files may run at the same time.",
    "Never plan a task that creates or changes anything outside them — registering or wiring",
    "the story in elsewhere (the app's composition point, a shared kit file) is another story's job.",
    `Use exactly this epicId: "${story.id}".`,
    'Respond only with JSON: {"epicId":"' + story.id + '","tasks":',
    '[{"title":"...","description":"...","completed":false}]}'
  ].join("\n")

/**
 * The rescuer's one turn (ADR 0054): the story, what is still open, and that
 * the coder's rounds are spent, so the fix is the rescuer's to make now.
 */
export const rescuePrompt = (
  story: Story,
  why: string,
  standing: ReviewResult,
  /** The red tests frozen by test-first: named, so "a frozen red test" is not a guess. */
  frozen: ReadonlyArray<string> = []
): string =>
  [
    `You are taking over story ${story.id} ("${story.title}") from its coder: ${why}.`,
    "Fix what is still open below yourself, in this working tree, inside the story's owned",
    "paths. Change production code; never change, skip or delete a frozen red test. Run the",
    "checks you need, then stop: the gates and the judge decide whether the story merges.",
    "",
    story.description.trim(),
    ...(story.acceptance.length === 0
      ? []
      : ["", "Done when:", ...story.acceptance.map((line) => `- ${line}`)]),
    ...(frozen.length === 0
      ? []
      : [
          "",
          "Frozen red tests (do not edit these files; one you change is put back before the gates run):",
          ...frozen.map((path) => `- ${path}`)
        ]),
    "",
    "Still open:",
    issueLines(standing)
  ].join("\n")

/**
 * What the task planner is told after a red phase (ADR 0053): the tests are
 * written and frozen, so the tasks write the production code that makes
 * them pass and never plan the tests again.
 */
export const redTestsNote = (frozen: ReadonlyArray<string>): ReadonlyArray<string> =>
  frozen.length === 0
    ? []
    : [
        "",
        "The story's tests are already written, committed and frozen (test-first):",
        bullets(frozen),
        "Plan the tasks that make them pass by writing production code. Do not plan a task that",
        "writes, changes, skips or deletes these tests; a task may add further tests of its own."
      ]

/**
 * What opens the judge's subject on a re-check (ADR 0061): its earlier
 * findings, and the rule that only they and what the fix broke may be marked
 * down. Nothing on a first verdict.
 */
export const judgeRecheckLead = (prior: ReadonlyArray<ReviewIssue>): ReadonlyArray<string> =>
  prior.length === 0
    ? []
    : [
        "Re-check (not part of the diff): you judged this story before and found:",
        ...prior.map(
          (finding) =>
            `- [${finding.severity}] ${finding.title}${
              finding.description.length > 0 ? `: ${finding.description}` : ""
            }`
        ),
        "The diff below includes the fix for them. Score every dimension again, and mark one",
        "down only for an earlier finding that is still present or a problem the fix itself",
        "introduced. Anything else in the diff you already accepted: do not raise it now.",
        ""
      ]

/**
 * What the judge is told about the red tests (ADR 0053): they were written
 * before the implementation and are frozen, so nothing the story's fix
 * turns do can change them. Nothing when the story has none.
 */
export const frozenTestsLead = (frozen: ReadonlyArray<string>): ReadonlyArray<string> =>
  frozen.length === 0
    ? []
    : [
        "Frozen tests (test-first): these files were written before the implementation and",
        "cannot be changed by the story any more:",
        ...frozen.map((path) => `- ${path}`),
        "Judge the implementation against them. Do not mark any dimension down for how these",
        "files themselves are written; a weakness in them is not something a fix can close.",
        ""
      ]

// ---- Tests written task by task (ADR 0067) ------------------------------------

/**
 * What a task's `Tests:` line says: `none` when the task has nothing to
 * test, `some` when it names what its tests check, undefined when the task
 * has no such line (a revision, a supervisor's task, a plan older than this).
 */
export const taskTestsOf = (description: string): "none" | "some" | undefined => {
  const match = /^\s*Tests:\s*(\S[^\n]*)$/imu.exec(description)
  if (match === null) {
    return undefined
  }
  return /^(none|n\/a|nothing)\b/iu.test((match[1] ?? "").trim()) ? "none" : "some"
}

/** What the task planner is told when each task writes its own tests first. */
export const taskTestsNote = (story: Story): ReadonlyArray<string> => [
  "",
  "This story is implemented test-first, one task at a time: before a task's code is written,",
  "its coder writes the tests for that task alone, sees them fail, then makes them pass.",
  "So plan each task as one behaviour that a test can check on its own, in the order the",
  "tests can be made green. End every task's description with a `Tests:` line saying, in a",
  "few words, what its tests will check. A task with nothing a test can check (wiring,",
  "configuration, a build file, a migration, documentation) says `Tests: none` and why; keep",
  "those few. Never plan a task that only writes tests.",
  ...(story.acceptance.length === 0
    ? []
    : ["Every acceptance criterion must be checked by the tests of the task that `Satisfies` it."])
]

/** The turn that writes one task's tests, before its code. */
export const taskRedPrompt = (
  story: Story,
  task: { readonly title: string; readonly description: string },
  tags: ReadonlyArray<{ readonly tag: string; readonly outcome: string }>,
  frozen: ReadonlyArray<string>
): string =>
  [
    `Test-first, task "${task.title}". In THIS turn write ONLY the tests for this task — no`,
    "production code yet; your next turn writes it.",
    "",
    task.description.trim(),
    "",
    "Write the smallest set of tests that fails now and passes once this task is done. Assert",
    "the observable behaviour by calling the code directly: no reflection, no stub you do not",
    "use, no check of the test framework, the file system or the source text. Importing a",
    "module this task will create is fine. Put them in the story's owned test paths, beside",
    "the code they cover, in the repository's test style.",
    ...(tags.length === 0
      ? []
      : [
          "",
          "This task serves these acceptance criteria. Put the tag in the NAME of each test that",
          `checks one, for example it("${tags[0]?.tag ?? ""} …", …):`,
          ...tags.map((entry) => `${entry.tag} ${entry.outcome}`)
        ]),
    ...(frozen.length === 0
      ? []
      : [
          "",
          "Tests written for earlier tasks are frozen. Do not change, skip or delete them; add",
          "your tests to a new file, or to a file not in this list:",
          bullets(frozen)
        ]),
    "",
    "Do not commit. Run nothing but the tests you wrote. Then stop: once this turn ends your",
    "tests are frozen and you make them pass by writing production code."
  ].join("\n")

/** What opens the turn that writes a task's code, once its tests are written. */
export const taskGreenLead = (
  written: ReadonlyArray<string>,
  frozen: ReadonlyArray<string>
): string => {
  const earlier = frozen.filter((path) => !written.includes(path))
  return [
    ...(written.length === 0
      ? ["You wrote no test for this task. Write the production code, with its tests."]
      : [
          "Your tests for this task are written, committed and frozen:",
          bullets(written),
          "Now write the production code that makes them pass. Do not change these tests: if one",
          "is wrong, say so in your reply and make the others pass."
        ]),
    ...(earlier.length === 0
      ? []
      : ["These tests of earlier tasks are frozen too and must stay green:", bullets(earlier)]),
    "When you finish, the whole test suite must pass."
  ].join("\n")
}

/** What a review's fix turn is told about the tests its findings released. */
export const releasedTestsNote = (released: ReadonlyArray<string>): string =>
  released.length === 0
    ? ""
    : [
        "",
        "",
        "The findings above name these tests, which were frozen. They are released for this turn:",
        bullets(released),
        "Fix what the findings say is wrong in them. Keep every `[story#n]` tag a test name",
        "carries: a rewrite may change how an outcome is checked, never stop checking it. Every",
        "other frozen test stays as it is."
      ].join("\n")

/** What a task run beside the held coder is told: it writes its tests and code in one turn. */
export const taskTestsAsideLead =
  "Test-first: write this task's tests before its code, see them fail, then make them pass. Do not change a test another task wrote."

/** What a task with nothing to test is told. */
export const taskNoTestsLead =
  "This task declared it has nothing a test can check, so the test gate is not run for it; the other gates are. Do not change any test."

/** The coder plans its own tasks from the story — the orchestrator split the epic, not the story. */
export const defaultPlanTasks = (
  seats: StorySeats,
  story: Story,
  prompt: string
): Effect.Effect<Plan, FlowError> =>
  planFrom(seats.context.coder, prompt, storyTaskPlanInstructions(story))

/**
 * Asks the planner again, once, when its tasks name paths outside the story;
 * tasks that still name ANOTHER story's paths are then dropped (that work is
 * planned elsewhere) and any remaining stray is left to the perimeter gate.
 */
export const planWithinPerimeter = (
  plan: StoryPlan,
  story: Story,
  planTasks: (prompt: string) => Effect.Effect<Plan, FlowError>,
  prompt: string,
  events: FlowContextShape["events"]
): Effect.Effect<Plan, FlowError> =>
  Effect.gen(function* () {
    const first = yield* planTasks(prompt)
    const strays = strayTasks(plan, story, first.tasks)
    if (strays.length === 0) {
      return first
    }
    const describe = strays.map((stray) => `- "${stray.task.title}": ${stray.paths.join(", ")}`)
    yield* events.publish(
      Info.make({
        message: `story ${story.id}: ${strays.length} planned task(s) name paths outside the story; re-planning:\n${describe.join("\n")}`
      })
    )
    const second = yield* planTasks(
      [
        prompt,
        "",
        "Your previous task list named paths outside this story's owned paths:",
        ...describe,
        "Plan again: only work inside the owned paths. Work on any other path is not this story's."
      ].join("\n")
    )
    const remaining = strayTasks(plan, story, second.tasks)
    const foreign = new Set(remaining.filter((stray) => stray.foreign).map((stray) => stray.task))
    const kept = second.tasks.filter((task) => !foreign.has(task))
    if (remaining.length > 0) {
      yield* events.publish(
        Info.make({
          message:
            `story ${story.id}: the re-plan still names paths outside the story` +
            (foreign.size > 0
              ? `; dropped ${foreign.size} task(s) that belong to other stories`
              : "")
        })
      )
    }
    return kept.length === 0 ? second : Plan.make({ ...second, tasks: kept })
  })

/**
 * Why a BLOCKED_ON claim is wrong, when the plan alone can tell: the named
 * path is the story's own, a dependency's (already merged into the worktree),
 * or a dependent's (built later on top of this story). Undefined when the
 * plan cannot settle it — a path no story owns, or a parallel story's.
 */
export const blockedRebuttal = (
  plan: StoryPlan,
  story: Story,
  need: string
): string | undefined => {
  for (const path of pathsNamedIn(plan, need)) {
    const owner = ownerOf(plan, path)
    if (owner === undefined) {
      continue
    }
    switch (relationOf(plan, story, owner)) {
      case "self":
        return `${path} is under your own owned paths: building it is your job, not another story's.`
      case "dependent":
        return (
          `${path} belongs to story '${owner.id}', which runs AFTER you and builds on your work. ` +
          "Leave it alone: it is neither missing nor a blocker for this story."
        )
      case "dependency":
        return (
          `${path} belongs to story '${owner.id}', merged into the epic branch before you started, ` +
          `so it is already in your working tree: read it there. That story provides: ${owner.provides.join("; ")}.`
        )
      case "parallel":
        continue
    }
  }
  return undefined
}

/** A second opinion on a BLOCKED_ON claim the plan cannot settle. */
export class BlockedVerdict extends Schema.Class<BlockedVerdict>("BlockedVerdict")({
  /** True: the work is genuinely missing and owned by no dependency. */
  real: Schema.Boolean,
  /** Why — shown to the coder when the claim is rejected. */
  reason: Schema.String
}) {}

// ---- BLOCKED_ON detection ---------------------------------------------------

const watchStream = (
  stream: Stream.Stream<LlmChunk, LlmError>,
  blocked: Ref.Ref<string | undefined>
): Stream.Stream<LlmChunk, LlmError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const text = yield* Ref.make("")
      const tapped = stream.pipe(
        Stream.tap((chunk) => Ref.update(text, (current) => current + chunk.delta))
      )
      const check = Stream.fromEffect(
        Effect.gen(function* () {
          const need = blockedOnIn(yield* Ref.get(text))
          if (need !== undefined) {
            yield* Ref.set(blocked, need)
          }
        })
      ).pipe(Stream.drain)
      return Stream.concat(tapped, check)
    })
  )

/**
 * A coder whose turns are watched for the `BLOCKED_ON:` sentinel. The story
 * loop reads the ref after the coder stops, so a blocked turn ends the story
 * as a typed `MissingDependency` instead of an empty-diff abort.
 */
export const watchForBlockedOn = (
  service: LlmServiceShape,
  blocked: Ref.Ref<string | undefined>
): LlmServiceShape => ({
  ...service,
  executeStream: (prompt) => watchStream(service.executeStream(prompt), blocked),
  executeStreamWithHistory: (messages) =>
    watchStream(service.executeStreamWithHistory(messages), blocked)
})

// ---- Options ----------------------------------------------------------------

export interface StoriesOptions {
  readonly plan: StoryPlan
  readonly files: PlainFileStoreShape
  /** The executor's own durable state: story states, task plans, the report. */
  readonly stateDir: string
  /** Where story worktrees are created (`<worktreeRoot>/<story-id>`). */
  readonly worktreeRoot: string
  /** Default `epic/<epicId>`. */
  readonly epicBranch?: string
  /** Seats rooted in a worktree; the executor never resolves seats itself. */
  readonly contextFor: (
    workDir: string,
    options?: ContextOptions
  ) => Effect.Effect<StorySeats, FlowError, Scope.Scope>
  readonly board: BoardSyncShape
  /**
   * Prepares a worktree before its coder runs — a fresh checkout has no
   * installed dependencies, so the gates cannot run there without this.
   * Runs on every start and resume; a failure fails the story.
   */
  readonly setup?: (workDir: string, events?: FlowEventsShape) => Effect.Effect<void, FlowError>
  /**
   * When setup fails, give the story's coder ONE turn to make the worktree
   * ready (install, warm a cache, generate a client), then run setup again as
   * the check. A second failure fails the story with both outputs. Outages
   * are left to the outage retry. Default false.
   */
  readonly setupAgent?: boolean
  /** The target's gates, run in a worktree per task and on the epic checkout after each merge. */
  /**
   * The target's gates in a directory. `events` is the story's lane, so a
   * gate's timing names its story; a gate may ignore it.
   */
  readonly gates: (
    workDir: string,
    events?: FlowEventsShape,
    /** Where to write one log per gate command for this run; absent writes none. */
    log?: GateLogDir
  ) => Effect.Effect<ReviewResult, FlowError>
  /**
   * The gate commands as configured and the application directory (ADR 0027):
   * with them, the gates' result on each epic head is recorded as a baseline
   * and a story is charged only with the failing lines it added. Without
   * them every red line blocks, as before.
   */
  readonly gateCommands?: ReadonlyArray<ReadonlyArray<string>>
  readonly appDir?: string
  /** The test gate alone, for one rerun that tells a flaky line from a new one; omit to never rerun. */
  readonly testGate?: (
    workDir: string,
    events?: FlowEventsShape
  ) => Effect.Effect<ReviewResult, FlowError>
  /** How gate output reaches the coder in the fix prompt. */
  readonly fix?: FixPromptOptions
  /** Test-file and marker patterns for the oracle guard; default rules when absent (ADR 0027). */
  readonly oracleRules?: OracleRules
  /** Independent votes of the adversarial lens per review round (ADR 0027 decision 7). Default 1. */
  readonly votes?: number
  /** Who applies review findings: the implementer's chat (default) or a separate fixer (ADR 0027 decision 8). */
  readonly fixer?: "coder" | "separate"
  /** End a coder turn that repeats one tool call or goes silent (ADR 0027 decision 11). */
  readonly stall?: StallOptions
  /**
   * A coder turn that has run this long is shown to the supervisor, which may
   * restart it with advice (ADR 0065). Absent, or without a supervisor that
   * reads slow turns: no turn is watched.
   */
  readonly slowTurn?: Duration.Duration
  /**
   * The autonomy contract profile for the coder's system prompt (ADR 0027
   * decision 5). Default: the roster executor's `contract`, else `full`.
   */
  readonly contract?: ContractProfile
  /**
   * The arguments of every tool call the story's coder made since `since`
   * (epoch ms), from the run's transcript; `undefined` when the run keeps
   * none for it. With it, a task's `verified:` claims are checked
   * (ADR 0027 decision 6).
   */
  readonly toolCalls?: (
    story: Story,
    since: number
  ) => Effect.Effect<ReadonlyArray<string> | undefined, FlowError>
  /** Story-level judge over the branch's diff against the epic branch; omit to skip. */
  readonly judge?: (
    story: Story,
    diff: string,
    seats: StorySeats,
    /**
     * `diff`: the branch's changes against the epic. `code`: the branch has
     * none, so this is the current code of the story's owned paths, to judge
     * whether the story is already in place.
     */
    subject?: "diff" | "code"
  ) => Effect.Effect<ReviewResult, FlowError>
  /**
   * Judge attempts, each but the last followed by a revision task on the
   * story's plan (coder, review, gates, commit). Default 2: one revision.
   */
  readonly judgeRounds?: number
  /**
   * Where the review lenses run (ADR 0044): each task (default), or once per
   * story, beside the judge, with incremental re-checks and one fix turn per
   * round.
   */
  readonly reviewAt?: "task" | "story"
  /** Story mode: rounds of the merged story review. Default 3. Task mode ignores it. */
  readonly reviewRounds?: number
  /**
   * When the epic gates are red after a story merges (the merge is undone),
   * the story goes back to its worktree this many times: it catches up with
   * the epic, gets a revision task with the failures, and merges again.
   * Default 1; 0 fails the story at once, as before.
   */
  readonly mergeRevisions?: number
  /**
   * How much of the code a story starts from goes into its coder's system
   * prompt, in characters: the shared read-only files it uses, then its own.
   * Each file read up front is a model round trip the coder does not spend
   * exploring. Default 40 000; 0 leaves it out.
   */
  readonly contextChars?: number
  /** Extra system context per story (house rules, shared read-only excerpts). */
  readonly system?: (story: Story) => Effect.Effect<string, FlowError>
  /**
   * Test-first (ADR 0042): runs once per story, in its worktree, before its
   * tasks are planned — writes the red tests and proves them red. The
   * executor commits what it wrote and freezes the paths it names: a later
   * change to any of them is a gate failure. Omit for no red phase.
   */
  readonly redPhase?: (
    story: Story,
    seats: StorySeats,
    workDir: string,
    system: string,
    events: FlowEventsShape
  ) => Effect.Effect<RedPhase, FlowError>
  /**
   * Test-first, task by task (ADR 0067): for a story this answers true for,
   * each planned task's coder writes that task's tests in one turn and its
   * code in the next. The tests are frozen when the first turn ends and read
   * by the story's code review, not before. It replaces `redPhase` for that
   * story; one that already holds story-level red tests finishes that way.
   */
  readonly taskTests?: (story: Story) => boolean
  /**
   * The gates less the test command, for a task whose plan says it has
   * nothing to test (ADR 0067). Absent, such a task runs every gate.
   */
  readonly gatesWithoutTests?: StoriesOptions["gates"]
  /** How a story's task plan is produced. Default: the story's own coder plans it. */
  readonly planTasks?: (
    seats: StorySeats,
    story: Story,
    prompt: string
  ) => Effect.Effect<Plan, FlowError>
  /** Stories implemented at once. Default 3. */
  readonly concurrency?: number
  /**
   * Coders one story may hold at once, its own included (ADR 0034): a
   * ready task whose plan says it may runs beside the held coder, in its
   * own worktree, on a coder that is free now, when its `Owns:` paths are
   * declared and overlap no running task's. Default 1: every task in order on
   * the story's coder.
   */
  readonly taskConcurrency?: number
  /** Stop the epic at the first failed story instead of skipping its dependents. */
  readonly failFast?: boolean
  readonly reviewers?: ReadonlyArray<Reviewer>
  readonly maxRounds?: number
  /**
   * Defer what does not block (ADR 0031): a task's review settles once its
   * findings are all non-blocking, the judge clears a story whose findings
   * are all non-blocking, and what is left is written to
   * `stories/<id>.deferred.md` (`deferredPath`) when the story finishes,
   * for a follow-up round. Default false: every finding is fixed or fails.
   */
  readonly deferNonBlocking?: boolean
  /**
   * Names the bar the judge holds stories to when it is not the default
   * (`defer-tests`, ADR 0045). It enters the judge's cache fingerprint, so a
   * verdict judged under one bar is never reused under another.
   */
  readonly judgeBar?: string
  /**
   * The rescue (ADR 0054): when a story's last round would fail it, the
   * context's `rescuer` (the judge's agent, with write access) takes the
   * coder's seat for one turn on what is still open; the gates and one more
   * judge verdict then decide. Off, or without a rescuer, the story fails as
   * before.
   */
  readonly rescue?: boolean
  /**
   * Second opinion on a BLOCKED_ON claim the plan cannot settle (a path no
   * story owns, or a parallel story's). `real: false` sends the coder back
   * once with the reason. Omit to accept every such claim.
   */
  readonly verifyBlocked?: (
    story: Story,
    need: string,
    workDir: string,
    seats: StorySeats
  ) => Effect.Effect<BlockedVerdict, FlowError>
  /**
   * Waits until a serving engine that went down (`isOutageMessage`) is back;
   * the story it interrupted is then retried once. Omit, or fail it, and the
   * executor stops launching stories instead of failing each in turn.
   */
  readonly awaitRecovery?: (reason: string) => Effect.Effect<void, FlowError>
  /**
   * The control inbox (ADR 0057): retry and skip commands for this run's
   * stories, polled while it runs. Absent, the run is not steered.
   */
  readonly control?: ControlInboxShape
  /** How often the inbox is read; default two seconds. */
  readonly controlPollMs?: number
  /** The epic's name in the inbox: its state folder. Default: the plan's epic id. */
  readonly controlEpic?: string
}

/**
 * A failure that says nothing about the story: the serving engine went down,
 * or the epic checkout was dirtied. Launching more stories would only fail
 * them the same way.
 */
export type Interruption = "outage" | "halt"

export interface Completion {
  readonly story: Story
  readonly outcome: StoryOutcome
  readonly interruption?: Interruption
}

/**
 * Where a finished story's deferred findings are kept (ADR 0031): one
 * Markdown list per story under the executor's state directory, absent when
 * nothing was deferred.
 */
// ---- The options, by concern (ADR 0062) ---------------------------------------

/** Where stories work and what every turn is told. */
export type StoryWorkspaceOptions = Pick<
  StoriesOptions,
  | "worktreeRoot"
  | "epicBranch"
  | "contextFor"
  | "setup"
  | "setupAgent"
  | "appDir"
  | "system"
  | "contract"
>

/** What a change must pass, in a worktree and on the epic after a merge. */
export type StoryCheckOptions = Pick<
  StoriesOptions,
  "gateCommands" | "testGate" | "gatesWithoutTests" | "oracleRules" | "mergeRevisions"
> & {
  /** Left out when the gates are provided as the `StoryGateRunner` service. */
  readonly gates?: StoriesOptions["gates"]
}

/** The review lenses: where they run, how long, and how their findings are fixed. */
export type StoryReviewOptions = Pick<
  StoriesOptions,
  | "reviewAt"
  | "reviewRounds"
  | "reviewers"
  | "maxRounds"
  | "deferNonBlocking"
  | "fix"
  | "votes"
  | "fixer"
>

/** The story judge and the rescue behind it. */
export type StoryJudgmentOptions = Pick<
  StoriesOptions,
  "judge" | "judgeRounds" | "judgeBar" | "rescue"
>

/** How a story's tasks are planned and run. */
export type StoryTaskOptions = Pick<
  StoriesOptions,
  | "redPhase"
  | "taskTests"
  | "planTasks"
  | "taskConcurrency"
  | "contextChars"
  | "stall"
  | "slowTurn"
  | "toolCalls"
  | "verifyBlocked"
>

/** Which stories run when, and what can steer the run. */
export type StorySchedulingOptions = Pick<
  StoriesOptions,
  "concurrency" | "failFast" | "awaitRecovery" | "control" | "controlPollMs" | "controlEpic"
>

/** `StoriesOptions` with its fields grouped by what they are for. */
export interface GroupedStoriesOptions extends Pick<
  StoriesOptions,
  "plan" | "files" | "stateDir" | "board"
> {
  readonly workspace: StoryWorkspaceOptions
  readonly checks?: StoryCheckOptions
  readonly review?: StoryReviewOptions
  readonly judgment?: StoryJudgmentOptions
  readonly tasks?: StoryTaskOptions
  readonly scheduling?: StorySchedulingOptions
}

/**
 * The executor's options from their grouped form. The flat `StoriesOptions`
 * stays what `implementStoriesFlow` takes, so a caller written against it
 * changes nothing; a new one reads better grouped.
 */
export const storiesOptions = (
  grouped: GroupedStoriesOptions
): Omit<StoriesOptions, "gates"> & { readonly gates?: StoriesOptions["gates"] } => {
  const { workspace, checks, review, judgment, tasks, scheduling, ...core } = grouped
  return { ...core, ...workspace, ...checks, ...review, ...judgment, ...tasks, ...scheduling }
}

/**
 * The executor's tuning: what a run rarely changes and no step of a flow
 * needs to name. A `Context.Reference`, so a flow provides it once around
 * the executor instead of threading each value through its options; an
 * option of the same name, when given, wins.
 */
export type StoryTuningShape = Pick<
  StoriesOptions,
  "contextChars" | "fix" | "stall" | "slowTurn" | "votes" | "fixer"
>

export const StoryTuning = Context.Reference<StoryTuningShape>("@llm4ts/flow/Stories/StoryTuning", {
  defaultValue: () => ({})
})

/** The options with every tuning value they leave unset taken from `tuning`. */
export const withTuning = (options: StoriesOptions, tuning: StoryTuningShape): StoriesOptions => ({
  ...tuning,
  ...options
})

export const deferredPath = (stateDir: string, storyId: string): string =>
  join(stateDir, `stories/${storyId}.deferred.md`)

/** Where a story review keeps its reviewers' memory between rounds and runs (ADR 0044). */
export const reviewStatePath = (stateDir: string, storyId: string): string =>
  join(stateDir, `stories/${storyId}.review-state.json`)

/** Where a story's last judge verdict is kept, beside a fingerprint of what it judged. */
export const judgeVerdictPath = (stateDir: string, storyId: string): string =>
  join(stateDir, `stories/${storyId}.judge.json`)

/** A story's last judge verdict, when it was a scored one (ADR 0045: what the debt reads). */
export const lastStoryVerdict = (
  files: PlainFileStoreShape,
  stateDir: string,
  storyId: string
): Effect.Effect<StoryVerdict | undefined> =>
  files.read(judgeVerdictPath(stateDir, storyId)).pipe(
    Effect.flatMap((text) =>
      text === undefined
        ? Effect.succeed(undefined)
        : Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Struct({ result: StoryVerdict }))
          )(text).pipe(Effect.map((entry) => entry.result))
    ),
    Effect.catch(() => Effect.succeed(undefined))
  )

/** A deferred finding as one Markdown bullet, prefixed with where it was found. */
export const deferredLine = (source: string, issue: ReviewIssue): string => {
  const where =
    issue.file === undefined
      ? ""
      : ` (${issue.file}${issue.line === undefined ? "" : `:${issue.line}`})`
  const detail = issue.description.trim().length === 0 ? "" : `: ${issue.description.trim()}`
  return `- [${issue.severity}] ${source} — ${issue.title}${where}${detail}`
}

export const issueLines = (result: ReviewResult): string =>
  result.issues.map((issue) => `- ${issue.title}: ${issue.description}`).join("\n")

/** The one-shot turn that makes a worktree ready after its setup command failed. */
export const setupRecoveryPrompt = (command: string): string =>
  [
    "The setup of this worktree failed, so the gates cannot run here yet:",
    "",
    command,
    "",
    "Make this worktree ready so that the same setup succeeds when it runs again: install",
    "or fetch dependencies, warm a package cache, generate clients, copy an example env file.",
    "Work only in this worktree. Do not change sources, tests, manifests or lockfiles, and do",
    "not commit: the setup is checked by running it again, and any tracked change is a",
    "perimeter violation. If it cannot be made ready from here, say why in one paragraph."
  ].join("\n")

export const failed = (story: Story, kind: StoryFailureKind, reason: string): StoryFailed =>
  StoryFailed.make({ story: story.id, reason: storyFailureReason(kind, reason) })

/** What the story scheduler can say about stories it is not starting. */
export interface LaunchPicture {
  readonly epicId: string
  readonly running: number
  readonly concurrency: number
  /** The roster's coder capacity; absent without a roster. */
  readonly capacity?: number
  /** Ready stories left for a coder slot to free. */
  readonly readyWaiting: number
  /** Stories whose dependencies are not merged yet, with the ones they wait for. */
  readonly blocked: ReadonlyArray<{ readonly id: string; readonly on: ReadonlyArray<string> }>
}

const shownBlocked = 3

/**
 * One line on why fewer stories run than the cap allows, or `undefined`
 * when nothing waits: dependencies first (the common case), then capacity.
 */
export const launchSummary = (picture: LaunchPicture): string | undefined => {
  if (picture.blocked.length === 0 && picture.readyWaiting === 0) {
    return undefined
  }
  const cap =
    picture.capacity === undefined
      ? `concurrency ${picture.concurrency}`
      : `concurrency ${picture.concurrency}, ${picture.capacity} coder slot(s)`
  const blocked =
    picture.blocked.length === 0
      ? []
      : [
          `${picture.blocked.length} waiting on dependencies: ${picture.blocked
            .slice(0, shownBlocked)
            .map((story) => `${story.id} ← ${story.on.join(", ")}`)
            .join("; ")}${
            picture.blocked.length > shownBlocked
              ? ` (+${picture.blocked.length - shownBlocked} more)`
              : ""
          }`
        ]
  const starved =
    picture.readyWaiting === 0 ? [] : [`${picture.readyWaiting} ready, waiting for a coder slot`]
  return [
    `epic ${picture.epicId}: ${picture.running} running (${cap})`,
    ...blocked,
    ...starved
  ].join(" · ")
}
