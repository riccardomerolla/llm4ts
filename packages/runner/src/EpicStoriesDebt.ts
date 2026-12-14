// Debt an epic run deferred and a later round pays (ADR 0043, ADR 0045):
// `debt.md` per unit, `debt.paid.md` once a hardening round settles, and
// the `--harden` policy both epic-draft and epic-stories use.
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type { FlowError, PersistenceError } from "@llm4ts/flow/FlowError"
import { Info } from "@llm4ts/flow/FlowEvents"
import type { PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { countNotPlanned } from "@llm4ts/flow/RefineRound"
import { settingValue } from "@llm4ts/flow/Settings"
import { lastStoryVerdict, type EpicReport } from "@llm4ts/flow/Stories"
import { testsExcuseOf } from "@llm4ts/flow/StoryPlan"
import { evidenceSourceFromEnvironment, type EvidenceSource } from "@llm4ts/flow/TestEvidence"
import { ScriptUsage } from "./index.ts"
import {
  deferringTestsJudge,
  epicUsage,
  loadRounds,
  rubricStoryJudge,
  unitStateDirs,
  type EpicStoriesOptions,
  type EpicRound,
  type StoriesPolicy
} from "./EpicStories.ts"
import { storiesTaskTests, storiesTestFirst, type TestBench } from "./EpicStoriesRedPhase.ts"

// ---- The debt ---------------------------------------------------------------

export const counted = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`

/** What a unit deferred: the tests owed, the findings, the test gate it skipped. */
export const debtPath = (stateDir: string): string => join(stateDir, "debt.md")

/** Debt a settled hardening round consumed. */
export const paidPath = (stateDir: string): string => join(stateDir, "debt.paid.md")

// ---- Tests the judge excused (ADR 0045) -------------------------------------

/**
 * After an epic-stories unit run with `--defer-tests`: `debt.md` with one
 * section per merged story whose last verdict scored `tests` below the bar,
 * each acceptance outcome a test owed. A story the plan exempts from tests,
 * or one a hardening round paid, owes nothing. Deferred findings are left
 * out: `--defer-findings` already plans them as their own round.
 */
export const testsDebtAfterUnit = (
  unit: EpicRound,
  report: EpicReport
): Effect.Effect<void, FlowError> =>
  Effect.gen(function* () {
    const paid = new Set(
      ((yield* unit.files.read(paidPath(unit.stateDir))) ?? "")
        .split("\n")
        .flatMap((line) => (line.startsWith("## ") ? [line.slice(3).trim()] : []))
    )
    const sections: Array<string> = []
    let owed = 0
    let stories = 0
    for (const story of unit.plan.stories) {
      const merged = report.stories.some(
        (outcome) => outcome.id === story.id && outcome.status === "done"
      )
      if (!merged || testsExcuseOf(story) !== undefined || paid.has(story.id)) {
        continue
      }
      const verdict = yield* lastStoryVerdict(unit.files, unit.stateDir, story.id)
      const tests = verdict?.excused?.find((dimension) => dimension.id === "tests")
      if (tests === undefined) {
        continue
      }
      owed += story.acceptance.length
      stories += 1
      sections.push(
        `## ${story.id}`,
        "",
        `judge scored tests ${tests.score}/${tests.max}: ${tests.reasoning}`,
        "",
        ...story.acceptance.map((outcome) => `- [ ] test: ${outcome}`),
        ""
      )
    }
    if (stories === 0) {
      return
    }
    const path = debtPath(unit.stateDir)
    yield* unit.files.writeAtomic(
      path,
      [`# Debt — ${unit.plan.epicId}`, "", ...sections].join("\n")
    )
    yield* unit.events.publish(
      Info.make({
        message: `debt: ${counted(owed, "test owed", "tests owed")} by ${counted(stories, "story", "stories")} — read it, then run epic-stories --harden (${path})`
      })
    )
  })

// ---- Hardening --------------------------------------------------------------

/** The open debt lists of an epic, by state folder; empty ones are paid. */
export const openDebt = (
  files: PlainFileStoreShape,
  epicStateDir: string
): Effect.Effect<
  ReadonlyArray<{ readonly dir: string; readonly text: string }>,
  PersistenceError
> =>
  Effect.gen(function* () {
    const open: Array<{ readonly dir: string; readonly text: string }> = []
    for (const dir of yield* unitStateDirs(files, epicStateDir)) {
      const text = (yield* files.read(debtPath(dir)))?.trim() ?? ""
      if (text.length > 0) {
        open.push({ dir, text })
      }
    }
    return open
  })

/** `--harden`: the text given, then every open debt list, as the round to plan. */
export const hardenFeedback = (
  epicStateDir: string,
  text: string,
  files: PlainFileStoreShape
): Effect.Effect<string, PersistenceError> =>
  Effect.gen(function* () {
    // An open round finishes before another is planned: with text, runAction would refuse it.
    const rounds = yield* loadRounds(files, epicStateDir).pipe(
      Effect.catch(() => Effect.succeed([]))
    )
    const last = rounds.at(-1)
    if (last?.plan !== undefined && last.merged < last.plan.stories.length) {
      return text
    }
    const open = yield* openDebt(files, epicStateDir)
    return open.length === 0
      ? text
      : [
          "Pay this epic's debt: write the tests owed as deterministic tests in the house",
          "style, make the test gate green, and close the findings that still apply.",
          ...(text.length === 0 ? [] : ["", text]),
          "",
          ...open.flatMap((debt) => [debt.text, ""])
        ].join("\n")
  })

