# ADR 0062: epic-stories as a Readable Entry, a Shell Read Once, a Split Executor

Status: Accepted · Date: 2026-12-01 · Extends ADR 0006, ADR 0013, ADR 0050

## Context

epic-stories had grown to the point where three things were true at once.

- **`llm4ts view epic-stories` showed nothing.** `view` prints a flow's
  source, and the guides teach `llm4ts view <flow> > my-flow.ts` as the way
  to fork one. The entry was a comment and one call,
  `runEpicStories({ ...epicStoriesOptions(flags), argv: flags.argv })`: no
  step, no mode, no knob. A copy saved from it did not run either: it
  imports `./lib/epic-stories`, which is not beside the copy.
- **The executor was one function.** `implementStory` in
  `packages/flow/src/Stories.ts` was about 1,200 lines of closures over six
  mutable bindings, inside a 3,138-line file. How strictly a story is
  reviewed was four flags checked in more than thirty places.
- **The shell read the process everywhere.** `runEpicStories` read
  `process.env` twenty-five times, deep in a 700-line program, inside a
  3,056-line file of fourteen sections. Two tests asserted on that
  program's source text because nothing ran it.

`specs/pending/epic-stories-refactor.md` planned the refactor. This ADR
records what was decided while doing it, including where the result differs
from that plan.

## Decision

1. **A safety net first, as black boxes.** Six smokes run the
   `epic-stories` entry as a child process against a stubbed agent
   (`flows/test/epic-stories.smoke.test.ts`): `--plan-only`; a run with
   resume, `--list` and `--land`; a story that fails and holds its
   dependent; `--refine`; `--defer-findings` into its refine round;
   test-first with a foundation story. Eight canonical stories pin the
   order of the executor's stages and git operations
   (`packages/flow/test/Stories.test.ts`). Neither names an internal, so
   both held across every move below. The plan asked for in-process
   characterisation tests of `runEpicStories`; the existing smoke harness
   gave the same net without a production change, at the price that these
   runs do not count toward in-process coverage.
2. **The process is read once.** `runEpicStories` reads `process.env` and
   `process.argv` in its first lines and nowhere else. `EpicSettings`
   (`epicSettingsOf`) holds what the flags and the settings registry give;
   the registry is the decoder. A lint rule (`no-restricted-syntax` over
   the epic-stories shell and the `Stor*` modules) keeps it so.
   `EpicStoriesOptions` gains `environment`, default the process's own.
   **The flags are a table, not an `effect/cli` command.** `parseEpicArgs`
   reads a table of switches and valued flags in one loop, in place of
   fourteen mutable bindings and a branch per flag. The plan moved it to
   `effect/cli`. That module fails an argument it does not know with
   `UnrecognizedOption` and has no pass-through, and these flags are parsed
   in layers that hand what they do not know down a `rest` list
   (`parseStoriesFlags`, `parseEpicArgs`, `resolveFlowInput`, and a fork's
   own layer): a command would refuse exactly the flags the next layer owns.
3. **Review strictness is one value.** `StoryReviewPolicy`
   (`storyReviewPolicyOf`, pure) says where the lenses run, which read a
   story, what sends it back, and what becomes of its leftovers (`defer`,
   `carry`, `revise`). The task loop, the story review, the judge loop and
   the rescue read it. The four flags are gone.
4. **The executor is a facade over its steps.** `Stories.ts` keeps
   `implementStoriesFlow`, re-exports the public names, and holds one
   story's sequence. The rest moved, each module internal (ADR 0050):
   - `StoriesModel`: the schemas, the prompts, the options, the pure helpers;
   - `StoryWorkspace`: a run's paths, gate baselines, findings log, lanes;
   - `StoryIntegration`: worktree, catch-up, perimeter, merge and epic gates;
   - `StoryGates`: a worktree's gates, with the frozen red tests as a `Ref`;
   - `StoryTurns`: seating a story, setting up its worktree, a coder turn
     and the BLOCKED_ON guard around it;
   - `StoryTasks`: a story's task run from red tests to the gates after
     side tasks (ADR 0034), and the evidence check;
   - `StoryReview`: the story review, the judge loop and the rescue;
   - `StoryScheduler`: which stories run when, and the control inbox.
     A step takes what it uses as a typed record and returns its result: the
     review returns the judge's note and what was deferred instead of
     assigning the caller's bindings. No public name changed.
5. **A failure carries a tagged reason.** `StoryFailed.reason` is a union
   of tagged errors (`StorySetupFailed`, `StoryRedPhaseFailed`,
   `StoryGatesRed`, `StoryJudgeNotCleared`, `StoryRescueFailed`,
   `StoryMergeRed`, and `StoryStopped` for a failure read back from a
   recorded outcome), each with the text `reason` used to be as its
   `message`. A caller recovers with `Effect.catchReason("StoryFailed",
"StoryJudgeNotCleared", …)`. `StoryFailed.message` is unchanged,
   `StoryFailed.kind` reads the reason as the report's literal, and
   `StoryOutcome.failure` records it. What is written to disk is unchanged.
   **This breaks a library caller** that reads `reason` as a string or
   builds a `StoryFailed` from one; nothing in this repository did outside
   the executor and the red phase.
