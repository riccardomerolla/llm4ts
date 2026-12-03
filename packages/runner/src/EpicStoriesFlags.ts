// @internal: the flags of the epic-stories flow
// The operator's flags for epic-stories: what each means and how they are read. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Command, Flag } from "effect/cli"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Effect from "effect/Effect"
import { type FlowError } from "@llm4ts/flow/FlowError"
import { type PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { settingGiven, settingValue } from "@llm4ts/flow/Settings"
import type { StoryPlan } from "@llm4ts/flow/StoryPlan"
import { deferredPath } from "@llm4ts/flow/Stories"
import { ScriptUsage } from "./index.ts"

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
  /** `--story-size <small|normal>`: how big the planner makes a story (ADR 0063). */
  readonly storySize: "small" | "normal" | undefined
  /** `--unfreeze <story>`: release that story's frozen red tests for a rewrite (ADR 0064). */
  readonly unfreeze: string | undefined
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
  "  --story-size <small|normal> how big the planner makes a story (default small: one or two",
  "                      acceptance criteria per story, one file and its test or one",
  "                      behaviour). normal allows up to six criteria, for a strong coder.",
  "                      Takes effect when the plan is written.",
  "                      LLM4TS_STORY_SIZE sets it too",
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
  "  --unfreeze <story>  release that story's frozen red tests: its coder gets a task to rewrite",
  "                      them, keeping every criterion they name, and they are frozen again",
  "                      when its tasks finish. For a red test that is itself wrong (ADR 0064)",
  "  --no-supervisor     leave a failed story failed; by default a supervisor reads it against",
  "                      the whole epic, adds tasks and advice to its plan and retries it once,",
  "                      and advises a review that is not converging (ADR 0063).",
  "                      LLM4TS_SUPERVISOR=off sets it",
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

/** A flag that is set by being there. */
const switches = {
  "--plan-only": "planOnly",
  "--fail-fast": "failFast",
  "--defer-findings": "deferFindings",
  "--keep-worktrees": "keepWorktrees",
  "--list": "list",
  "--refine": "refine"
} as const satisfies Record<string, keyof EpicArgs>

/** What a flag's value reads as, or why it does not read. */
type Reading<A> =
  { readonly _tag: "Read"; readonly value: A } | { readonly _tag: "Refused"; readonly why: string }

const read = <A>(value: A): Reading<A> => ({ _tag: "Read", value })
const refused = (why: string): Reading<never> => ({ _tag: "Refused", why })

/** An integer of at least `minimum`; `exact` refuses trailing text (`3x`), which the older flags let through. */
const integer =
  (minimum: number, what: string, exact: boolean) =>
  (raw: string | undefined, name: string): Reading<number> => {
    const parsed = Number.parseInt(raw ?? "", 10)
    return !Number.isInteger(parsed) ||
      parsed < minimum ||
      (exact && String(parsed) !== (raw ?? "").trim())
      ? refused(`${name} requires a ${what} integer`)
      : read(parsed)
  }

type Valued = {
  readonly [
    K in
      | "epic"
      | "concurrency"
      | "taskConcurrency"
      | "mergeRevisions"
      | "reviewAt"
      | "judgeRounds"
      | "storySize"
      | "unfreeze"
  ]: {
    readonly names: ReadonlyArray<string>
    readonly read: (raw: string | undefined, name: string) => Reading<NonNullable<EpicArgs[K]>>
  }
}

/** A flag that takes a value, as `--flag value` or `--flag=value`. */
const valued: Valued = {
  epic: {
    names: ["--epic"],
    read: (raw) =>
      raw === undefined || raw.trim().length === 0 || raw.startsWith("--")
        ? refused("--epic needs an epic id")
        : read(raw.trim())
  },
  concurrency: { names: ["--concurrency"], read: integer(1, "positive", false) },
  taskConcurrency: { names: ["--task-concurrency"], read: integer(1, "positive", true) },
  unfreeze: {
    names: ["--unfreeze"],
    read: (raw) =>
      raw === undefined || raw.trim().length === 0 || raw.startsWith("--")
        ? refused("--unfreeze needs a story id")
        : read(raw.trim())
  },
  storySize: {
    names: ["--story-size"],
    read: (raw) =>
      raw === "small" || raw === "normal"
        ? read(raw)
        : refused("--story-size takes small or normal")
  },
  mergeRevisions: { names: ["--merge-revisions"], read: integer(0, "non-negative", true) },
  reviewAt: {
    names: ["--review-at"],
    read: (raw) =>
      raw === "task" || raw === "story" ? read(raw) : refused("--review-at takes task or story")
  },
  // One setting under two names (ADR 0044).
  judgeRounds: { names: ["--judge-rounds", "--review-rounds"], read: integer(1, "positive", false) }
}

const valuedKeys = [
  "epic",
  "concurrency",
  "taskConcurrency",
  "storySize",
  "unfreeze",
  "mergeRevisions",
  "reviewAt",
  "judgeRounds"
] as const

/** The valued flag an argument names, and whether its value is attached (`--flag=value`). */
const valuedFlagOf = (
  argument: string
):
  | {
      readonly key: (typeof valuedKeys)[number]
      readonly name: string
      readonly attached: string | undefined
    }
  | undefined => {
  for (const key of valuedKeys) {
    for (const name of valued[key].names) {
      if (argument === name) return { key, name, attached: undefined }
      if (argument.startsWith(`${name}=`)) {
        return { key, name, attached: argument.slice(name.length + 1) }
      }
    }
  }
  return undefined
}

const isSwitch = (argument: string): argument is keyof typeof switches =>
  Object.hasOwn(switches, argument)

/**
 * The flow's flags as an `effect/cli` command (ADR 0062): the one
 * declaration of what they are, and what parses them. A valued flag is a
 * string here and read by the table above, so `--concurrency 3x` keeps
 * reading as it always did.
 */
const epicFlags = {
  planOnly: Flag.Boolean("plan-only").pipe(Flag.withDefault(false)),
  failFast: Flag.Boolean("fail-fast").pipe(Flag.withDefault(false)),
  deferFindings: Flag.Boolean("defer-findings").pipe(Flag.withDefault(false)),
  keepWorktrees: Flag.Boolean("keep-worktrees").pipe(Flag.withDefault(false)),
  list: Flag.Boolean("list").pipe(Flag.withDefault(false)),
  refine: Flag.Boolean("refine").pipe(Flag.withDefault(false)),
  epic: Flag.String("epic").pipe(Flag.optional),
  concurrency: Flag.String("concurrency").pipe(Flag.optional),
  taskConcurrency: Flag.String("task-concurrency").pipe(Flag.optional),
  storySize: Flag.String("story-size").pipe(Flag.optional),
  unfreeze: Flag.String("unfreeze").pipe(Flag.optional),
  mergeRevisions: Flag.String("merge-revisions").pipe(Flag.optional),
  reviewAt: Flag.String("review-at").pipe(Flag.optional),
  judgeRounds: Flag.String("review-rounds").pipe(Flag.optional),
  land: Flag.String("land").pipe(Flag.optional)
}

interface EpicFlagValues {
  readonly planOnly: boolean
  readonly failFast: boolean
  readonly deferFindings: boolean
  readonly keepWorktrees: boolean
  readonly list: boolean
  readonly refine: boolean
  readonly epic: Option.Option<string>
  readonly concurrency: Option.Option<string>
  readonly taskConcurrency: Option.Option<string>
  readonly storySize: Option.Option<string>
  readonly unfreeze: Option.Option<string>
  readonly mergeRevisions: Option.Option<string>
  readonly reviewAt: Option.Option<string>
  readonly judgeRounds: Option.Option<string>
  readonly land: Option.Option<string>
}

/** The name each valued flag has in the command; `--judge-rounds` is `--review-rounds` there. */
const commandName: Readonly<Record<(typeof valuedKeys)[number], string>> = {
  epic: "--epic",
  concurrency: "--concurrency",
  taskConcurrency: "--task-concurrency",
  storySize: "--story-size",
  unfreeze: "--unfreeze",
  mergeRevisions: "--merge-revisions",
  reviewAt: "--review-at",
  judgeRounds: "--review-rounds"
}

/** Parses arguments that are all this flow's own, each valued flag as `--flag=value`. */
const parseOwnFlags = (own: ReadonlyArray<string>): Effect.Effect<EpicFlagValues, ScriptUsage> =>
  Effect.gen(function* () {
    const seen = yield* Ref.make(Option.none<EpicFlagValues>())
    const command = Command.make("epic-stories", epicFlags, (values) =>
      Ref.set(seen, Option.some(values))
    )
    yield* Command.runWith(command, { version: "0", renderErrors: false })(own)
    const values = yield* Ref.get(seen)
    return yield* Option.match(values, {
      onNone: () => Effect.fail(ScriptUsage.make({ message: epicUsage })),
      onSome: Effect.succeed
    })
  }).pipe(
    Effect.catch((error) =>
      error._tag === "ScriptUsage"
        ? Effect.fail(error)
        : Effect.fail(ScriptUsage.make({ message: `${String(error)}\n${epicUsage}` }))
    ),
    Effect.provide(NodeServices.layer)
  )

/** What a valued flag read as, once the command gave its text; undefined when it was not given. */
const valueOf = <K extends (typeof valuedKeys)[number]>(
  key: K,
  raw: Option.Option<string>
): NonNullable<EpicArgs[K]> | undefined =>
  Option.match(raw, {
    onNone: () => undefined,
    onSome: (text) => {
      const reading = valued[key].read(text, commandName[key])
      return reading._tag === "Read" ? reading.value : undefined
    }
  })

/**
 * The flow's own flags, taken out before the shared `--repo`/prompt parsing
 * sees the rest. An argument that is not one of ours is passed on, never
 * refused: the layer below owns it, and `effect/cli` would fail it. So the
 * arguments are split first, each of ours checked as it is met, and the
 * command parses what is ours.
 */
export const parseEpicArgs = (argv: ReadonlyArray<string>): Effect.Effect<EpicArgs, ScriptUsage> =>
  Effect.suspend(() => {
    const usage = (why: string) => ScriptUsage.make({ message: `${why}\n${epicUsage}` })
    // One entry per flag, the last occurrence winning, as it always has.
    const own = new Map<string, string>()
    const rest: Array<string> = []
    for (let index = 0; index < argv.length; index += 1) {
      const argument = argv[index] ?? ""
      if (isSwitch(argument)) {
        own.set(argument, argument)
        continue
      }
      if (argument === "--land" || argument.startsWith("--land=")) {
        // `--land=<branch>`, never a separate word: the epic text may follow.
        const branch = argument.includes("=") ? argument.slice("--land=".length).trim() : "main"
        if (branch.length === 0) {
          return Effect.fail(usage("--land= needs a branch name"))
        }
        own.set("--land", `--land=${branch}`)
        continue
      }
      const flag = valuedFlagOf(argument)
      if (flag === undefined) {
        rest.push(argument)
        continue
      }
      if (flag.attached === undefined) {
        index += 1
      }
      const raw = flag.attached ?? argv[index]
      const reading = valued[flag.key].read(raw, flag.name)
      if (reading._tag === "Refused" || raw === undefined) {
        return Effect.fail(usage(reading._tag === "Refused" ? reading.why : flag.name))
      }
      own.set(commandName[flag.key], `${commandName[flag.key]}=${raw}`)
    }
    return Effect.map(parseOwnFlags([...own.values()]), (values): EpicArgs => {
      const judgeRounds = valueOf("judgeRounds", values.judgeRounds)
      return {
        planOnly: values.planOnly,
        failFast: values.failFast,
        concurrency: valueOf("concurrency", values.concurrency),
        judgeRounds,
        reviewAt: valueOf("reviewAt", values.reviewAt),
        reviewRounds: judgeRounds,
        deferFindings: values.deferFindings,
        mergeRevisions: valueOf("mergeRevisions", values.mergeRevisions),
        taskConcurrency: valueOf("taskConcurrency", values.taskConcurrency),
        storySize: valueOf("storySize", values.storySize),
        unfreeze: valueOf("unfreeze", values.unfreeze),
        land: Option.getOrUndefined(values.land),
        keepWorktrees: values.keepWorktrees,
        list: values.list,
        epic: valueOf("epic", values.epic),
        refine: values.refine,
        rest
      }
    })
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

/** How big the planner makes a story (ADR 0063): `--story-size`, else LLM4TS_STORY_SIZE. */
export const storySizeOf = (
  flag: "small" | "normal" | undefined,
  environment: Readonly<Record<string, string | undefined>>
): "small" | "normal" => flag ?? settingValue("LLM4TS_STORY_SIZE", environment)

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