/** After a hardening round that settled (nothing failed or waiting), its debt is paid. */
export const hardenAfterUnit = (
  unit: EpicRound,
  report: EpicReport
): Effect.Effect<void, FlowError> =>
  Effect.gen(function* () {
    if (report.count("failed") > 0 || report.count("waiting") > 0) {
      return
    }
    for (const debt of yield* openDebt(unit.files, unit.epicStateDir)) {
      const paid = (yield* unit.files.read(paidPath(debt.dir))) ?? ""
      yield* unit.files.writeAtomic(paidPath(debt.dir), `${paid}${debt.text}\n`)
      yield* unit.files.writeAtomic(debtPath(debt.dir), "")
    }
    // What the round's planner left out is listed, never carried (ADR 0031 decision 6).
    const notPlannedPath = join(unit.stateDir, "not-planned.md")
    const left = countNotPlanned((yield* unit.files.read(notPlannedPath)) ?? "")
    if (left > 0) {
      yield* unit.events.publish(
        Info.make({
          message: `harden: ${counted(left, "debt item was", "debt items were")} not planned (${notPlannedPath}); pass them to --harden as text if they still matter`
        })
      )
    }
  })

/** `--harden`: the open debt planned as a round under epic-stories' full bar. */
export const hardenOptions: EpicStoriesOptions = {
  storyJudge: rubricStoryJudge,
  refineFeedback: hardenFeedback,
  afterUnit: hardenAfterUnit
}

// ---- epic-stories' flags ----------------------------------------------------

export interface StoriesFlags {
  /** `--defer-tests` (or LLM4TS_DEFER_TESTS): the judge's tests score becomes debt (ADR 0045). */
  readonly deferTests: boolean
  /** `--harden`: plan the epic's open debt as a round under the full bar. */
  readonly harden: boolean
  /**
   * Test-first (ADR 0053): each story's red tests before its tasks. On unless
   * `--no-test-first` or LLM4TS_TEST_FIRST=off; off under `--defer-tests` and
   * `--harden`, whose stories are not held to tests written first.
   */
  readonly testFirst: boolean
  /** The rescue (ADR 0054): on unless `--no-rescue` or LLM4TS_RESCUE=off. */
  readonly rescue: boolean
  /** The supervisor (ADR 0063): on unless `--no-supervisor` or LLM4TS_SUPERVISOR=off. */
  readonly supervisor: boolean
  /** LLM4TS_TEST_REPORT or LLM4TS_TEST_ONE: per-criterion proof for the red phase. */
  readonly testEvidence: EvidenceSource | undefined
  /**
   * `LLM4TS_TEST_FIRST_PER`: `task` has each task write its own tests before
   * its code (ADR 0067); `story` writes a story's tests before its tasks are
   * planned (ADR 0053).
   */
  readonly testFirstPer: "task" | "story"
  /** Everything else, for the spine's own flags (`--harden` becomes `--refine`). */
  readonly argv: ReadonlyArray<string>
}

export const parseStoriesFlags = (
  argv: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>
): Effect.Effect<StoriesFlags, ScriptUsage> =>
  Effect.gen(function* () {
    const deferTests =
      argv.includes("--defer-tests") || settingValue("LLM4TS_DEFER_TESTS", environment)
    const harden = argv.includes("--harden")
    if (deferTests && harden) {
      return yield* ScriptUsage.make({
        message: `--harden pays the debt under the full bar; it does not take --defer-tests (or LLM4TS_DEFER_TESTS)\n${epicUsage}`
      })
    }
    const testFirst =
      !argv.includes("--no-test-first") &&
      settingValue("LLM4TS_TEST_FIRST", environment) &&
      !deferTests &&
      !harden
    const rescue = !argv.includes("--no-rescue") && settingValue("LLM4TS_RESCUE", environment)
    const supervisor =
      !argv.includes("--no-supervisor") && settingValue("LLM4TS_SUPERVISOR", environment)
    const ours = new Set([
      "--defer-tests",
      "--harden",
      "--no-test-first",
      "--no-rescue",
      "--no-supervisor"
    ])
    const rest = argv.filter((arg) => !ours.has(arg))
    return {
      deferTests,
      harden,
      testFirst,
      rescue,
      supervisor,
      testEvidence: evidenceSourceFromEnvironment(environment),
      testFirstPer: settingValue("LLM4TS_TEST_FIRST_PER", environment),
      argv: harden ? ["--refine", ...rest] : rest
    }
  })

/**
 * epic-stories' policy for its flags: the rubric judge, excusing tests, or
 * hardening; then the rescue. `flows/epic-stories.ts` spells the same choice
 * out in the open; this is it as a value, for a flow that wants it whole.
 */
/** The test-first policy the flags ask for: tests per task (ADR 0067) or per story (ADR 0053). */
export const testFirstPolicy = (
  flags: Pick<StoriesFlags, "testFirstPer" | "testEvidence">
): ((bench: TestBench) => StoriesPolicy) =>
  flags.testFirstPer === "story" ? storiesTestFirst(flags.testEvidence) : storiesTaskTests

export const epicStoriesOptions = (flags: StoriesFlags): EpicStoriesOptions => {
  const policy: EpicStoriesOptions = flags.harden
    ? hardenOptions
    : flags.deferTests
      ? {
          storyJudge: deferringTestsJudge,
          stories: () => ({ judgeBar: "defer-tests" }),
          afterUnit: testsDebtAfterUnit
        }
      : {
          storyJudge: rubricStoryJudge,
          ...(flags.testFirst ? { stories: testFirstPolicy(flags) } : {})
        }
  return flags.rescue || flags.supervisor
    ? {
        ...policy,
        ...(flags.rescue ? { rescue: true } : {}),
        ...(flags.supervisor ? { supervisor: true } : {})
      }
    : policy
}
