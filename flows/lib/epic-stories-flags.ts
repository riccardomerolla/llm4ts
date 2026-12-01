// The operator's flags for epic-stories: what each means and how they are read. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import * as Effect from "effect/Effect"
import { type FlowError } from "@llm4ts/flow/FlowError"
import { type PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { settingGiven, settingValue } from "@llm4ts/flow/Settings"
import type { StoryPlan } from "@llm4ts/flow/StoryPlan"
import { deferredPath } from "@llm4ts/flow/Stories"
import { ScriptUsage } from "@llm4ts/runner"

export interface EpicArgs {
  readonly planOnly: boolean
  readonly failFast: boolean
  readonly concurrency: number | undefined
  /** `--judge-rounds <n>`: judge attempts per story, each but the last followed by a revision. */
  readonly judgeRounds: number | undefined
  /** `--review-at <task|story>`: where the review lenses run (ADR 0044); absent, per story. */
  readonly reviewAt: "task" | "story" | undefined
  /** `--review-rounds <n>` (or `--judge-rounds`): rounds of the story review (ADR 0044). */
  readonly reviewRounds: number | undefined
  /** `--defer-findings`: non-blocking findings wait for a follow-up round (ADR 0031). */
  readonly deferFindings: boolean
  /** `--merge-revisions <n>`: times a story red after merging goes back to fix it. */
  readonly mergeRevisions: number | undefined
  /** `--task-concurrency <n>`: coders one story may hold at once (ADR 0034). */
  readonly taskConcurrency: number | undefined
  /** `--land[=branch]`: land the finished epic on that branch (default main) and stop. */
  readonly land: string | undefined
  /** `--keep-worktrees`: after landing, keep the story worktrees and branches. */
  readonly keepWorktrees: boolean
  /** `--list`: list the epics in this repository and stop. */
  readonly list: boolean
  /** `--epic <id>`: work on this existing epic, by folder name or plan id, without its text. */
  readonly epic: string | undefined
  /** `--refine`: the text is feedback on the finished epic, planned as a round of follow-up stories. */
  readonly refine: boolean
  /** Everything else, for `resolveFlowInput` (`--repo`, the epic text). */
  readonly rest: ReadonlyArray<string>
}

export const epicUsage = [
  "epic-stories flags:",
  "  --plan-only         write (or re-validate) the story plan and stop",
  "  --land[=<branch>]   land the finished epic on <branch> (default main): merge the branch in,",
  "                      let the coder fix conflicts and red gates (3 rounds), then merge;",
  "                      afterwards the story worktrees and merged story branches go",
  "  --keep-worktrees    with --land: keep the story worktrees and branches",
  "  --list              list this repository's epics (id, stories merged, landed) and stop",
  "  --epic <id>         work on an existing epic by id, no text needed. Without text or",
  "                      --epic, the one epic not landed yet is chosen; several stop the run",
  "  --refine            the text is feedback on the finished epic: plan a round of follow-up",
  "                      stories from it and run them on the epic branch (before landing).",
  "                      A plain rerun finishes an open round; --plan-only stops after planning",
  "  --concurrency <n>   stories implemented at once (default 3)",
  "  --fail-fast         stop the epic at the first failed story",
  "  --review-at <task|story> where the review lenses run (default story: once per story,",
  "                      beside the judge; task: every task, as before 2.51)",
  "  --review-rounds <n> rounds of the story review (default 3); in task mode, judge attempts",
  "                      (default 2). --judge-rounds and LLM4TS_JUDGE_ROUNDS set it too",
  "  --task-concurrency <n> coders one story may hold at once (default 1: every task in order).",
  "                      Above 1, a task the plan says needs nothing still running, and whose",
  "                      Owns: paths overlap no running task's, goes to a free coder in its own",
  "                      worktree. LLM4TS_TASK_CONCURRENCY sets it too",
  "  --merge-revisions <n> times a story whose merge turns the epic gates red goes back to",
  "                      catch up and fix it before failing (default 1; 0 fails at once).",
  "                      LLM4TS_MERGE_REVISIONS sets it too",
  "  --defer-findings    lighter review: only Critical findings are fixed in place (reviews",
  "                      settle, the judge clears without them); the rest are deferred and, once",
  "                      every story is merged, planned and run as one refine round.",
  "                      LLM4TS_DEFER_FINDINGS=1 sets it too",
  "  --defer-tests       the judge's tests score, even 0, never fails a story: the tests it",
  "                      excused are written to debt.md (the coder is still asked for tests;",
  "                      a red test gate still fails). LLM4TS_DEFER_TESTS=1 sets it too",
  "  --harden            plan the epic's open debt as a refine round under the full bar",
  "  --no-rescue         fail a story its last review round leaves open; by default the",
  "                      judge's agent first takes the coder's seat for one rescue turn, then",
  "                      the gates and the judge decide (ADR 0054). LLM4TS_RESCUE=off sets it",
  "  --no-test-first     plan a story's tasks straight from it; by default its coder first",
  "                      writes one test per acceptance criterion, proves them red with the",
  "                      test gate, and they are frozen (ADR 0053). LLM4TS_TEST_FIRST=off sets it",
  "Seats: LLM4TS_REASONER (claude|gemini|…, default claude) splits, reviews, judges;",
  "       LLM4TS_CODER (default pi) implements; LLM4TS_REASONING_MODEL / LLM4TS_CODER_MODEL",
  "       pick their models (pi: provider/model); LLM4TS_CODER_FLAGS / LLM4TS_REASONING_FLAGS",
  "       add CLI flags (key=value;key=value). LLM4TS_PACK (or llm4ts run --pack) uses",
  "       that pack's gates; LLM4TS_GATES overrides them (otherwise: pnpm typecheck|lint|",
  "       test|build, each only when the app's package.json defines that script);",
  "       LLM4TS_WORKTREE_SETUP prepares each worktree (default: the pack's setup:, or",
  "       pnpm install --offline with no pack; empty: none);",
  "       LLM4TS_WORKTREE_ROOT (default: <repo>.worktrees beside the repository) holds them;",
  "       LLM4TS_APP_DIR (e.g. frontend) runs setup and gates in that subfolder; unset, a",
  "       repository without a root package.json uses its one subfolder that has one;",
  "       LLM4TS_SETUP_AGENT=1 gives the coder one turn to fix a failed setup, then reruns it;",
  "       LLM4TS_CODER_HEALTH_URL is polled after the coder's serving engine goes down."
].join("\n")

/** The flow's own flags, taken out before the shared `--repo`/prompt parsing sees the rest. */
export const parseEpicArgs = (argv: ReadonlyArray<string>): Effect.Effect<EpicArgs, ScriptUsage> =>
  Effect.gen(function* () {
    let planOnly = false
    let failFast = false
    let concurrency: number | undefined
    let judgeRounds: number | undefined
    let reviewAt: "task" | "story" | undefined
    let deferFindings = false
    let mergeRevisions: number | undefined
    let taskConcurrency: number | undefined
    let land: string | undefined
    let keepWorktrees = false
    let list = false
    let refine = false
    let epic: string | undefined
    const rest: Array<string> = []
    for (let index = 0; index < argv.length; index += 1) {
      const argument = argv[index] ?? ""
      if (argument === "--plan-only") {
        planOnly = true
      } else if (argument === "--fail-fast") {
        failFast = true
      } else if (argument === "--defer-findings") {
        deferFindings = true
      } else if (argument === "--keep-worktrees") {
        keepWorktrees = true
      } else if (argument === "--list") {
        list = true
      } else if (argument === "--refine") {
        refine = true
      } else if (argument === "--epic" || argument.startsWith("--epic=")) {
        const value = argument.includes("=") ? argument.slice("--epic=".length) : argv[index + 1]
        if (!argument.includes("=")) {
          index += 1
        }
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          return yield* ScriptUsage.make({ message: `--epic needs an epic id\n${epicUsage}` })
        }
        epic = value.trim()
      } else if (argument === "--land" || argument.startsWith("--land=")) {
        // `--land=<branch>`, never a separate word: the epic text may follow.
        const branch = argument.includes("=") ? argument.slice("--land=".length).trim() : "main"
        if (branch.length === 0) {
          return yield* ScriptUsage.make({ message: `--land= needs a branch name\n${epicUsage}` })
        }
        land = branch
      } else if (argument === "--concurrency" || argument.startsWith("--concurrency=")) {
        const raw = argument.includes("=")
          ? argument.slice("--concurrency=".length)
          : argv[index + 1]
        if (!argument.includes("=")) {
          index += 1
        }
        const parsed = Number.parseInt(raw ?? "", 10)
        if (!Number.isInteger(parsed) || parsed < 1) {
          return yield* ScriptUsage.make({
            message: `--concurrency requires a positive integer\n${epicUsage}`
          })
        }
        concurrency = parsed
      } else if (argument === "--task-concurrency" || argument.startsWith("--task-concurrency=")) {
        const raw = argument.includes("=")
          ? argument.slice("--task-concurrency=".length)
          : argv[index + 1]
        if (!argument.includes("=")) {
          index += 1
        }
        const parsed = Number.parseInt(raw ?? "", 10)
        if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== (raw ?? "").trim()) {
          return yield* ScriptUsage.make({
            message: `--task-concurrency requires a positive integer\n${epicUsage}`
          })
        }
        taskConcurrency = parsed
      } else if (argument === "--merge-revisions" || argument.startsWith("--merge-revisions=")) {
        const raw = argument.includes("=")
          ? argument.slice("--merge-revisions=".length)
          : argv[index + 1]
        if (!argument.includes("=")) {
          index += 1
        }
        const parsed = Number.parseInt(raw ?? "", 10)
        if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== (raw ?? "").trim()) {
          return yield* ScriptUsage.make({
            message: `--merge-revisions requires a non-negative integer\n${epicUsage}`
          })
        }
        mergeRevisions = parsed
      } else if (argument === "--review-at" || argument.startsWith("--review-at=")) {
        const raw = argument.includes("=") ? argument.slice("--review-at=".length) : argv[index + 1]
        if (!argument.includes("=")) {
          index += 1
        }
        if (raw !== "task" && raw !== "story") {
          return yield* ScriptUsage.make({
            message: `--review-at takes task or story\n${epicUsage}`
          })
        }
        reviewAt = raw
      } else if (
        argument === "--judge-rounds" ||
        argument.startsWith("--judge-rounds=") ||
        argument === "--review-rounds" ||
        argument.startsWith("--review-rounds=")
      ) {
        const name = argument.split("=")[0] ?? argument
        const raw = argument.includes("=") ? argument.slice(name.length + 1) : argv[index + 1]
        if (!argument.includes("=")) {
          index += 1
        }
        const parsed = Number.parseInt(raw ?? "", 10)
        if (!Number.isInteger(parsed) || parsed < 1) {
          return yield* ScriptUsage.make({
            message: `${name} requires a positive integer\n${epicUsage}`
          })
        }
        judgeRounds = parsed
      } else {
        rest.push(argument)
      }
    }
    return {
      planOnly,
      failFast,
      concurrency,
      judgeRounds,
      reviewAt,
      reviewRounds: judgeRounds,
      deferFindings,
      mergeRevisions,
      taskConcurrency,
      land,
      keepWorktrees,
      list,
      epic,
      refine,
      rest
    }
  })

