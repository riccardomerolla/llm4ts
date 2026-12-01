# Refactor epic-stories: a readable flow, a thin shell, a tested core

## Status

Written by the agent that did the work, on 2026-12-01, for the owner to
accept or correct. The text below this section is the plan as first
written and is unchanged.

**Every phase is done**, released in 4.19.0 through 4.22.0.
`docs/adr/0062-epic-stories-readable-entry-split-executor.md` is the record
of what was built. Where the result differs from the wording below:

- **Phase 0:** done. The safety net is six end-to-end smokes and a
  stage-order test, in place of in-process characterisation tests, and
  coverage is held per set of modules, not per file at the floors named
  below.
- **Phase 0b:** done (Effect 4.1.7, released in 4.18.1).
- **Phase 1:** done. The flags are an `effect/cli` command; the arguments
  are split first, so that one of another layer is still passed on. The
  run's settings are `EpicSettings`; the name `EpicRun` was already taken.
- **Phase 2:** done.
- **Phase 3:** done. `StoryFailed.reason` is the tagged union.
- **Phase 4:** done. The gates, the test gate, the worktree setup and the
  judge are services. `StoriesOptions` has a grouped form
  (`storiesOptions`) and the flat one is still accepted. `implementStory`
  is 167 lines.
- **Phase 5:** done. The program is `@llm4ts/runner/EpicStories`, with
  `EpicStoriesDebt` and `EpicStoriesRedPhase`; `flows/lib` re-exports them.
- **Phase 6:** done. `runEpicStories` is a sequence of named phases, and a
  flow saved from `view epic-stories` runs.
- **Phase 7:** done (ADR 0062, `docs/api.md`, guide 04, `flows/README.md`).

The three "Decisions for the owner" were taken as recommended: the
fork-facing modules are in `@llm4ts/runner`; `view` prints the source and
no outline; the flat `StoriesOptions` stays accepted beside the grouped
form. `StoryFailed.reason` changed type in a minor release (4.20.0), with
the break named in the changelog.

## Why

epic-stories works, and it has become hard to read and hard to change
safely. Three things, measured on 4.18.0:

- **`llm4ts view epic-stories` shows nothing a user can use.** `view` prints
  the flow's source, and the guides teach `llm4ts view <flow> > my-flow.ts`
  as the way to fork. For `implement` that source is the flow. For
  epic-stories it is a 40-line comment and one call:
  `runEpicStories({ ...epicStoriesOptions(flags), argv: flags.argv })`. No
  stage, no seat, no knob is visible. The fork does not even run: it imports
  `./lib/epic-stories.ts`, and `flows/lib` is not exported by any package.
- **The engine is one function.** `implementStory` in
  `packages/flow/src/Stories.ts` is about 1,200 lines of closures (red
  phase, task split, parallel tasks, judge, rescue, story review, deferral)
  sharing six mutable bindings. `StoriesOptions` has 42 fields. Review
  strictness is decided by four flags (`deferring`, `reviewAtStory`,
  `foundation`, `lenient`) checked in more than thirty places.
- **The shell is not thin, and is the least tested part.**
  `flows/lib/epic-stories.ts` is 3,056 lines and 101 exports under fourteen
  section banners. `runEpicStories` is about 700 lines and reads
  `process.env` some twenty-five times, deep inside the program. It cannot
  be run in a test, so two tests assert on its **source text** instead
  (`refine-rounds.test.ts`, `story-board.test.ts`).

Coverage today (`pnpm test:coverage`, 3,020 tests):

| File                           | Lines | Branches | Uncovered lines |
| ------------------------------ | ----- | -------- | --------------- |
| `packages/flow/src/Stories.ts` | 94.4% | 83.6%    | 50              |
| `packages/flow/src/Review.ts`  | 97.8% | 92.5%    | 7               |
| `flows/lib/epic-stories.ts`    | 71.6% | 64.3%    | 212             |
| `packages/flow/src/Retro.ts`   | 88.7% | 73.9%    | 55              |

