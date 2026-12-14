// Split an epic into stories with a declared dependency graph, approve the plan, then implement the stories with parallel coders in per-story worktrees merged into an epic branch.
//
//   llm4ts run epic-stories --repo ~/demo/portal "Add the current account and wire transfers"
//   llm4ts run epic-stories --repo ~/demo/portal -- --plan-only "…"   # write the plan and stop
//   llm4ts run epic-stories --repo ~/demo/portal -- --land            # land the finished epic on main
//   llm4ts run epic-stories --repo ~/demo/portal -- --list            # the repository's epics
//   llm4ts run epic-stories --repo ~/demo/portal -- --epic <id>       # resume one, no text needed
//   llm4ts run epic-stories --repo ~/demo/portal -- --defer-tests "…" # missing tests become debt
//   llm4ts run epic-stories --repo ~/demo/portal -- --harden --epic <id> # plan that debt as a round
//
// This file is the flow: what a story is held to is chosen below, and the
// run's steps are listed where the program starts. To fork it, save it under
// .llm4ts/flows/ (`llm4ts view epic-stories > .llm4ts/flows/my-epic.ts`) and
// change what is passed to `runEpicStories`: everything it imports comes
// from `@llm4ts/runner`, so the copy needs nothing beside it; `flows/README.md` has every
// flag and setting, and `epicUsage` prints them on a wrong flag.
//
// Seats: LLM4TS_REASONER (default claude) splits the epic, reviews and
// judges; LLM4TS_CODER (default pi) implements. State is under
// .llm4ts/epics/<epic-id>/; worktrees are beside the repository.
import * as Effect from "effect/Effect"
import { runFlowMain } from "@llm4ts/runner"
import {
  deferringTestsJudge,
  rubricStoryJudge,
  runEpicStories,
  type EpicStoriesOptions
} from "@llm4ts/runner/EpicStories"
import {
  hardenAfterUnit,
  hardenFeedback,
  parseStoriesFlags,
  testFirstPolicy,
  testsDebtAfterUnit
} from "@llm4ts/runner/EpicStoriesDebt"

const program = Effect.gen(function* () {
  // The one place this flow reads the process: its flags and its settings.
  const flags = yield* parseStoriesFlags(process.argv.slice(2), process.env)

  // What a story is held to. The flow's three modes differ only here.
  const bar: EpicStoriesOptions = flags.harden
    ? // --harden: the epic's open debt, planned as a refine round under the full bar.
      {
        storyJudge: rubricStoryJudge,
        refineFeedback: hardenFeedback,
        afterUnit: hardenAfterUnit
      }
    : flags.deferTests
      ? // --defer-tests: `tests` is scored, never a finding; what it excused goes to debt.md.
        {
          storyJudge: deferringTestsJudge,
          stories: () => ({ judgeBar: "defer-tests" }),
          afterUnit: testsDebtAfterUnit
        }
      : // Default: the rubric judge over provides, scope, house-style and tests,
        // test-first: each task's coder writes that task's tests, then its code
        // (ADR 0067); LLM4TS_TEST_FIRST_PER=story writes a story's tests before
        // its tasks are planned (ADR 0053).
        {
          storyJudge: rubricStoryJudge,
          ...(flags.testFirst ? { stories: testFirstPolicy(flags) } : {})
        }

  // The run, in order. Each step is a stage on screen and a span in the trace.
  //
  //   1. story plan       The reasoning seat splits the epic into stories with owned
  //                       paths and dependencies. It is written to plan.md before any
  //                       coder runs; editing that file is the approval (--plan-only).
  //   2. approved retros  What an `epic-retro` proposed and a person ticked is applied.
  //   3. each story       In its own worktree, as soon as its dependencies merged, up to
  //                       --concurrency at once:
  //                         red tests → plan tasks → tasks, the gates after each →
  //                         story review and judge (--review-rounds) → rescue →
  //                         merge into the epic branch, the epic gates on the result.
  //                       A story marked `kind: "foundation"` skips the red tests and is
  //                       reviewed lightly (ADR 0061). A failed story goes to the supervisor
  //                       for one retry (ADR 0063); still failed, it holds its dependents.
  //   4. report           report.md and the board; with --defer-findings, what was
  //                       deferred is planned and run as one refine round.
  //
  // --refine plans a follow-up round from feedback; --land merges the finished epic.
  yield* runEpicStories({
    ...bar,
    // The judge's agent takes the coder's seat for one turn before a story fails (ADR 0054).
    rescue: flags.rescue,
    // A supervisor reads a failed story against the whole epic, adds tasks and
    // advice to its plan and retries it once (ADR 0063).
    supervisor: flags.supervisor,
    argv: flags.argv,
    environment: process.env,
    // Built-in kits are looked for from this flow's folder.
    flowDir: import.meta.dirname
  })
})

runFlowMain(program)
