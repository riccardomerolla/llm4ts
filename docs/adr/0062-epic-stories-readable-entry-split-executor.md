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
   **The flag parser stays hand-written.** The plan moved it to
   `effect/cli`. The flags are parsed in layers that pass what they do not
   know down a `rest` list (`parseStoriesFlags`, `parseEpicArgs`,
   `resolveFlowInput`), and the forks add layers of their own; a strict
   command would refuse exactly the flags the next layer owns.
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
   - `StoryTurns`: a coder turn and the BLOCKED_ON guard around it;
   - `StoryTasks`: side tasks (ADR 0034) and the evidence check;
   - `StoryReview`: the story review, the judge loop and the rescue;
   - `StoryScheduler`: which stories run when, and the control inbox.
     A step takes what it uses as a typed record and returns its result: the
     review returns the judge's note and what was deferred instead of
     assigning the caller's bindings. No public name changed.
5. **A failure says what stopped the story, additively.** `StoryFailed`
   gains an optional `kind` (`setup`, `red-phase`, `gates`, `judge`,
   `rescue`, `merge`) and `StoryOutcome` an optional `failure`. `reason`
   stays the string it was. The plan made `reason` a tagged union for
   `Effect.catchReason`; `reason` is a public field and is written to the
   report, so that change would have broken both for one idiom.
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

## Consequences

- `Stories.ts` is 779 lines, from 3,138. `implementStory` is about 400
  lines, from about 1,200, and has no mutable binding left. The largest
  module is `StoriesModel` at 997 lines, all declarations.
- `flows/lib/epic-stories.ts` is 1,256 lines, from 3,056.
- A project with its own `@llm4ts/*` pins still has to copy `flows/lib`
  beside a saved flow: the fallback is not registered there, on purpose.
- The executor's steps take records of a dozen fields. That is the honest
  size of what they share; it is now written down per step.

## Not decided here

Left from the plan, each because it changes a public type or needs its own
evidence:

- Grouping `StoriesOptions` (42 fields) by concern, and turning its
  function-valued options into `Context.Service`s with layers.
- Tuning values (stall, fix prompt, context budget) as
  `Context.Reference`s.
- Worktrees acquired with `Effect.acquireRelease`.
- Splitting `implementStory` further, and `runEpicStories` into phases a
  fork calls one by one.
- Per-file coverage thresholds for the executor and the shell.
- The repository's `pnpm typecheck` does not run the Effect language
  service's diagnostics, locally or in CI, because nothing patches the
  compiler (`pnpm effect:patch` is not part of install). Patched, it
  reports three errors and 138 warnings, all in tests.