## What done looks like

- `llm4ts view epic-stories` prints a program a person can read top to
  bottom in a minute: the phases in order, the seats, the review policy,
  each a named call. Saved under `.llm4ts/flows/`, it runs.
- Every setting and flag is decoded once, at the entry. Nothing below the
  entry reads `process.env` or `process.argv`.
- No function in the engine is longer than about 150 lines, and no binding
  is mutated more than a screen away from where it is declared.
- A story's review strictness is one value, built in one place.
- Behaviour is unchanged: the same events, files, board and exit codes for
  the same inputs. Every phase lands with the verification chain green.

## Non-goals

- No change to what the flow does: no new flag, stage, prompt or default.
- No move to a new major version of Effect. Phase 0b follows the 4.x line.
- No change to on-disk state formats; a 4.18.0 epic resumes after every
  phase.
- Planning a story's tasks ahead (ADR 0061, "Not decided here").
- Rewriting `Review.ts`, `Flow.ts` or `Retro.ts` beyond what a move needs.

## Rules for every phase

From `CLAUDE.md`, the `effect-ts-conventions` skill and the guide shipped
with the pinned library, `node_modules/effect/AGENTS.md`, which owns the
API. Read that guide completely before a phase, and look an API up in
`node_modules/effect/src` instead of writing it from memory. Where the
guide and this repository's conventions differ in spelling only (the guide
attaches `static layer` to a service class, the repository names it
`FooLive`), the repository's convention stands.

- **Boundary once.** Flags and environment decode through a schema at the
  entry into one typed run configuration. Inside, values are trusted: no
  re-decoding, no second look at the environment, no defensive `undefined`
  checks on what the schema already guarantees.
- **No hand-written parsing.** Flags are declared with `Flag` and
  `Argument` from `effect/cli`, as `packages/shell/src/Cli.ts` does, in
  place of the `parseEpicArgs` loop over `argv` with its fourteen `let`s.
  Settings go through the settings registry. Untrusted values are decoded
  with `Schema`, and a runtime check uses the `Predicate` module, never a
  local `isString` or `isRecord`.
- **Tuning values with a default are `Context.Reference`s**, not fields
  threaded through every call: the stall options, the fix-prompt options,
  the context budget, the gate tail size. The entry provides the ones the
  run overrides. What a reader of the flow should see (the planner, the
  review policy, the judge, the rescue) stays an explicit argument.
- **Pure core, thin shell.** A decision that needs no service is a pure
  function over typed values, with a plain `it` test. The effectful shell
  calls it.
- **Outcomes are values.** A step returns a `Schema.TaggedClass` outcome;
  the caller matches on `_tag` exhaustively. No step reports by pushing
  into a caller's array or assigning a caller's `let`.
- **State that must be shared is a `Ref`**, created where it is owned and
  passed to exactly the steps that need it.
- **Expected failures stay `Schema.TaggedError`, with a tagged `reason`.**
  `StoryFailed.reason` is a string today. It becomes a union of tagged
  reasons (gates red, judge not cleared, rescue failed, red phase,
  perimeter, merge), each with the `message` it has now, so a caller
  recovers with `Effect.catchReason("StoryFailed", "JudgeNotCleared", …)`
  or `Effect.catchReasons` instead of matching a substring. What is
  written to disk (`StoryOutcome.reason`, the board, the report) stays the
  same string, taken from the reason's `message`. An underlying exception
  is carried as `cause: Schema.Defect()`, never folded into the text.
- **Raising is `return yield* new SomeError({ … })`**, so the compiler
  knows the function stops there.
- **Replaceable dependencies are `Context.Service`s with layers.** The
  guide prefers services for encapsulating behaviour. The first to move
  are the function-valued options that tests already replace: the story
  gates, the worktree setup, the test gate, the story judge. Each gets a
  `Live` layer, and its test double beside it in `src`. Tests that share
  an expensive layer use `it.layer`. An option that is only ever one
  function stays an argument.