/**
 * Merge revisions per story: `--merge-revisions`, else `LLM4TS_MERGE_REVISIONS`,
 * else the executor's default. An unusable environment value falls back.
 */
export const mergeRevisionsOption = (
  flag: number | undefined,
  environment: Readonly<Record<string, string | undefined>>
): { readonly mergeRevisions?: number } => {
  if (flag !== undefined) {
    return { mergeRevisions: flag }
  }
  const given = settingGiven("LLM4TS_MERGE_REVISIONS", environment)
  return given._tag === "Read" ? { mergeRevisions: given.value } : {}
}

/**
 * Coders per story (ADR 0034): `--task-concurrency`, else
 * `LLM4TS_TASK_CONCURRENCY`, else the executor's default. An unusable
 * environment value falls back.
 */
export const taskConcurrencyOption = (
  flag: number | undefined,
  environment: Readonly<Record<string, string | undefined>>
): { readonly taskConcurrency?: number } => {
  if (flag !== undefined) {
    return { taskConcurrency: flag }
  }
  const given = settingGiven("LLM4TS_TASK_CONCURRENCY", environment)
  return given._tag === "Read" ? { taskConcurrency: given.value } : {}
}

/** `--defer-findings`, or `LLM4TS_DEFER_FINDINGS` on (ADR 0031). */
export const deferFindingsEnabled = (
  flag: boolean,
  environment: Readonly<Record<string, string | undefined>>
): boolean => flag || settingValue("LLM4TS_DEFER_FINDINGS", environment)