6. **The shell splits along its own sections.** `flows/lib/epic-stories.ts`
   keeps the program and re-exports `epic-stories-flags`, `-epics`,
   `-seats`, `-blocked`, `-plan`, `-refine`, `-judge`, `-setup` and
   `-gates`. They are flat files beside it, not a folder, because the build
   ships `flows/lib/*.ts` flat. Inside the program, the landing and the
   deferred round are named steps.
7. **The entry is the flow.** `flows/epic-stories.ts` spells out what a
   story is held to in each of its three modes and lists the run's steps
   where the program starts, then calls `runEpicStories` with those choices
   by name. `view` is unchanged: it prints the source, and the source is
   now worth printing.
8. **A saved copy runs, with no new public surface.** The resolve fallback
   the shell registers for a project flow (ADR 0006) also retries a
   `./lib/<name>` import in the shell's own `flows/lib`. It is registered
   only for a project without its own `@llm4ts/runner`, so the library and
   the flow load one installation. The pack smoke saves
   `llm4ts view epic-stories` into a bare project and runs it. The plan
   moved the fork-facing modules to exported subpaths of `@llm4ts/runner`;
   that would have put a flow's program and a hundred names into a package
   whose rule is to stay thin, to solve what a few lines of resolver solve.

9. **Options have a grouped form.** `storiesOptions` builds the executor's
   options from `workspace`, `checks`, `review`, `judgment`, `tasks` and
   `scheduling`, and the program calls the executor that way. The flat
   `StoriesOptions` stays what `implementStoriesFlow` takes, so no caller
   changes.
10. **Tuning is provided, not threaded.** `StoryTuning` is a
    `Context.Reference` for what a run rarely changes (the fix prompt, the
    stall guard, the review votes, the fixer, the context budget). The
    program provides it around the executor; an option of the same name
    wins.
11. **A side task's worktree is held by a scope.** It is acquired with
    `Effect.acquireRelease`, released when the task merges, hands back,
    fails or is interrupted. A story's own worktree is not: it outlives the
    run on purpose, which is how a rerun resumes.
12. **Commands run through the `ProcessExecutor` service.** The gates,
    the worktree setup, the test gate, the Node preflight and the red
    phase's per-criterion command take the executor the caller provides
    (`EpicUnitContext.processes` for a policy), Node's own otherwise. The
    program no longer reaches for `nodeProcessExecutor` directly.
13. **Coverage is held per set of modules.** `vitest.config.ts` adds
    thresholds for `packages/flow/src/Stor*.ts` and
    `flows/lib/epic-stories-*.ts`, a little under where this left them.

## Consequences

- `Stories.ts` is 530 lines, from 3,138. `implementStory` is 167 lines,
  from about 1,200: it seats the story, sets up the worktree, builds the
  gates, runs the tasks, reviews, and writes what was deferred, each a
  named call. It has no mutable binding left.
- `flows/lib/epic-stories.ts` is the program and its phases.
  `runEpicStories` is 263 lines, from 723: it chooses the run (`chooseRun`),
  resolves the seats, loads the plan, applies retros, chooses the unit
  (`chooseUnit`), resolves the gates, then lands (`landFinishedEpic`) or
  runs the unit (`unitRunner`) and its deferred round (`runDeferredRound`).
  The steps share one record, `EpicProgram`.
- A project with its own `@llm4ts/*` pins still has to copy `flows/lib`
  beside a saved flow: the fallback is not registered there, on purpose.
- The executor's steps take records of a dozen fields. That is the honest
  size of what they share; it is now written down per step.

## Not decided here

Three things the plan asked for are not built. Each was tried or measured,
and each runs into something the plan itself rules out, so each waits for
the owner's word:

- **`effect/cli` for the flags** (plan, phase 1). Two facts, both checked
  against the pinned 4.1.7 source. Its parser fails an argument it does not
  know (`CliError.UnrecognizedOption`) and has no pass-through, while these
  flags are parsed in layers that hand unknown ones down. And running any
  command, or any single `Flag`'s parser, requires `FileSystem | Path |
Terminal | ChildProcessSpawner | Stdio`, which come from
  `@effect/platform-node`: a dependency the shell has and the flows, `flow`
  and `runner` do not. Adopting it means one command that declares every
  layer's flags, a new runtime dependency for every epic flow, and stricter
  integers than `--concurrency` and `--review-rounds` accept today. The
  plan's own bar is "no new flag, stage, prompt or default" and unchanged
  behaviour.
- **Fork-facing modules as exported subpaths** (plan, phase 5, and the
  first of its "Decisions for the owner"). Decision 8 reaches the same end,
  a saved flow that runs, without them. Moving the program into
  `@llm4ts/runner` is still open if a fork should import it by package
  name; it puts one flow's 3,000 lines and about a hundred names into the
  package whose rule is to stay thin.
- **`Context.Service`s for the function-valued options** (plan, phase 4):
  the story gates, the worktree setup, the test gate, the story judge. What
  was replaceable underneath three of them is now a service: the program
  takes the `ProcessExecutor` service for the gates, the setup, the test
  gate and the Node preflight, Node's own when none is provided, in place
  of a global. The options themselves stay options: each is built per unit
  from that unit's plan, state folder and events, so its layer would be
  rebuilt per unit, which is what an option already is, and a service
  beside the option would be a second way to say the same thing.

Also open:

- The repository's `pnpm typecheck` does not run the Effect language
  service's diagnostics, locally or in CI, because nothing patches the
  compiler (`pnpm effect:patch` is not part of install). Patched, it
  reports three errors and 138 warnings, all in tests.