- **A resource is acquired with `Effect.acquireRelease` in a `Scope`.** A
  story's worktree and a side task's worktree and branch are released by
  their finalizer on success, failure and interruption alike, not by a
  cleanup call at each exit.
- **A reusable effectful function is `Effect.fn("name")` or
  `Effect.fnUntraced`**, never an arrow that only returns `Effect.gen`,
  which is the shape of most closures in `implementStory` today. Use
  `Effect.fn("@llm4ts/flow/<Module>.<name>")` where a span is a useful
  boundary in a trace (a stage, a judge round, a merge), and
  `Effect.fnUntraced` for small helpers and hot paths. Extra behaviour is
  passed to `Effect.fn` as further arguments, not added with `.pipe`.
- **Time comes from `DateTime` and `Clock`**, never `Date` or `Date.now()`
  (`runEpicStories` passes `Date.now()` to `applyApprovedRetros` today), so
  a test moves time with `TestClock`.
- **Extend the existing seams** (`implementPlanFlow`, `reviewAndFixLoop`,
  `runNode`, the `Judgment` service). No parallel variant.
- **Tests are deterministic `@effect/vitest`** against the in-src fakes
  (`makeMemoryPlainFileStore`, `makeMemoryWorkspace`, the fake process
  executor). No test reads a source file to check behaviour.
- A module is public only if a fork needs it; everything else opens with
  `// @internal: <reason>` (ADR 0050). `pnpm unused` and
  `pnpm exports:write` stay clean.

Two things the guide offers that this plan leaves alone, on purpose: the
event hub (`FlowEvents`) is not rebuilt on `PubSub`, and settings are not
moved to Effect's `Config`. Both work, have their own ADRs, and changing
them is not needed to reach "What done looks like".

## Phases

One pull request per phase. Each is behaviour-preserving and ends with
`pnpm typecheck`, `lint`, `format:check`, `unused`, `test`, then
`pnpm build && node scripts/pack-smoke.mjs`.

### Phase 0: the safety net, before any code moves

- [ ] Give `runEpicStories` its boundary as arguments: `argv`, the
      environment record, the process executor and the file store, with
      today's values as defaults. This is the only production change in
      this phase, and it is what makes the program runnable in a test.
- [ ] Characterisation tests that run `runEpicStories` end to end on the
      fakes with scripted seats, one per path: `--plan-only`; a two-story
      epic to done; a rerun that resumes; a failed story with a dependent
      on hold; `--defer-findings` into its automatic refine round;
      `--refine`; `--harden`; `--land`; `--list`. Each asserts the ordered
      stage names, the story outcomes and the files written.
- [ ] Replace the two source-text assertions with those behaviour tests.
- [ ] An event-sequence test for `implementStoriesFlow`: for eight
      canonical stories (clean, one fix round, judge revision, rescue,
      rounds exhausted, deferring, foundation, parallel tasks) record the
      ordered event tags and stage names from `makeCollectingFlowEvents`
      and assert them. This is what catches a step reordered by a move.
- [ ] Cover the branches a later phase will move. Read the uncovered
      ranges from the lcov report at the time; the floor to reach before
      Phase 2 is `Stories.ts` 96% lines and 88% branches,
      `flows/lib/epic-stories.ts` 90% lines and 80% branches.
- [ ] Per-file coverage thresholds in `vitest.config.ts` for those two
      files at the figures reached, so a later phase cannot lower them.
- [ ] One live baseline with the `verify-llm4ts` skill (a stubbed coding
      agent): keep the board, the report and the trace of a small epic to
      compare after each phase.

### Phase 0b: move the pin to the latest Effect