/**
 * The feedback a follow-up round is planned from (ADR 0031): every story's
 * deferred findings, in plan order. `undefined` when nothing was deferred.
 */
export const deferredFeedback = (
  files: PlainFileStoreShape,
  stateDir: string,
  plan: StoryPlan
): Effect.Effect<string | undefined, FlowError> =>
  Effect.map(
    Effect.forEach(plan.stories, (story) => files.read(deferredPath(stateDir, story.id))),
    (texts) => {
      const kept = texts.flatMap((text) =>
        text === undefined || text.trim().length === 0 ? [] : [text.trim()]
      )
      return kept.length === 0
        ? undefined
        : [
            "Findings the review and the judge deferred while the epic's stories ran (non-blocking:",
            "each story was merged with them open). Close the ones that still apply; a finding the",
            "code already answers, or that would undo a deliberate choice, goes to not-planned.",
            "",
            ...kept.flatMap((text) => [text, ""])
          ].join("\n")
    }
  )

/**
 * Judge attempts per story: `--judge-rounds`, else `LLM4TS_JUDGE_ROUNDS`, else
 * the flow's default. An unusable environment value falls back, never fails.
 */
export const judgeRoundsOption = (
  flag: number | undefined,
  environment: Readonly<Record<string, string | undefined>>
): { readonly judgeRounds?: number } => {
  if (flag !== undefined) {
    return { judgeRounds: flag }
  }
  const rounds = settingValue("LLM4TS_JUDGE_ROUNDS", environment)
  return rounds === undefined ? {} : { judgeRounds: rounds }
}

/**
 * Where the lenses run and for how many rounds (ADR 0044): per story unless
 * `--review-at task`. The rounds (`--review-rounds`, `--judge-rounds`, or
 * `LLM4TS_JUDGE_ROUNDS`) bound the story review, or in task mode count judge
 * attempts as before.
 */
export const reviewOptions = (
  reviewAt: "task" | "story" | undefined,
  rounds: number | undefined,
  environment: Readonly<Record<string, string | undefined>>
): {
  readonly reviewAt: "task" | "story"
  readonly reviewRounds?: number
  readonly judgeRounds?: number
} => {
  const at = reviewAt ?? "story"
  const { judgeRounds } = judgeRoundsOption(rounds, environment)
  return judgeRounds === undefined
    ? { reviewAt: at }
    : at === "story"
      ? { reviewAt: at, reviewRounds: judgeRounds }
      : { reviewAt: at, judgeRounds }
}