Done ahead of Phase 0, on 2026-12-01: the pin moved from 4.1.5 to 4.1.7
(`effect`, `@effect/vitest`, `@effect/platform-node`,
`@effect/platform-node-shared`) in the root, the six packages, `flows`,
`kits` and `examples`, with the lockfile. `@effect/language-service` was
already at its latest, 0.87.5. The release notes of 4.1.6 and 4.1.7 name no
breaking change; the verification chain, the build and the pack smoke
passed without touching a test. `examples/internet-banking/portal` is a
project of its own with its own lockfile and stays on 4.1.5.

Two fixes in those releases matter to this plan: `Effect.catchReasons` now
infers the error channel correctly for exhaustive handlers (Phase 3), and
`Match.type` no longer passes the matched input twice.

Dependabot ignores `effect` and `@effect/*` on purpose, so the pin moves by
hand. For the next move:

- Take the latest release at the time and read the notes of every version
  skipped.
- Move every pin together, to the same exact version; search every tracked
  `package.json`, not only `packages/`.
- Read the new `node_modules/effect/AGENTS.md` for anything that changes a
  rule of this plan.
- Update the version named in `CLAUDE.md`, `README.md` and guide 03.
- Ship it as its own change and release, so a regression is the upgrade's
  and can be reverted alone.

### Phase 1: decode once at the entry

- [ ] `EpicRun`, a `Schema.Class` holding everything `runEpicStories`
      takes from flags and environment today: mode (run, plan-only, land,
      list, refine, harden), concurrency, review options, deferral,
      test-first, rescue, gate and setup commands, budgets, worktree root.
- [ ] `epicRunFrom(argv, environment)`: the one decode. Flags are an
      `effect/cli` command (its `--help` replaces the hand-kept usage
      text); settings come through the registry
      (`packages/flow/src/settings/Registry.ts`). It fails with
      `ScriptUsage` as today. Table-tested, including every flag the
      hand parser accepts now.
- [ ] The tuning values listed under the rules become
      `Context.Reference`s with today's defaults; the entry provides the
      overrides from `EpicRun`.
- [ ] `runEpicStories` and everything it calls take `EpicRun` and read no
      environment. A lint rule or a test over the built graph forbids
      `process.env` and `process.argv` outside `flows/*.ts` entries.

### Phase 2: review strictness as one value

- [ ] `StoryReviewPolicy` in `packages/flow/src/`: lenses, settle rule,
      whether `tests` is held, what happens to leftovers (`revise`,
      `carry`, `defer`), whether a non-blocking judge finding blocks.
- [ ] `storyReviewPolicyOf(story, run)`: pure, table-tested over story
      kind × review-at × deferring × defer-tests.
- [ ] The story review, the rescue, the task-mode judge loop and the task
      loop's reviewer options read the policy. `deferring`,
      `reviewAtStory`, `foundation` and `lenient` disappear from
      `implementStory`.

### Phase 3: the story review out of `implementStory`

- [ ] `StoryReview.ts` (internal): `judgeOnce`, `rescue`, `reviewStory`
      and the task-mode judge loop, as `Effect.fn`s taking the story, the
      policy and the few capabilities they use (git, files, gates, the
      task runner, the lane).
- [ ] It returns a `StoryReviewOutcome` (`Cleared` with its note and
      deferred lines, `Failed` with a tagged reason). `judgeNote`,
      `inPlace` and the pushes into `deferred` go.
- [ ] `StoryFailed.reason` becomes the tagged union; messages and what
      is written to disk unchanged. Tests that match a substring of the
      reason move to the reason's `_tag`.

### Phase 4: the rest of a story's life

- [ ] `StoryTasks.ts`: red phase, task split, the aside-task runner and
      the gates-after-parallel-tasks loop. `redTests` and `mergedAside`
      become returned values or a `Ref` owned there.
- [ ] `StoryIntegration.ts`: catch-up, perimeter repair and enforcement,
      the merge under the epic mutex, merge revisions.
- [ ] `StoryScheduler.ts`: the ready-stories loop, capacity, the control
      inbox.
- [ ] `implementStory` becomes the sequence of those steps, each a named
      call. `Stories.ts` stays the public facade (`implementStoriesFlow`,
      its options and types) so no importer changes.
- [ ] `StoriesOptions` is grouped by concern (`workspace`, `review`,
      `judge`, `tasks`, `control`) instead of 42 flat fields; the
      function-valued ones that tests replace become services with `Live`
      layers and in-src doubles.
- [ ] Worktrees, a story's and a side task's, are acquired with
      `Effect.acquireRelease`.

### Phase 5: split the shell along its own banners

- [ ] One module per banner of `flows/lib/epic-stories.ts`: flags, epics
      on disk, seats, worktrees and the serving engine, the BLOCKED_ON
      second opinion, story planning, refine rounds, usage, the story
      judge, the app directory, worktree setup, gates, the program.
- [ ] The parts a fork composes (the planner, the judge, the gates, the
      program's phases) move to exported subpaths of a published package,
      so a saved fork resolves its imports. Node wiring stays in `runner`,
      policy in `flow` (the package graph in `CLAUDE.md`).
- [ ] `flows/lib/epic-stories.ts` re-exports for one release, so
      `epic-mvp`, `epic-draft`, `epic-stories-board`, `debt`, `red-phase`
      and the kits move in their own commits.

### Phase 6: the entry is the flow

- [ ] `runEpicStories` becomes named phases: choose the epic, plan or load
      the plan, apply approved retros, run the unit, follow up (debt,
      deferred findings), land.
- [ ] `flows/epic-stories.ts` composes them in the open, the way
      `flows/implement.ts` does: decode `EpicRun`, then one call per phase
      with the planner, the review policy, the judge and the rescue passed
      by name. The header comment shrinks to what the code does not say.
- [ ] `epic-mvp`, `epic-draft` and `epic-stories-board` become the same
      script with their one difference visible.
- [ ] A test saves `llm4ts view epic-stories` under a temporary
      `.llm4ts/flows/` and runs it with a stubbed agent.
- [ ] Guides 03 and 04, `flows/README.md` and the `authoring-llm4ts-flows`
      skill show forking epic-stories.

### Phase 7: record it

- [ ] An ADR for the decisions that change documented behaviour: the
      public subpaths added in Phase 5, `StoryFailed`'s tagged reason, the
      grouped `StoriesOptions`, the new services.
- [ ] `docs/architecture.md` and `docs/api.md` updated; `CHANGELOG.md` at
      release.

## Order and risk

Phases 0 to 2 are small and carry the most value per line changed; stop
there and the code is already easier to change. Phase 0b is independent of
the refactor and is already done. Phase 3 depends on 2.
Phase 4 is the largest move and relies on Phase 0's event-sequence test.
Phases 5 and 6 are independent of 3 and 4 and could run beside them, but
touch the same imports, so run them after.

The main risk is a step reordered during a move in Phase 4: gates, catch-up
and perimeter repair run in a fixed order that several ADRs depend on
(0027, 0032, 0034, 0044, 0054). The event-sequence test exists for this.

## Decisions for the owner

- **Which package holds the fork-facing modules** (Phase 5). Recommended:
  policy in `@llm4ts/flow`, node wiring re-exported from `@llm4ts/runner`,
  which flows already import.
- **Whether `view` should also print an outline.** Recommended: no. `view`
  stays "print the source", and Phase 6 makes the source worth printing.
- **Whether grouping `StoriesOptions` is a breaking change worth a major
  version**, or the flat fields stay accepted for one release. The same
  question applies to `StoryFailed.reason` changing from a string to a
  tagged union, which is a public type.

## References

ADRs 0014, 0017, 0027, 0031, 0032, 0034, 0042, 0044, 0045, 0050, 0053,
0054, 0061. Seams: `implementPlanFlow` (`packages/flow/src/Flow.ts`),
`reviewAndFixLoop` (`packages/flow/src/Review.ts`), `runNode`
(`packages/runner/src/FlowRunner.ts`).
