# Changelog

## 4.29.0

### Changed

- **Effect 4.2.1.** Every `effect` and `@effect/*` pin moves from 4.1.7 to
  4.2.1 (`@effect/platform-node`, `@effect/platform-node-shared`,
  `@effect/vitest`), still exact, peers included. A flow project that
  installs its own `@llm4ts/*` packages must pin `effect` at 4.2.1 too.
  In `llm4ts mcp`, JSON-RPC error responses no longer carry Effect causes.
- `modernize-verify` notices what changed after judging (ADR 0039). A stored
  verdict lists the files it covers, and a program whose code, spec,
  scenarios or `decisions.md` differ from what the judge read is `unknown`,
  with the paths in the report. A small follow-up diff no longer vouches for
  code of the same program that was never judged.
- **Judge programs judged with 4.28.0 once more.** Verdicts stored by that
  version list no files, so `modernize-verify` reads them as `unknown` until
  `modernize-implement` or `modernize-review` has judged those programs again.
- The spec-compliance judge no longer reads the flows' own records under
  `docs/modernization/`, its earlier verdicts among them, so an unchanged
  program is no longer judged again on every run.
- `@llm4ts/flow/ProgramJudge`: `lookupVerdict` replaces `storedStatus`, and
  `storedVerdict` takes the files the verdict covers. `GitToolShape` gains
  `headBlobs` and `resolveCommit`.

### Added

- `LLM4TS_JUDGE_BASE`, set per run: the commit `modernize-implement` and
  `modernize-review` judge from. With the commit before the implementation, a
  target that has already merged can be judged again.

### Fixed

- A provider retry or a context compaction on an omp seat is shown as
  `omp retry` or `omp compaction`; it read `pi retry` and `pi compaction`.
  `statusChunk` takes the harness's name as an optional last argument.
- The README, the install guide, the flow docs, the `--coder` help and two
  skills list `omp` among the coding agents.

## 4.28.0

### Changed

- `modernize-verify` no longer passes on a partial verdict (ADR 0039). Every
  program and rule gets a status, `pass`, `fail`, `truncated`, `unsupported`
  or `unknown`, and only `pass` counts as a pass. The spec-compliance judge's
  status is stored with its verdict under `docs/modernization/gate/`, and
  verify reads it.
- **Judge existing targets again.** Verdicts stored by an earlier version
  have no status and read as `unknown`, so `modernize-verify` fails until
  `modernize-implement` or `modernize-review` has judged the branch again.
  Judging reads the branch diff, so do it before the target branch merges: a
  target that has already merged has no diff left to judge and stays red.
- The rule table of `equivalence.md` uses the new status words instead of
  `proven (…)`, `FAILING` and `UNEXERCISED`. A rule without vectors is still
  listed and still does not fail the run.
- Rules waived by a decision no longer appear as unexercised in the report.

### Added

- `required: captured` on a pack's `## Coverage:` rule: a generated vector
  no longer proves its units. No shipped kit sets it.
- **Omp (Oh My Pi) connector.** `LLM4TS_CODER=omp`, `LLM4TS_REASONER=omp`, a
  roster entry or the runner's `omp` preset runs the `omp` CLI, checked
  against omp 19.8.4. Prompts go over stdin; text, tool calls, token usage,
  retries and compactions are read from `--mode json`; an exhausted quota
  omp relays is a `UsageLimitError`. Effort maps to `--thinking`, and an
  isolated seat adds `--no-extensions --no-skills --no-rules
--no-context-files`.
- A read-only omp seat runs with `--no-tools --tools read,grep,glob` and a
  toolless one with `--no-tools` (ADR 0010, amended). Both need omp 19.2.0 or
  newer and are refused, before the first turn, on anything older, where
  `--no-tools` leaves the user's MCP tools available.
- `makeOmpConnector`, `ompExtraArgs`, `ompReadOnlyTools`, `ompReadOnlyFloor`,
  `ompReadOnlyProblem` and `parseOmpStreamLine` are exported from `@llm4ts/core/providers/OmpConnector`.

## 4.27.0

### Changed

- epic-stories writes tests task by task (ADR 0067). A story's tasks are
  planned first; each task's coder then writes that task's tests in one turn
  and its code in the next, in the same chat. The tests are committed and
  frozen between the two turns, and the whole suite must pass when the task
  is done. Before, all of a story's tests were written and frozen before its
  tasks were planned, and every task was gated on tests that belonged to
  later tasks.
- Nothing reviews a task's tests before its code. The story's code review is
  their first reading: a finding a reviewer or the judge places in one of
  them releases it for the fix turn that answers it, and it is frozen again
  afterwards, keeping every `[story#n]` tag it carried.
- A task whose plan says `Tests: none` writes no tests and runs without the
  test gate; the other gates still run, and the story's gates still run the
  whole suite before the review.

### Added

- `LLM4TS_TEST_FIRST_PER` (`task` by default). `story` is the red phase as
  it was (ADR 0053). A story that already holds story-level red tests
  finishes that way whatever the setting.
- `StoriesOptions.taskTests` and `gatesWithoutTests`, and
  `ImplementPlanOptions.beforeTask`, for a flow of its own.

## 4.26.0

### Added

- **Units for an outer harness** (ADR 0066, first delivery). A coding
  harness that plans its own work (Claude Code, agy, pi) can hand llm4ts
  one small verified change:
  `llm4ts unit --brief brief.json [--answer answer.txt] [--json] [--repo <path>]`.
  A `code` brief gets red tests frozen by hash, coding passes, the gates,
  the review lenses and a judge; a `fix` brief the same without red tests.
  The unit runs in the checkout it is given, makes no worktree and no
  branch, and ends with a typed result at `.llm4ts/units/<id>/result.json`
  and an exit code: 0 accepted, pass or answered, 1 a review's fail,
  2 question, 3 failed, 4 no verdict.
  Accepted, it makes one commit on the branch the checkout had, or none
  with `handBack: dirty`.
- A unit that cannot go on asks: the result carries the question and its
  evidence, and the same brief run with `--answer` resumes where it
  stopped, with its rounds granted again. A unit asks at most three
  questions by default, then fails. `limits.minutes` bounds one process
  and ends as a question. The same id with another brief is refused; with
  the same brief and a final result, the result is returned.
  `llm4ts unit --drop <id>` forgets one.
- Every agent a unit starts carries `LLM4TS_UNIT`, and `llm4ts unit`
  refuses to run under it: a unit cannot launch units.
- **`review` and `explore` units** (ADR 0066, second delivery). A
  `review` brief names one commit or a `from..to` range, never the working
  tree; the review lenses read it on the coder seat and the judge scores
  it. It ends `pass` (exit 0), `fail` on a blocking finding (exit 1), or
  `failed` when the commits do not resolve (exit 3). An `explore` brief
  asks a question; the answer is typed, and each anchor must name a file
  and lines that exist, or the coder is asked again. It ends `answered` or
  `failed`. Both write nothing, take no writer lock, run on read-only
  seats (a harness that cannot enforce read-only is refused), and run
  beside a writing unit.
- **Units over MCP.** With `llm4ts mcp --allow-run`: `start_unit` (a brief,
  a repository id and an optional `path`, accepted only when
  `git worktree list` names it), `start_units` (a list, started one by
  one), `units_wait` (the first of several unit runs to settle) and
  `unit_result`. Writing runs are counted per checkout: two writing units
  in two worktrees of one repository both start. `list_runs` and `costs`
  take `swarm`.
- **`llm4ts setup <harness>`** for claude, codex, agy, pi, opencode and
  gemini: writes the llm4ts MCP server entry where the harness reads it and
  copies the `swarming-with-llm4ts` skill. It shows what it will write
  (`--print` writes nothing), changes nothing when run again, and leaves an
  entry or skill it did not write alone unless `--force`.
- The `swarming-with-llm4ts` skill: split, brief, one worktree per writing
  unit, start, wait, read verdicts, answer questions, next wave; over the
  MCP tools or `llm4ts unit`.
- **The skill is a plugin** (ADR 0066, third delivery). Its folder brings
  the llm4ts MCP server and the skill through each harness's own install:
  Claude Code and Codex add the repository's marketplace and install
  `swarming-with-llm4ts@llm4ts-skills`; agy and opencode install the
  folder from GitHub; Gemini CLI and pi install it from a checkout. The
  plugin's server reads its repositories from `~/.config/llm4ts/mcp.json`.
  `llm4ts setup <harness>` writes nothing to a harness that has the plugin,
  and names an entry or skill it wrote there before for you to remove.
- `ImplementPlanOptions.commit: false` leaves a task's changes uncommitted.

### Changed

- `EpicUnitContext` is `EpicRound`. The red phase reads a
  `RedPhaseSubject` and a `TestBench`; the perimeter reads
  `PerimeterBounds`; `Gates.changeGates` composes a change's gates. The
  epic flows behave as before.

## 4.25.0

### Added

- The epic-stories supervisor watches coder turns that run long (ADR 0065).
  A turn that has run 15 minutes is shown to it with what the coder did and
  said last, the story, the other stories and the story's findings log. It
  lets a turn that is progressing run on, and ends a stuck one and starts it
  again with advice, the coder's work kept in its worktree. A story's turns
  are shown at most three times and restarted at most twice.
  `LLM4TS_SUPERVISOR_SLOW_MINUTES` sets the time; 0 watches no turn.
- `StoriesOptions.slowTurn` and `StorySupervisorShape.onSlowTurn` for a flow
  of its own; a supervisor without `onSlowTurn` is never asked.

## 4.24.1

### Fixed

- `--unfreeze <story>` releases a story's frozen red tests only when the
  story has a task plan to carry the rewrite task (ADR 0064). On a story
  that had not been planned yet it released them with nothing to rewrite
  them; it now releases nothing and says to run the story first.

## 4.24.0

A frozen red test that is itself wrong no longer ends its story (ADR 0064).
From a real epic where a test written with reflection and unused stubs was
frozen, the coder bent production code to pass it, the review rejected
both, and nothing was allowed to change the test.

### Added

- **The supervisor may release a frozen red test.** On a failed story's
  retry it can name a frozen test to rewrite, only when the test itself is
  what is wrong: it reaches its subject by reflection, stubs what it never
  uses, tests the test framework, or forced a hack into production code.
  It gives a task that rewrites the test to check the same outcomes
  directly and one that removes what production code did for the old test.
  Only that story's frozen tests can be released, each must keep naming
  every acceptance criterion it named, and they are frozen again when the
  retry's tasks finish. `LLM4TS_SUPERVISOR_UNFREEZE=off` takes the power
  away: the supervisor then says what a person has to decide, as before.
- **`--unfreeze <story>`.** The same decision made by a person: it releases
  that story's frozen red tests, adds a task to rewrite them, and takes the
  story up again. It is the answer to a supervisor's "needs you" on a
  frozen test.

### Changed

- **The red phase is stricter before it freezes.** The red-tests reviewer
  rejects a test that reaches its subject by reflection where an import
  would do, stubs what it never uses or needs lenient mocking, checks the
  framework, the file system or the source text, or can only pass if
  production code detects it is under test. The tests are read twice: gaps
  still there after the first fix get one more turn. This applies to
  `epic-mvp` too, and costs one more reviewer call on a story whose first
  tests had gaps.
- The supervisor is no longer "tasks and advice only" (ADR 0063, decision
  5). It still cannot change the story plan, split a story, or touch
  another story's files or a review rule.

## 4.23.0

Smaller stories and a supervisor for epic-stories (ADR 0063), from real
runs where a weaker coder kept failing the judge on large stories and one
failed story held the rest of the epic.

### Changed

- **Stories are small by default.** The planner writes one or two
  acceptance criteria per story, one file and its test or one behaviour
  each, and splits anything larger into stories that depend on each other.
  **This changes every new plan:** pass `--story-size normal` (or set
  `LLM4TS_STORY_SIZE=normal`) for stories of up to six criteria, as before.
  An existing `plan.md` is not re-planned.
- A story with more acceptance criteria than its size allows is sent back
  to the planner once, then named for you to split in `plan.md`.

### Added

- **A supervisor over the epic.** When a story fails, a supervisor reads
  its findings against the whole epic (what its dependencies provide, where
  every story stands), adds `Supervisor n` tasks and advice to the story's
  plan, and the story is retried once before its dependents are put on
  hold. When a review round leaves as many findings as the one before, its
  note opens the next fix turn. It adds tasks and advice only: it never
  changes the story plan, a frozen test or a rule, and when a story needs
  one of those it says what you have to decide, on the story's failure
  reason. One retry per story and at most `max(2, stories / 3)` per run.
  On by default for `epic-stories`; `--no-supervisor` or
  `LLM4TS_SUPERVISOR=off` turns it off.
- **The supervisor in the watch view.** `llm4ts watch`, the `--ui tree`
  view and `watch --web` show it once a run has one: what it did last, to
  which story, and its retries against its budget.
- `StorySupervisor`, a service `implementStoriesFlow` reads when a flow
  provides it (`StorySupervisorLive`), and the `SupervisorActed` event.
  `EpicStoriesOptions.supervisor` turns it on for a flow built on
  `runEpicStories`.

### Fixed

- **A rescue can no longer lose a story to a frozen test.** The rescue
  turn is told which red tests are frozen, and one it changed is put back
  as the red phase froze it before the gates run. A story used to fail on
  "frozen red test changed" after a rescue that rewrote one.

## 4.22.1

Two fixes from a live epic-stories run with real agents.

### Fixed

- **The verdict after a rescue is a re-check.** The judge is shown the
  findings the rescue answered and says whether they are closed, as every
  verdict after the first does (ADR 0061). It used to judge the story
  afresh, and could fail a rescued story on findings no round had raised.
- **A story is not held to how its frozen red tests are written.** Under
  test-first (ADR 0053) the red tests cannot be changed once frozen, so a
  judge that marked them down sent the story round after round for
  something no fix turn could close. The judge is now told which test files
  are frozen and to judge the implementation against them.

### Changed

- `specs/pending/epic-stories-refactor.md` moved to `specs/completed/`.

## 4.22.0

The epic-stories refactor is complete (ADR 0062). What a run does is
unchanged.

### Added

- **The executor's replaceable dependencies are services.**
  `StoryGateRunner`, `StoryTestGate`, `StoryWorktreeSetup` and `StoryJudge`
  from `@llm4ts/flow/Stories`, each with a `Live` layer over the function a
  flow has (`StoryGateRunnerLive(run)`, …) and, for the gates and the
  judge, a `Noop`. `implementStoriesFlow` reads a service only for what
  its options leave unset: an option of the same name still wins, and no
  caller changes.
- `gates` may be left out of the options when `StoryGateRunner` is
  provided. A run with no gates at all stops before any story starts.

### Changed

- The epic-stories program provides the gates, the test gate, the worktree
  setup and each unit's judge as layers around the executor, in place of
  options.

## 4.21.0

The last two items of the epic-stories refactor (ADR 0062). What a run does
is unchanged.

### Added

- **`@llm4ts/runner/EpicStories`.** The epic-stories program is a package
  module: `runEpicStories`, `EpicStoriesOptions`, the planner, the judge,
  the gates and the flags, with `@llm4ts/runner/EpicStoriesDebt` and
  `@llm4ts/runner/EpicStoriesRedPhase` beside it. A flow built on it
  imports it by name and passes its own folder as `flowDir`, where
  built-in kits are looked for. `flows/lib/epic-stories.ts`, `debt.ts` and
  `red-phase.ts` re-export them, so nothing that imported those changes.
- A flow saved from `llm4ts view epic-stories` now imports only package
  subpaths and needs nothing beside it.

### Changed

- **The epic-stories flags are an `effect/cli` command.** They are declared
  once and parsed by it. Every flag reads as before, and an argument that
  is not an epic-stories flag is still passed on to the layer below.
- `@llm4ts/runner` depends on `@effect/platform-node` (4.1.7), which the
  command needs to run.

## 4.20.2

### Changed

- The epic-stories program runs its commands (the gates, the worktree
  setup, the test gate, the Node preflight, the red phase's per-criterion
  command) through the `ProcessExecutor` service when one is provided, and
  Node's own executor otherwise (ADR 0062). It used to reach for
  `nodeProcessExecutor` directly. A policy finds the executor on
  `EpicUnitContext.processes`. What a run does is unchanged.

## 4.20.1

### Changed

- `runEpicStories` is a sequence of named phases (ADR 0062): it chooses
  the run, resolves the seats, loads the plan, applies retros, chooses the
  unit, resolves the gates, then lands or runs the unit and its deferred
  round. 263 lines, from 723. What a run does is unchanged.
- `chooseRun` is exported from the epic-stories library: what a run was
  asked to do, settled before any seat is resolved.
- `epic-mvp`, `epic-draft` and `epic-stories-board` pass the environment to
  the program explicitly, as `epic-stories` does.

## 4.20.0

The rest of the epic-stories refactor (ADR 0062). What a run does is
unchanged; one public type changes.

### Changed

- **`StoryFailed.reason` is a tagged error, no longer a string.** It is one
  of `StorySetupFailed`, `StoryRedPhaseFailed`, `StoryGatesRed`,
  `StoryJudgeNotCleared`, `StoryRescueFailed`, `StoryMergeRed` or
  `StoryStopped`, each with the old text as its `message`, so a caller
  recovers with `Effect.catchReason("StoryFailed", "StoryJudgeNotCleared", …)`.
  `StoryFailed.message`, the report and `StoryOutcome.failure` are
  unchanged. **A library caller that read `reason` as a string, or built a
  `StoryFailed` from one, must change:** read `reason.message`, and build
  the reason with `storyFailureReason(kind, text)`. `StoryFailed.kind`,
  added in 4.19.0 as a field, is now read from the reason and is no longer
  passed to `make`.
- `parseEpicArgs` reads a table of flags in one loop. Every flag reads as
  before, and an argument that is not an epic-stories flag is still passed
  on.
- `implementStory` is a sequence of named steps (seat the story, set up
  its worktree, build its gates, run its tasks, review it): 167 lines, from
  about 1,200 before 4.19.0.
- A side task's worktree and branch (ADR 0034) are held by a scope and
  released however the task ends.

### Added

- `storiesOptions`: the executor's options from their grouped form
  (`workspace`, `checks`, `review`, `judgment`, `tasks`, `scheduling`).
  The flat `StoriesOptions` is still what `implementStoriesFlow` takes.
- `StoryTuning`: a `Context.Reference` for the values a run rarely changes
  (fix prompt, stall guard, review votes, fixer, context budget). Provide it
  around `implementStoriesFlow`; an option of the same name wins.
- Contributors: coverage thresholds for the story executor's modules and
  the epic-stories shell's.

## 4.19.0

epic-stories is refactored without changing what it does (ADR 0062): its
entry reads as the flow, its shell reads the process once, and its executor
is a facade over its steps.

### Added

- **`llm4ts view epic-stories` shows the flow.** The entry spells out what
  a story is held to in each of its three modes (the default, `--defer-tests`,
  `--harden`), lists the run's steps in order, and makes the one call that
  starts it. It used to print a comment and a single call.
- **A flow saved from `view` runs.** A built-in that keeps its program in
  `flows/lib`, as epic-stories does, can be saved under `.llm4ts/flows/` and run as it is: the shell resolves
  its `./lib/` imports in its own installation, as it already does
  `@llm4ts/*`. This applies to a project without its own `@llm4ts/runner`;
  one that installs the packages copies `flows/lib` beside its flow.
- **A failed story says what stopped it.** `StoryOutcome.failure` in
  `report.json`, and `StoryFailed.kind`, are one of `setup`, `red-phase`,
  `gates`, `judge`, `rescue`, `merge`. Both are optional and `reason` is
  unchanged.
- `EpicStoriesOptions.environment`: the settings a run reads, default the
  process's own. `epicSettingsOf` gives what the flags and the environment
  set, read once.

### Changed

- **The story executor is split into steps.** `@llm4ts/flow/Stories` keeps
  `implementStoriesFlow` and every public name; the review, judge and
  rescue, the scheduler, a worktree's gates, the merge and the side tasks
  are internal modules. `Stories.ts` is 779 lines, from 3,138.
- **Review strictness is one value.** Where the lenses run, which read a
  story, what sends it back and what becomes of its leftovers are decided
  once per story (`StoryReviewPolicy`) instead of by four flags.
- `flows/lib/epic-stories.ts` splits along its sections into
  `epic-stories-*.ts` and re-exports them; nothing that imports it changes.
- Contributors: six end-to-end smokes run the epic-stories entry against a
  stubbed agent, and eight canonical stories pin the order of the
  executor's stages and git operations. The Temporal interrupt test's
  stand-in no longer races its own signal.

## 4.18.1

### Changed

- **Effect 4.1.7.** Every `effect` and `@effect/*` pin moves from 4.1.5 to
  4.1.7 (`@effect/platform-node`, `@effect/platform-node-shared`,
  `@effect/vitest`), still exact, peers included. A flow project that
  installs its own `@llm4ts/*` packages must pin `effect` at 4.1.7 too.
  Nothing changes for a run.

## 4.18.0

epic-stories reviews a scaffolding story lightly, and a story review closes
the findings it raises (ADR 0061).

### Added

- **Foundation stories.** The planner can mark a story `"kind":
"foundation"` when it scaffolds the project and holds no business logic:
  build files, configuration, CI, folder layout. Such a story has no red
  phase, the judge does not hold it to `tests` or hold its configuration
  files (YAML, JSON, XML, properties) to the house rules for source code,
  only the correctness lens reads it, and only a Critical finding sends it
  back for another round. Its gates are unchanged. Add or remove the field
  in `plan.md` to correct the planner. A plan written earlier restarts no
  story.

### Changed

- **The story judge re-checks its own findings.** From its second verdict
  in a story review it is shown what it found before, and marks a dimension
  down only for a finding still present or a problem the fix introduced. It
  used to judge the whole diff afresh every round.
- **Findings left open when the review rounds run out get fixed.** With the
  judge cleared and Critical or Warning lens findings still open, they
  become one last `Revision n` task on the story's plan, run by the task
  loop on the story's gates. The story then merges; that revision is not
  reviewed again, and `<id>.findings.md` says so. They used to be logged as
  `carried` and left. Info findings are still only carried, and a run with
  `--defer-findings` is unchanged.

## 4.17.0

The Antigravity (`agy`) connector, checked against agy 1.5.17 with real
turns. The capability docs and ADRs 0005 and 0010 carry the evidence.

### Fixed

- **agy replies keep their line breaks.** A streamed reply came back with
  its lines joined end to end, so a plan, a list or a code block from an agy
  seat reached the flow as one line. Every flow reads a seat as a stream.
- **An exhausted agy quota is typed, with its reset time.** agy says
  "Individual quota reached … Resets in 3h39m18s", which no rule matched,
  and the streaming path typed nothing at all. It is now a `UsageLimitError`
  with `resetAt`, so a roster parks the executor until then (ADR 0019); a
  reset within two minutes is a `RateLimitError`.
- **A read-only agy seat answers the question.** It ran under `--mode plan`,
  which removes no tool and turns the task into a planning workflow: a
  judge asked for JSON wrote a plan and asked for approval. It now passes
  session deny rules for shell commands and file writes, and drops a
  coder's `mode` and `dangerously-skip-permissions` flags. The grade stays
  `advisory`.
- **An agy coder can run commands.** The `antigravity` preset no longer sets
  `mode: accept-edits`, under which a headless agy denies every shell
  command and ends the turn with an empty reply. Such a turn now fails,
  typed, naming what was denied.

### Changed

- The agy connector reads `--output-format stream-json`: token usage per
  turn (`usageReporting` is now `true`, so the seat is measured, not
  estimated), tool calls as they start and end, and the model that served
  the turn.
- The prompt goes to agy on stdin, not in its arguments: a long prompt meets
  no argument-size limit and does not show in the process list.
  `buildAntigravityArgv` still builds the one-shot `--print` command.
- A CLI whose version probe exits non-zero is `Unhealthy` for every
  connector on the `versionProbe` seam; only a failure to start it was
  before. agy uses that seam now.
- `effort` on an agy seat is still ignored, on purpose: agy names the
  effort in the model id and fails a turn whose `--effort` disagrees with
  it.

## 4.16.0

### Added

- **`@llm4ts/temporal`** (ADR 0060), a sixth package, not published to npm
  yet. It runs a flow as a Temporal activity by starting the installed
  `llm4ts` bin, so the run keeps the writer lock and the exit code of a run
  from a terminal. The `flowRun` workflow takes `retryStory` and `skipStory`
  signals, which reach a live epic through its control inbox.
- A retry finds the run an earlier attempt left: it returns one that
  completed, waits for one that is still alive, and resumes one that was
  cut off. Run ids are derived from the workflow, the activity and the
  attempt.
- A cancelled workflow closes after its run and the processes below it are
  gone. Against a dev server it closed 4.5 s after the request.
- Failures are typed (`InvalidRequest`, `FlowFailed`, `TaskCutOff`,
  `CheckoutBusy`, `RunCutOff`, `LaunchFailed`); the first three are never
  retried, and attempts end at four by default.
- A workflow names a flow and tunes it; what the worker executes stays in
  the worker's environment. The input takes a plain flow name, no
  `llm4ts run` flags, and only settings whose value is one of a fixed list
  of words, plus a `LLM4TS_CHILD_ENV_DROP` that adds to the worker's. A
  worker accepts more with `acceptSettings`; secrets are never accepted.
- A trace's `RunEnded` line carries `error`, the tag of the failure a failed
  run ended with.

### Changed

- A task cut off three times (ADR 0056) fails with `TaskCutOff`, a tag of
  its own, where it failed with `Aborted`. The message is the same.

## 4.15.0

### Added

- **`LLM4TS_CHILD_ENV_DROP`** (ADR 0059): variables withheld from every
  process a run starts (coding agents, gates, setup commands). Names
  separated by commas, with `*` as a wildcard: `TEMPORAL_*,AWS_*`. Unset,
  children inherit everything but `LLM4TS_*`, as before. A variable the run
  sets for a child itself still reaches it.

## 4.14.0

### Added

- **A control inbox for running epics** (ADR 0057). `llm4ts inbox retry
<story>` runs a story that failed in the live run again and frees the
  stories held behind it; `llm4ts inbox skip <story> --reason …` leaves a
  story out, interrupting it if it runs, and its dependents wait. `llm4ts
inbox` lists pending and answered commands. The operator server gains
  `story_retry` and `story_skip` under `--allow-run` and the read-only
  `control_list`.
- Commands are lines in
  `~/.local/state/llm4ts/control/<checkout>/<epic>.jsonl`, outside the
  checkout. The story scheduler reads the log every two seconds and answers
  each command with a receipt: applied, refused with a reason, or expired.
  A command is for the run live when it is written; a run expires what it
  finds at its start and what it leaves at its end.
- `ControlApplied` and `ControlRefused` events, printed on the terminal and
  returned by `run_wait`. `StoryStatusChanged` carries the reason a story
  failed, waits or was skipped.
- A story's outcome can be `skipped`. An epic that ends with a skipped story
  is not finished: its run ends with `EpicUnfinished`, as for a failed one.

## 4.13.0

### Changed

- **One writing run per checkout, held by the flow** (ADR 0058). A
  flow takes a lock file under `~/.local/state/llm4ts/locks/` before it
  writes anything, so a second writing run on the same checkout fails with
  `CheckoutBusy`, naming the run that holds it, whether it was started from
  a terminal, by the operator server or by another process. A lock whose
  run is gone still holds while a process that run started is alive.
  `epic-retro` and `chief` take no lock; `LLM4TS_WRITER_LOCK=off` turns it
  off, and the operator sets that under `--parallel-runs` above 1.
- **A turn's processes end with the turn.** Coding agents, gates and setup
  commands each run in their own process group, and ending one ends what it
  started. A subprocess a coder left running no longer writes into the
  checkout after a stop. Children have no controlling terminal.

- **A red epic fails its run** (ADR 0058). `epic-stories`,
  `epic-stories-board`, `epic-mvp` and `epic-draft` exit 1 with
  `EpicUnfinished`, and the trace ends `failed`, when a run leaves stories
  failed or waiting. The board, the report and the retro hint are written
  first. Such a run used to exit 0 and end `completed`.

### Fixed

- Two operator servers, or `llm4ts run` beside a supervised run, could both
  write one repository and commit every plan task twice; the cut-off journal
  (ADR 0056) then counted the live run as cut off.

## 4.12.0

### Added

- **A task cut off by a dead process is resumed knowingly** (ADR 0056). A
  plan now keeps a small journal beside its file,
  `<plan>.attempts.json`. When the flow's process dies while a task runs
  (a crash, a kill, the machine going down), the next run tells the coder
  that an earlier run may have partially run and to start from the
  uncommitted changes in the working tree. Stopping a flow with Ctrl-C, a
  red gate or a failed review does not count.
- **A task cut off three times is not started again.** The plan fails with
  a message naming the task and the journal file; delete the file to run
  the task once more. `makePlanStore(files, { cutOffLimit })` changes the
  limit.
- Flow authors: the task body passed to `implementTaskLoop` and
  `implementTaskGraph` receives a third argument, `TaskAttempt`
  (`{ cutOff }`), and `AsideRequest` carries it as `attempt`.

## 4.11.5

### Changed

- **Windows is not supported**, and the README and the install guide now
  say so: run llm4ts on macOS or Linux, or under WSL. Nothing tests the
  Windows launch code, and there a prompt carrying repository or issue text
  is not safe to hand to an agent's `.cmd` shim.
- Contributors: CI runs on Node 22 and Node 24.

## 4.11.4

### Changed

- **Node 22.6 or newer.** Every package's `engines` said `node >=22`, but
  flows run with `--experimental-strip-types`, which Node 22.0 to 22.5
  reject. The floor now says 22.6.0, as do the README and the install guide.
- **Captured process output is bounded.** A process run in captured mode
  (gates, non-streaming agent calls) keeps the first 200,000 lines of stdout
  and the last 10,000 of stderr, and marks any cut, instead of holding all
  of a runaway CLI's output in memory.
- Contributors: `pnpm test:coverage` now counts `flows/` and `kits/` and
  fails below 88% lines, 87% statements, 85% functions and 77% branches. A
  test holds the read-only seat check's assumption that every connector
  resolves synchronously.
- Contributors: the Release workflow runs every check in a read-only job and
  publishes from a separate one, pins npm and every action to an exact
  version, and passes the version through the environment. CI is read-only
  and enforces the coverage thresholds. Dependabot keeps the actions and the
  dev tools current (PR #91).

## 4.11.3

### Changed

- Contributors: the repository lints with ESLint 10.15 and `@eslint/js`
  10.0.1 (PR #89). The lint scripts pass `-c eslint.config.mjs`, since
  ESLint 10 would otherwise pick up the starter templates' own configs. The
  portal example follows. The published packages are unchanged by it.

## 4.11.2

### Changed

- Contributors: the tests run on vitest 5.1.1 with `@vitest/coverage-v8`
  5.1.1, the range `@effect/vitest` supports (PR #88). The portal example
  follows. The published packages are unchanged by it.

## 4.11.1

### Changed

- **Effect 4.1.5.** Every `effect` and `@effect/*` pin moves from 4.1.4 to
  4.1.5 (`@effect/platform-node`, `@effect/platform-node-shared`,
  `@effect/vitest`), still exact, peers included. A flow project that
  installs its own `@llm4ts/*` packages must pin `effect` at 4.1.5 too.
  Nothing changes for a run.
- Contributors: the repository builds with TypeScript 6.0.3,
  typescript-eslint 8.73, prettier 3.10, tsx 4.23, esbuild 0.28 and
  geist 1.9 (PR #87). The published packages are unchanged by it.

## 4.11.0

### Added

- **A story gets one rescue before it fails** (ADR 0054). In `epic-stories`,
  when a story's last round still leaves its gates red or its judge not
  cleared, the judge's agent takes the coder's seat for one turn. It runs
  with write access, in the story's worktree, on every open finding. Its
  work is committed as `<story>: rescue`, then the gates must be green and
  the judge gives one more verdict. Cleared, the story merges and the epic
  moves on; otherwise it fails as before, saying the rescue did not clear it.
  - Without a roster, the rescuer is `LLM4TS_REASONER` with its reasoning
    model and flags.
  - With a roster, it is an executor listed as both `judge` and `coder`,
    away from the story's coder, and the next verdict avoids it. An executor
    listed as a judge alone is never given write access; a roster with no
    executor listed for both has no rescue.
  - It is on by default; `--no-rescue` or `LLM4TS_RESCUE=off` turns it off.
  - Library: `FlowRunnerOptions.rescuer`, `FlowContextShape.rescuer`,
    `StoriesOptions.rescue`, `RosterSeatOptions.seatAs` and `onLease`, and
    `rescuePrompt` in `@llm4ts/flow/Stories`.

## 4.10.0

### Changed

- **`epic-stories` is test-first by default** (ADR 0053). Before a story's
  tasks are planned, its coder writes tests for each acceptance criterion
  (tagged `[story#n]` in the test name), a reviewer reads them, and the test
  gate must fail. The executor then commits the tests as `<story>: red tests`
  and freezes them, so the implementation cannot change them. The task
  planner is told the tests exist and plans the production code that makes
  them pass. Per-test evidence (`LLM4TS_TEST_REPORT` or `LLM4TS_TEST_ONE`)
  proves each criterion red instead of the whole suite. A test green too
  early, or a criterion no test names, is noted; a red phase that writes no
  test fails the story. Stories with no acceptance criteria, `testsDeferred`
  or `testsChange` skip it, as do stories already in flight and runs under
  `--defer-tests` or `--harden`. `--no-test-first` or
  `LLM4TS_TEST_FIRST=off` turns it off. It costs one more coder conversation,
  one review and one test-gate run per story.
- **No more "write all the tests" story.** The `epic-stories` planner is told
  that each story writes the tests of its own behaviour and the composition
  story tests only its wiring. A story that owns nothing but test files
  (and is not a `testsChange` migration) makes it plan once more; if the
  plan still has one, the run names it so you can fold it in before running.
- The red phase moved from `flows/lib/epic-mvp.ts` to
  `flows/lib/red-phase.ts`; epic-mvp behaves as before.

## 4.9.0

### Added

- **`llm4ts chat --space <space>`: a Chief of Staff in Google Chat** (ADR
  0052, [guide](docs/google-chat.md)). Run in a repository, it binds that
  repository to one space until Ctrl-C. A message starting with `/bot`
  (`--trigger`) from you, or from an id you `--allow`, gets a reply in its
  thread: an answer about the repository's runs, a run of an allowed flow
  started (`--flows`, default `implement`), a run stopped, or a decline.
  Runs it started post their plan, task progress and ending line (outcome,
  duration, cost, branch, commits), at most one line per run per 30
  seconds. `--observe` reads and decides but posts and starts nothing.
  Messages go through the `gws` CLI (0.22.5 up to 0.23.0) and its login;
  llm4ts passes no credential. Each decision runs as the new read-only
  `chief` flow, so it is traced and costed; it runs on the reasoner CLI
  (`LLM4TS_REASONER`), toolless and never on a roster seat, and the verb
  refuses to start unless that CLI enforces read-only. State lives in `.llm4ts/chat/<space-id>/`. Not yet checked
  against a real Workspace space.
- **Settings `LLM4TS_CHAT_SPACE` and `LLM4TS_CHAT_TRIGGER`**, for the
  project's `config.env`; a flag wins.
- **`@llm4ts/flow/GoogleChatTool`** (list and create Chat messages through
  `gws`), **`@llm4ts/flow/ChiefAction`** (the typed decision), and
  `plainProgressLine` in `@llm4ts/runner/RunSummary`.

### Changed

- **`GitToolShape` gains the required member `commitsAhead(base)`** (the
  commit count for the chat's ending line). An implementation of the shape
  outside llm4ts must add it.

## 4.8.0

### Changed

- **Effect 4.1.4.** Every `effect` and `@effect/*` pin moves from 4.0.0 to
  4.1.4 (`@effect/platform-node`, `@effect/platform-node-shared`,
  `@effect/vitest`), still exact, peers included; `@effect/language-service`
  goes to 0.87.5. A flow project that installs its own `@llm4ts/*` packages
  must pin `effect` at 4.1.4 too. Nothing changes for a run.

## 4.7.1

### Fixed

- **`llm4ts watch --web` fits the window.** The page was 1440px wide at any
  size, so a laptop window (a 14" MacBook, say) scrolled both ways. It now
  fits the width: the cards reflow, the graph zooms to its card (on a
  phone it scrolls inside the card instead), the graph no longer reserves
  560px for three stories, and a long log or tail is capped to the window's
  height. Phones get a proper viewport.

## 4.7.0

### Added

- **`llm4ts watch --web --port <n> --host <address>`**: listen on a chosen
  port (0 for a free one, the default) and address (default `127.0.0.1`).
  Both need `--web`. Bound to `0.0.0.0` or `::`, the page answers on any IP
  address of the machine, and `watch` warns that anyone who can reach the
  port sees the run; a host name it was not given still gets 403, so DNS
  rebinding stays shut out. A port in use or an address the machine lacks
  fails before serving, saying which (exit 1).

## 4.6.0

### Added

- **`llm4ts watch --web`: arrow keys select an executor** in the executors
  view, as in the terminal tree: down and right move forward, up and left
  back, stopping at the ends, and the first press picks the first executor.
  The selection is the tail's target. In that view the arrows no longer step
  a replay; in the graph and the boards `←` and `→` still do.

## 4.5.0

### Added

- **`llm4ts watch --web`: expand, full log and transcript tail** (ADR 0051).
  `enter` (or the detail card's button) expands the selected story to every
  open stage and its last 20 tool calls; `l` shows the whole event log up
  to the frame on screen, scrollable in its card, with later events still
  dimmed in a replay; `t` shows the selection's transcript in the detail
  card, a story's or, in the executors view, the clicked executor's, and
  `r` cycles all, coder, reviewer and judge. Escape closes. A new
  `GET /api/transcript` answers with `watch --tail`'s own lines, only for a
  story or executor of the run, cut at the step on screen in a replay.
  Executor cards are now selectable.

## 4.4.0

### Added

- **`llm4ts watch --web`: the executors and boards views** (ADR 0051,
  ADR 0033). The flow card's toggles, and `e` and `b` as in the terminal
  tree, switch between the graph, one card per executor (its leases, and
  idle, busy or out with the roster's reason) and the boards: the epic's
  stories in five columns, a running card with its clone and a `done/total`
  bar, and the selected story's tasks as todo, doing, review and done.
  Clicking a story card selects it. `?view=executors` or `?view=boards`
  opens on a view, and switching keeps the URL in step. Frames carry each
  executor's leases and exclusion reason and each story's clone and tasks;
  `@llm4ts/runner/AgentTree` exports `cloneLabel` and `taskColumnOf`, which
  the terminal's boards now use too.

## 4.3.0

### Added

- **`llm4ts watch --web`: the agent tree in a browser** (ADR 0051). Opt-in:
  without `--web`, `watch` is unchanged. It takes the trace, `--repo`,
  `--epic`, `--replay` and `--speed` (`--tail` is refused), serves a page on
  `127.0.0.1` and a free port, and prints the URL; Ctrl-C prints `detached`.
  Live runs follow the trace every 500ms; a replay plays at ×1, ×10 or ×50
  with step, scrub and `?seq=N` to open at a trace line. The server folds the
  trace with the terminal tree's own `reduceTree`; the page only draws the
  frames, which it decodes through the same schema the server encodes with.
  The page loads nothing from the network (Geist fonts ship with the shell),
  carries a strict Content-Security-Policy, and the server refuses any
  `Host` other than the loopback names of its port. The executors and boards
  views, the transcript tail, the expanded lane and the full log are drawn
  but not wired yet.
- `@llm4ts/runner/Format`: `formatCount`, `clock`, `elapsed` and `dollars`,
  shared by the terminal tree and the page. `@llm4ts/runner/Terminal` still
  exports `formatCount`.

### Changed

- Elapsed times past an hour read `1h02m` in the agent tree, where they
  read `62m00s`.
- `pnpm build` also bundles the page (esbuild) and copies its fonts; both
  are generated, not committed.

## 4.2.0

### Fixed

- **A roster run times and transcribes the flow's own judgment seat.** With
  a roster in force and a judgment seat the flow names
  (`LLM4TS_JUDGMENT_PROVIDER`), calls on `context.judge` (the `epic-retro`
  seat, among others) left no `Timed` line in the trace, no row in
  `llm4ts profile` and no transcript entry. They now do, labelled
  `judgment` as in a plain run.
- **`LLM4TS_GEMINI_BRIDGE` follows the seats that run.** Under a roster the
  bridge started only when the flow's own seats named pi, and those seats do
  not run: a roster with a pi executor and a flow coder of claude left pi
  without the bridge model, and a pi flow coder with a roster of no pi
  started a bridge nothing used, or failed the run when pi's `models.json`
  offered no bridge model. The bridge now starts when a roster executor is
  pi, or, without a roster, when the flow's coder, reasoning, reviewer or
  judgment seat is.

### Changed

- The plain and roster paths of the runner now offer every seat through one
  decorator (timing and transcript), so the two cannot drift apart again.
  Nothing else changes for a user.

## 4.1.0

### Breaking

A library break in a minor, decided for the copilot connector alone.

- **The copilot connector is removed**: the subpath
  `@llm4ts/core/providers/CopilotConnector` (`makeCopilotConnector`,
  `buildCopilotArgv`), `ConnectorIds.Copilot`, the `Copilot` row of
  `connectorTable` and the `"copilot"` connector id. The registry now
  refuses that id with `Unknown connector: copilot`. No CLI path could
  select it: its table row offered no coder name, so `LLM4TS_CODER`,
  `LLM4TS_REASONER` and a roster `harness` never reached it, and only a
  library caller building a `CliConnectorConfig` by hand could run it. No
  replacement.

### Fixed

- **The flow help names every credential variable `doctor` checks.** It
  listed only the first variable of each API provider (`OPENAI_API_KEY`,
  `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`); it now reads `credentialVariables`
  from the connector table, so `GOOGLE_API_KEY` appears as well.
- **`JsProvider` accepts every name `LLM4TS_PROVIDER` reads.** The
  `@llm4ts/js` client took the seven offered names; it now also takes the
  aliases `apiPresetFor` already read (`gemini-api`, `lmstudio`, `mlxlm`,
  `mlx`), listed after the offered ones, so `JsProvider.literals` keeps its
  first seven entries in their order. Both read `apiProviderNames`.
- **`toLlmConfig` reads the provider from the connector's row.** An
  `ApiConnectorConfig` carrying the `gemini-cli` id now gives
  `provider: "GeminiCli"`, the provider its row serves, instead of
  `"OpenAI"`. An id whose row has no provider (`opencode` and the other CLI
  connectors) and an id the table does not name still read as `"OpenAI"`.
  No flow is affected: the registry builds an API connector only for an API
  connector's id.

### Changed

- **`LLM4TS_CODER_MODEL` and `LLM4TS_REASONING_MODEL` now apply to every
  flow.** Before, only the epic flows, `local` and `sdd` read them, so
  `llm4ts config set LLM4TS_CODER_MODEL=…` changed nothing for `implement`
  and sixteen other flow families. The runner now puts them on every flow's
  seats, a flow script of your own included. A model the flow sets in code
  still wins (`local` and `sdd` keep their defaults), and with a roster in
  force the roster's executors still name their own.
- **`LLM4TS_CODER_FLAGS` and `LLM4TS_REASONING_FLAGS` now apply to every
  flow**, in the same `key=value; key=value` form; before, only the epic
  flows read them. A flag the flow sets in code keeps its value; a flag the
  preset sets is replaced, as in the epic flows.
- **A reasoning, reviewer or judge seat that runs the coder's agent takes
  the coder's model** when `LLM4TS_REASONING_MODEL` is unset. `implement`
  with only `LLM4TS_CODER_MODEL` set now plans and reviews on that model
  too, instead of on the agent's default; so does `sdd` with `LLM4TS_CODER`
  named, and an epic run with `LLM4TS_REASONER` naming the coder's agent.
  The coder's flags stay on the coder: a read-only seat never takes them.

## 4.0.0

### Breaking

A removal release, phase 2 of the 2026-11-09 architecture review. Each
removed name or subpath says what replaces it; where none is named, nothing
does.

- **`coderFromEnv` is removed** from `@llm4ts/runner` and
  `@llm4ts/runner/Connectors`, as 3.4.0 said. Use
  `coderFromEnvironment(environment?, fallback?)`. It takes the same
  environment argument but is not a drop-in: it returns an
  `Effect<CliConnectorConfig, ScriptUsage>` instead of a plain
  `CliConnectorConfig`, so a caller `yield*`s it, and an unknown
  `LLM4TS_CODER` fails with `ScriptUsage` instead of running claude. The
  sibling project nightcall calls `coderFromEnv` (`src/Engineer.ts`,
  `src/Stages.ts`) and must switch to `coderFromEnvironment` before it moves
  to 4.x.
- **`awaitConsumed` is removed** from `@llm4ts/flow/FlowEvents`. Count with
  `hub.consume(name, handle)` and wait with `hub.drained(timeout?)` or the
  returned consumer's `caughtUp(timeout?)`.
- **`reasonerFromEnvironment` and `storyCoderFromEnvironment` are removed
  from the epic flows' library** (`flows/lib/epic-stories.ts`). Use
  `reasonerFromEnvironment` from `@llm4ts/runner/Connectors`, and
  `coderFromEnvironment(environment, pi)` for a coder seat that defaults to
  pi.
- **The agent session seam is removed**: `@llm4ts/core/AgentSession` and
  `@llm4ts/core/providers/ClaudeAgentSession` (`openClaudeAgentSession`,
  `claudeSessionArgv`, `claudeUserMessageJson`, `parseClaudeSessionLine`).
  No replacement. Delegation is not planned for 4.x, and ADR 0035 is
  superseded.
- **`@llm4ts/flow/Classified` and the `Declassified` event are removed**:
  the `Classified` class, the `Declassified` member of `FlowEvent`, its
  `FlowEventsValues.Declassified` constructor, its lane and its
  presentation entry. No replacement. Nothing published the event.
- **`@llm4ts/flow/Mermaid` is removed** (`renderMermaid`,
  `renderMermaidTrace`, `mermaidDocument`, `mermaidLiveUrl`). No
  replacement. The code graph's `renderGraphMermaid` in
  `@llm4ts/flow/GraphRender` stays.
- **`@llm4ts/runner/McpStdio` is removed** (`runMcpStdio`,
  `mcpStdioResponses`). No replacement. `handleMcpLine` in
  `@llm4ts/flow/McpServer` stays.
- **`"OpenCode"` is no longer an `LlmProvider`.** It was left over from the
  HTTP provider removed in 3.0.0. An `LlmConfig` with `provider: "OpenCode"`
  no longer decodes, `defaultBaseUrl("OpenCode")` and
  `providerConnectorId("OpenCode")` no longer compile, and the `opencode`
  row of `connectorTable` has no provider and no default base URL, so
  `connectorProvider` and `connectorDefaultBaseUrl` return `undefined` for
  it. No replacement. The `opencode` CLI connector is unchanged: it is
  keyed by its table name, `OpenCode`, which stays.
- **`reviewFingerprint` is removed** from `@llm4ts/runner` and
  `@llm4ts/runner/ReviewFingerprint`. Use `fingerprintOf([...parts])` from
  `@llm4ts/flow/ReviewCache`: it takes an array, not variadic parts, and
  hashes differently. `judgeAllPrograms` loses its `fingerprint` option and
  keys its verdict cache with `fingerprintOf` itself. Persisted review
  caches (modernize-implement, modernize-review, modernize-extract,
  modernize-bench, the j2ee kit's convert) are re-evaluated once on the
  first 4.0.0 run.
- **Pass-through re-exports are removed.** Import each name from its home
  module:
  - `publishUsage`, `structuredAndPublish`: from `@llm4ts/flow/Usage`, not
    `@llm4ts/flow/Flow`.
  - everything `@llm4ts/flow/Gates` re-exported (`GateBaseline`,
    `baselineKey`, `ensureBaseline`, `triageGates`, `normalizeGateOutput`
    and the rest of the pure gate triage): from `@llm4ts/flow/GateTriage`.
  - `Reviewer`, `parseReviewer`: from `@llm4ts/flow/Reviewer`, not
    `@llm4ts/flow/Pack`.
  - `ToolGrade`: from `@llm4ts/flow/Roundtable`, not
    `@llm4ts/flow/Taskforce`.
  - `JoinMatch`: from `@llm4ts/flow/GraphRules`, not `@llm4ts/flow/Survey`.
  - the `Evaluator` type: from `@llm4ts/core/eval/Eval`, not
    `@llm4ts/core/eval/Evaluator`.
  - `Verbosity`: from `@llm4ts/runner/EventPresentation`, not
    `@llm4ts/runner/Terminal`.

  The sibling project nightcall imports none of these names.

- **The offline readers move from the runner to the shell.**
  `@llm4ts/runner/Costs`, `@llm4ts/runner/Profile`, `@llm4ts/runner/Watch`,
  `@llm4ts/runner/RunReaders` and `@llm4ts/runner/StoryReaders` are removed.
  The five modules now live in `@llm4ts/shell` as an internal part of the
  `llm4ts` CLI, with no subpath export. `llm4ts costs`, `llm4ts profile`,
  `llm4ts watch` and the `llm4ts mcp` operator's run and story tools behave
  as before. No library replacement; their spans are now named
  `@llm4ts/shell/…`. The sibling projects nightcall and dunder-mifflin
  import none of the five.
- `pnpm unused` also fails when a package's source or tests import a package
  above it in `core → flow → runner → {js, shell}`, so the runner cannot
  import the shell (ADR 0006).
- **The public surface is decided in the sources (ADR 0050).** A module whose
  first line is `// @internal: <reason>` has no subpath; `pnpm unused`
  derives every `exports` map and fails on drift, on an outside import of an
  internal module and on `export *` (`pnpm exports:write` rewrites the maps).
  35 subpaths are removed:
  - `@llm4ts/core/UsageLimits`: no replacement; internal.
  - `@llm4ts/flow/ReviewModel`: import `ReviewIssue`, `ReviewResult`,
    `Severity` and `reviewPrompt` from `@llm4ts/flow/Review`.
  - `@llm4ts/flow/CapabilityGuard`, `CarriedNotes`, `Evidence`,
    `JudgmentDataset`, `JudgmentEval`, `OracleGuard`, `Recheck`: no
    replacement; internal.
  - `@llm4ts/runner/NodeHttpClient`, `NodeGeminiCliExecutor`,
    `NodeGeminiModelBridge`, `Otel`: no replacement; `runNode` wires them.
  - `@llm4ts/runner/Package`, `WindowsCommand`: no replacement; internal.
  - every `@llm4ts/shell` subpath (`Cli`, `CoderChoice`, `Config`,
    `ConfigCommand`, `ConfigEdit`, `ConfigTrust`, `FlowCatalog`,
    `FlowLaunch`, `FlowProcess`, `Menu`, `OperatorActTools`,
    `OperatorConfig`, `OperatorNode`, `OperatorRuns`, `OperatorServer`,
    `OperatorTools`, `Package`, `Refine`, `RunSupervisor`, `ShellErrors`):
    the package is the `llm4ts` bin; run the CLI instead.

  The sibling projects nightcall and dunder-mifflin import none of the 35.

- **An unreadable `LLM4TS_*` value in the environment stops the launch.**
  Up to 3.4.0, `LLM4TS_JUDGE_ROUNDS=abc` or `LLM4TS_FAIL_FAST=maybe` printed
  a warning under `llm4ts run` and counted as unset, so the run went on at
  the default; a flow started without the shell did not even warn. Now
  `llm4ts run` (and `refine`, the menu and the MCP operator's `start`) exits
  with code 2 before the flow starts, and a flow started without the shell
  refuses in `runFlowMain` (exit code 1) and in `runNode` (`ScriptUsage`)
  before its run starts:

  ```text
  the environment: LLM4TS_JUDGE_ROUNDS must be a positive integer; fix or unset it
  ```

  The message names the setting and its grammar, never the value. Fix the
  value or unset the variable; `llm4ts config show` lists it with where it
  comes from. A flow now also refuses an unknown name for a seat it does not
  run (`LLM4TS_REASONER=codx` under `implement`). `settingValue` itself still
  reads an unreadable value as unset for a library caller outside the
  runner; `unreadableEnvironment` in `@llm4ts/flow/Settings` lists what a
  launch refuses (ADR 0049, amendment of 2026-11-13).

## 3.4.0

- **A run says which consumer missed events.** The event hub gains
  `consume(name, handle)` and `drained()`. The terminal, the cost totals, the
  trace, the judgment log, the agent tree and the bench tap each ran their
  own subscription loop with their own counter; they now share the hub's.
  When the end of a run finds a consumer short, the warning names it:
  `terminal started listening after 2 event(s) were published`, or
  `trace was 3 event(s) behind`. A consumer that subscribed late is reported
  at once: no wait can bring back what it missed, and the run no longer sits
  out three seconds for it.
- `FlowEventHub` has two new members, so a hand-built hub needs them.
  `awaitConsumed` is deprecated. `TerminalConsumer.consumed`, a counter that
  only its own module read, is gone.
- `pnpm unused` also fails on an import cycle among `packages/*/src`. The
  three that existed are broken with no public name moved.
- `@llm4ts/js` no longer declares `@llm4ts/flow`, which it never imported.
- `llm4ts profile` shows roundtable attendee lanes and taskforce specialist
  lanes, and names them so. It opened a lane only for a story.
- **One connector table.** `connectorTable` in `@llm4ts/core/Models` holds
  each connector's id, kind, provider, default base URL, credential
  variables, the names an operator may write for it and the executable a
  CLI connector spawns. `ConnectorIds`, the id lists and the provider
  mappings are read from it with the values they had. New beside them:
  `coderNames`, `apiProviderNames`, `coderConnector`, `apiProviderConnector`,
  `connectorRow`, `credentialVariables`, `cliExecutable`, and the names help
  and menus offer, `offeredCoderNames` and `offeredApiProviderNames`. The
  factories and the runner's presets are records keyed by every connector
  name, so a connector without one does not compile.
- **A misspelled `LLM4TS_CODER` stops the run. It used to run claude.**
  `LLM4TS_CODER=codx llm4ts run implement …` ran claude without a word;
  every built-in flow and the j2ee-nextjs kit flows now stop before any
  agent starts, with `unknown LLM4TS_CODER 'codx'; expected agy|…|pi`. The
  same holds for `LLM4TS_REASONER` in the flows that run a reasoning seat. A
  flow answers only for the seats it runs. `--coder`, `--set`, `config set`
  and a config file refuse such a name too. If a run that worked now stops
  with this message, the name was never read: write `claude` to keep what
  ran, or the agent that was meant.
- Checked seat readers in `@llm4ts/runner` and `@llm4ts/runner/Connectors`:
  `coderFromEnvironment(environment?, fallback?)` for `LLM4TS_CODER`,
  `reasonerFromEnvironment(environment?, fallback?)` for `LLM4TS_REASONER`,
  and `seatsFromEnvironment(defaults?, environment?)` for a flow that runs
  both, each failing with a typed `ScriptUsage` on an unknown name. The flow
  authoring docs and the authoring skill show `coderFromEnvironment`.
  `coderFromEnv` is deprecated and keeps its fallback.
- `coderFromEnv` is deprecated and unchanged: a flow script that calls it
  keeps running, and still reads an unknown name as claude. It goes in
  4.0.0. `coderFromEnvironment`, and `reasonerFromEnvironment` and
  `storyCoderFromEnvironment` in the epic flows' library, stay as one-seat
  readers over the new one.
- **`LLM4TS_CODER`, `LLM4TS_REASONER`, `LLM4TS_PROVIDER` and
  `LLM4TS_JUDGMENT_PROVIDER` name their values.** `config show NAME` lists
  them. `config set`, `--set` and a config file refuse another name, and an
  exported one draws a warning before the flow refuses it.
- **`llm4ts profile` knows how large a story's reviewed diff was.** A
  review's diff size was dropped when the event was stamped with its story's
  lane, which is the only place the profile reads it.
- **Every toggle the packages read takes the same eight spellings.**
  `1`, `true`, `on`, `yes` turn a toggle on and `0`, `false`, `off`, `no` turn
  it off, in any case. Three readers took fewer: `LLM4TS_TIMESTAMPS` read
  only `1` and `true`, `llm4ts doctor` did not read `LLM4TS_GEMINI_BRIDGE=on`
  though a run did, and `LLM4TS_TOOL_BRIEF` was dropped only by `off`. The
  readers under `packages/*/src` now go through the settings registry, so a
  number with text after it (`LLM4TS_CONTEXT_BUDGET=12abc`,
  `LLM4TS_ORIENTATION_CHARS=1e3`) counts as unset, as the launch warning
  already said, and an empty `LLM4TS_PROVIDER` means mock.
- **The flows and kits read their settings through the registry too.** Five
  toggles take more spellings: `LLM4TS_MARK_DEEPEN`, `LLM4TS_REGROUP` and
  `LLM4TS_FAIL_FAST` read only `1`, `LLM4TS_PORT_GUIDE_TRIAL` was turned off
  only by `off`, and `LLM4TS_GRAPH_REFINE` was not turned off by `no`. A
  number with text after it (`LLM4TS_JUDGE_ROUNDS=3x`,
  `LLM4TS_STALL_MINUTES=20m`), a sign or a fraction counts as unset in the
  flows as well, where the leading digits used to be read; so does an empty
  value, and a URL setting (`LLM4TS_CODER_HEALTH_URL`, `LLM4TS_ADO_ORG_URL`)
  that is not an http or https URL. `LLM4TS_GATES=";"` still runs no gates,
  and `llm4ts config set` now accepts it. The epic flows' library drops `flagsFromEnvironment`, and
  the extraction and conversion libraries drop `positiveEnvInt`:
  `settingValue` from `@llm4ts/flow/Settings` reads the same settings.

## 3.3.0

Settings no longer have to be typed in front of every command (ADR 0049).
An existing export keeps the meaning it has today.

- **Settings files.** llm4ts reads `LLM4TS_*` settings from a global file,
  `~/.config/llm4ts/config.env`, and a project file,
  `<repo>/.llm4ts/config.env`. A file holds one `NAME=value` per line, with
  an optional `export`, so an `export` block from a shell profile is a valid
  file. A setting comes from, highest first: a `run` flag or `--set`, the
  environment, the project file, the global file, the default. Every launch
  through `llm4ts` applies the files: `run`, `refine`, the menu, the MCP
  operator, and the verbs `doctor`, `graph`, `watch`, `roster` and
  `gemini-bridge`. A flow script started with `node` or `pnpm --filter`
  reads only the environment.
- **`llm4ts config`.** `config show` prints each setting's effective value
  and where it comes from, `config show NAME` one setting in full,
  `config set NAME=value…` writes each name to the file it belongs in
  (`--global` and `--project` force one), `config unset NAME…` removes it,
  and `config init` writes the `LLM4TS_*` exports of the current shell into
  the files without overwriting a line. `llm4ts doctor` reports the files.
- **`llm4ts config edit`.** A guided editor on a terminal: pick a setting
  from a list you can filter by typing, see its value, default and source,
  then change it or remove it from a file. On/off settings and settings
  with a fixed list of values are chosen from a list, and a value the
  setting does not read is refused and asked again. Bare `llm4ts config`
  and the menu's "Configure settings" open it. `config edit NAME` opens one
  setting.
- **`llm4ts run --set NAME=value`** sets any setting for one run and is
  repeatable. **`llm4ts run --coder <name>`** chooses the coding agent for
  one run. A named flag and `--set` for the same setting is a usage error.
- **Names and values are checked.** `--set` and `config set` refuse an
  unknown name and a value the setting's grammar does not read, and a
  malformed line in a file stops the launch with `path:line`. The
  environment only warns: an unknown `LLM4TS_*` export that is close to a
  real name prints the name it probably meant, so `LLM4TS_JUDGE_ROUND=1` no
  longer passes in silence.
- **Preflight.** A flow that lacks a setting it cannot start without
  (`LLM4TS_LEGACY_REPO` for `modernize-seed` and the convert flows,
  `LLM4TS_TARGET_KIND` and `LLM4TS_FORK_AS` for `pack-fork`) exits with
  code 2 before it starts, names the setting and prints the two commands
  that set it.
- **Secrets and per-run settings stay out of the files.**
  `LLM4TS_GEMINI_BRIDGE_TOKEN` and `LLM4TS_MCP_TOKEN` are read from the
  environment only, and `config show` never prints their value. A per-run
  setting such as `LLM4TS_WAVE` goes in `--set`. A file line that names
  either kind is ignored with a warning.
- **A project file is read only when you trusted it.** The project file
  can set the commands llm4ts runs (`LLM4TS_GATES`, `LLM4TS_WORKTREE_SETUP`,
  `LLM4TS_TEST_ONE`), and a cloned or unpacked repository could arrive with
  one. llm4ts keeps a per-user list of the content you accepted for each
  repository. `config set`, `unset`, `init` and `edit` trust what they
  write. After an edit by hand, **`llm4ts config trust`** lists every
  setting in the file, tags the values llm4ts runs as commands, asks once
  and records; `--yes` records without asking, and `config untrust` forgets.
  With a file that is new or has changed, `run`, `refine` and the MCP
  operator's `start` refuse with exit code 2 before anything starts,
  `config show` and `doctor` go on without the file and say
  `not trusted` or `changed since trusted`, and `config set` writes nothing
  to it.
- **Toggles from a file or a flag reach the flow as `1` or `off`**, whatever
  spelling the file uses. A value from the environment is passed through
  unchanged.
- **Generated settings reference.** `docs/configuration.md` opens with the
  settings files and a reference of every setting: its value grammar, its
  default, where it belongs, the flows that require it and what it changes.
  `node scripts/settings-docs.mjs` writes the reference from the registry,
  and `pnpm test` fails when the two differ.
- **Runbooks without prefixes.** The READMEs, the guide, the kit and example
  runbooks and the skills now use `llm4ts config set`, `--set` and `--coder`
  where they used `LLM4TS_…=` in front of a command. A test keeps it so. An
  example script that reads only the environment keeps its prefix and says
  why.
- **`@llm4ts/flow/Settings`.** The registry is a public subpath:
  `settingNames`, `settingFacts(name)`, `settingValue(name, environment)`,
  `readSetting`, `closestSettingName` and `settingsReference()`. A test
  fails when code reads an `LLM4TS_*` name the registry lacks, or when a
  document names one. The built-in flows still parse the environment
  themselves.

## 3.2.6

- **`llm4ts run --verbose` reaches the flow.** The shell passed the flag on
  as `LLM4TS_VERBOSITY`, but a flow's terminal only read the option a flow
  script never sets, so every flow ran at normal verbosity. The run now
  falls back to the variable: `--verbose` shows token and capability lines.
  `LLM4TS_VERBOSITY=quiet` takes effect for flows as well; a shell that
  exports it will see less output than before.
- **A flow's own judgment seat follows the run's denied paths under a
  roster.** That one seat was prepared without the run's `deniedPaths` and
  always got the default `.llm4ts/**`, so a flow passing `[]` (port-guide)
  was not honoured there. Every seat is now prepared in one place.
- **`LLM4TS_GEMINI_BRIDGE=on` opts in**, as `1`, `true` and `yes` do.

## 3.2.5

- **Capability warnings reach the screen and the trace.** A seat announces
  what its harness cannot enforce (a read-only request, an effort flag, a
  path it is asked to keep out of) while the run is set up, before the
  terminal and the trace were listening, so the warning was never shown or
  recorded. Every such run, any run on `claude-cli` among them, then waited
  three seconds at the end and printed `some run events were still
unconsumed`, a false alarm about its totals. The notices are now published
  once the run's consumers are subscribed. `FlowRunnerBundle` gains
  `announceStartupNotices`, which `runWithBundle` calls.
- **`modernize-refine` explains a missing legacy source.** When a Deepen
  mark names a program no source matches, the error names the work
  directory, the selected pack, how many sources its pattern matched, and
  points at `--pack` / `LLM4TS_PACK`: the usual cause is refining with the
  default pack an estate extracted with another.

## 3.2.4

- **A long tool call counts as evidence.** The transcript records a
  command's first 120 characters and an ellipsis; a coder's claim to have
  run `llm4ts tool validate-account --document … --openapi … --component …`
  was then "never ran" in the judge's eyes and cost the story its tests
  score. A cut recording now carries a longer claim when its last command
  segment is the start of that claim. Found on the local rehearsal of the
  tool catalog (ADR 0048).

## 3.2.3

- **`llm4ts profile` counts every ad-hoc script.** The classifier now reads
  the shell command out of the harness's JSON tool input and the full
  command rather than its 120-character summary, and a script counts
  wherever it sits in a compound line (`git diff …; node -e …`) and with
  interpreter flags before the inline code (`python3 -I -c`). Found on the
  first local rehearsal, where a Haiku coder's `node -e` validators after a
  `git diff` and a scratch `.mjs` under a long path were counted as other.
- **The brief quotes a preset's remaining usage**, `llm4ts tool
validate-contract --document <path>`, instead of its fixed arguments:
  shown those, a Haiku coder repeated them and guessed the document flag.

## 3.2.2

- **`llm4ts tool <name> …` works without `run`**, the form the brief
  quotes to a coder and `tool list` prints for presets; 3.2.1 accepted only
  `llm4ts tool run <name>`.

## 3.2.1

- **Endpoint tools, hardened** (from the security review of 3.2.0).
  `http-call` refuses a `--path` that carries a scheme, starts with `//` or
  a backslash, or resolves outside the endpoint's origin, so the profile's
  credentials never travel to another host; the body is redacted before it
  is cut to the preview, and the redaction list covers the raw token, and
  for Basic the decoded `user:password`, the password and the user. A
  named endpoint's `--env` must be `dev`, `test` or `uat`; `soap-call`'s
  `--service`, `--operation` and `--request` must be plain names, since
  each becomes a path segment.

## 3.2.0

- **Endpoint tools (ADR 0048, second half).** `Transport` and `Auth` move
  from the soap-ace kit into `@llm4ts/flow/endpoint/*` (the kit re-exports
  them, so kit imports still resolve); a named endpoint is
  `<project>/.llm4ts/endpoints/<name>/auth.json` or `auth.<env>.json` in the
  same profile shape (`endpoint` URL, `call` side with auth, TLS and proxy;
  secrets as `env:NAME` / `file:path` references, never literals).
  `http-call --endpoint <name> [--env test] [--path accounts] [--expect 200]`
  GETs a path and reports the status with a redacted body preview; it sends
  no other method and no body. `soap-call --service <name> --operation <op>
--request <sample>` (soap-ace kit) runs one prepared sample request
  through the same call policy as `soap-sample`: unclassified and mutating
  operations are refused, the request is validated first, the exchange is
  masked and written beside the sample; `LLM4TS_SOAP_STUB` answers from
  recorded responses. Tools receive a `ToolContext` (project root,
  environment) and the `SoapTransport`; a kit tool child gets
  `--project <root>` from the CLI. Kit tools under `kits/<kit>/tools/` are
  the documented place for a user's own tool code (kits/README.md).

## 3.1.0

- **Tool catalog (ADR 0048).** `llm4ts tool list | describe <name> | run
<name> [--flag value]` is the one subcommand a coding agent runs inside a
  task: a JSON report (`ok`, `summary`, `issues`, issues capped at 50 unless
  `--all`), exit 1 on issues, 2 when the tool could not run, nothing written
  into the worktree. From a worktree the project is found through `git
rev-parse --git-common-dir`; no `LLM4TS_*` variable reaches it, as before.
  Tools are `defineTool` modules (`@llm4ts/flow/tools/Tool`) with a typed
  input and report; `json-validate` (a JSON Schema subset, or an OpenAPI
  component with its `$ref`s) and `diff` (structural JSON compare: ordered,
  per-key or unordered, with ignore paths) ship in `@llm4ts/flow`;
  `xml-validate` (XSD, imports followed) ships in the soap-ace kit as
  `kits/soap-ace/tools/xml-validate.ts`, the shape a kit's own tools take
  (`runToolMain` from `@llm4ts/runner/ToolMain`; discovered through the
  three kit tiers, shipped with the package). A pack names presets in
  `## Tools` (`- validate-contract: json-validate --openapi
contracts/openapi.json --component Page`), usable as gates. epic-stories
  adds one paragraph to every coder's brief — the rule and this pack's
  presets; `LLM4TS_TOOL_BRIEF=off` drops it for a comparison run.
- **`llm4ts profile` counts ad-hoc scripts.** A new `script` category
  (an interpreter with inline code, a heredoc, a redirect into a script
  file, an interpreter on a scratch file) with its own column, a
  `coder scripts` row in `--against`, and a hint at three or more per
  story. Older saved profiles decode with `script: 0`.

## 3.0.0

### Breaking

A removal release: code that shipped but that no flow, kit or CLI path
reached. Nothing a run does changes. An import of a removed subpath now
fails to resolve; there is no replacement unless one is named.

- **The model tool-calling loop is gone.** `@llm4ts/core/tools/Tool`,
  `tools/ToolRegistry` and `tools/ToolCallingExecutor` (`makeTool`,
  `toolFromMethodSignature`, the `toolsTo*` converters, `ToolSandbox`,
  `makeToolRegistry`, `runToolCallingLoop`) and
  `@llm4ts/flow/WorkspaceTools` are removed. Tool calling belongs to the
  coding agents llm4ts drives, not to llm4ts.
- **`executeWithTools` is removed from `LlmServiceShape`** and from every
  connector and wrapper, with `ToolCall`, `ToolCallResponse` and
  `ToolDefinition` in `@llm4ts/core/Models`, the
  `buildOpenAIToolRequest` / `buildAnthropicToolRequest` /
  `buildGeminiToolRequest` helpers, and the tool wire models in
  `OpenAIModels`, `AnthropicModels` and `GeminiModels`. Migration for an
  implementer of `LlmServiceShape`: delete the member.
- **The observability modules deprecated in 2.30.0 are removed**, as
  ADR 0026 said they would be: `@llm4ts/core/observability/Metrics`,
  `MeteredLlmService`, `Tracing` and `StructuredLogger`. Runs export
  OpenTelemetry through `@llm4ts/runner/Otel`. `Redaction` and
  `StreamRecorder` stay.
- **The OpenCode HTTP provider is removed**:
  `@llm4ts/core/providers/OpenCodeProvider` and `OpenCodeModels`. It was
  never wired into the connector factory. The `opencode` CLI connector
  (`providers/OpenCodeCliConnector`) is unchanged.
- **Unused modules are removed**: `@llm4ts/core/ContextManagement`,
  `Conversation` and `RateLimiter`; `@llm4ts/flow/WorkspaceLayout`;
  `@llm4ts/runner/CoderPolicy` and `NodeRuntime`; `@llm4ts/js/Package`.
- **Unused exports in live modules are removed**: from
  `@llm4ts/core/Streaming`, `parsePartialJson`, `cancellable`,
  `withSnapshots`, `toSSE`, `fromSSE`, `withHeartbeat` and `parallelStream`
  (`collect`, `collectAny`, `trackProgress` and `withTimeout` stay); from
  `ConnectorRegistry`, `resolveConnector`, `resolveApiConnector` and
  `resolveCliConnector`; from `HttpClient`, `httpGet` and `httpPostJson`;
  from `Capability`, `unionGrants`, `requireCapabilities` and the
  `CapabilityDenied` error only it raised.

### Housekeeping

- **`pnpm unused`**, now part of CI: fails when a module under
  `packages/*/src` is imported by no production file, unless
  `scripts/unused-modules.mjs` lists it with the reason it stays.
- **Parity with `llm4zio` is retired as a rule.** It was the first
  milestone, not a standing constraint. `CLAUDE.md` and the Ralph prompt no
  longer ask for it; `plan.md`, `docs/csp/`, `docs/CSP_STATUS.md` and
  `docs/parity.md` are marked historical, frozen at 2.54.1. The ADRs are the
  living design record.

## 2.54.1

- **`taskforce`: commands and file names, tightened.** A brief the owner
  had in `plan.md` before the run opened it, without `--no-pause`, runs its
  VERIFY as written
  (`Approved:` in the plan file); any brief added later — a second wave, a
  fix, a rework — and every brief under `--no-pause` runs only declared
  commands. A package script counts only when invoked exactly (`pnpm
test`, `npm run lint`, nothing appended) and, in an Engineer's worktree,
  only when its body and `pre`/`post` hooks match the repository's. Deliverable names are plain
  `.md` or `.txt` file names in the run's folder.

## 2.54.0

- **`taskforce` (ADR 0047).** A delegation loop run by code, after pstack
  and Lauren Tan's bot team: a Chief of Staff card turns the goal into a
  plan of two to twelve briefs (GOAL, SCOPE, CONTEXT, ACCEPTANCE, VERIFY,
  TIMEBOX, FORBIDDEN, REPORT) with owners and dependencies; the run stops
  for the owner to edit `plan.md` unless `--no-pause`. Specialists have
  hands by card: the Researcher and the Reviewer read the repository, the
  Operator's commands are run by code, the Engineer gets a throwaway
  worktree per brief, the rest are toolless. Independent briefs run
  together; a report is PASS, ISSUES or BLOCKED with evidence; BLOCKED is
  retried once. The Chief of Staff checks the goal after a wave and may
  plan one more. The Doc Writer writes the deliverables (`result.md`
  always); review lenses and the Judgment service sort findings into
  act-on, consider, noted, dismissed; one fix wave, a redraft, and the
  Memory Manager writes `.llm4ts/memory/runs/<id>.md`. `decisions.tsv` is
  the trail. Answers under `## Answers` rework the brief that asked;
  feedback after done is a fix brief. `--agents`, `--run`, `--context`,
  `--waves`, `--briefs`, `--parallel`, `--turns`, `--keep-work`,
  `--no-memory`, `--eject-personas`, `--list`.
- **Memory notes, the first slice of ADR 0007.** `.llm4ts/memory/*.md`
  topic notes recalled by keyword overlap with the goal
  (`@llm4ts/flow/Memory`), run notes written by the Memory Manager.
- **The team in `llm4ts watch`.** A typed `BriefReported` event per
  report; every specialist is a lane (`specialist <name>`) showing the
  brief it is on and its last report; waves are run stages.
- **Library seams.** `@llm4ts/flow/Taskforce`: the plan file, briefs,
  reports, findings, the derived state, `nextAction`, the trail, all pure.
  Persona cards gain `Tools`, `Seat` and `Result template` sections. New
  errors `PlanInvalid`, `ReportInvalid`, `PlanPending`. `AgentTree` lanes
  gain the kind `specialist` and a `report`.

## 2.53.0

- **`roundtable` (ADR 0046).** A meeting run by code: personas chosen by
  card (PO, PM, Sr SW Eng, Cloud Architect, DevOps, SRE bundled, custom
  cards under `.llm4ts/personas/`) discuss a topic toward a goal, agenda
  item by agenda item, in typed turns (position, proposal, objection,
  question, agreement, pass). An item settles after a complete round with
  no open blocking objection; the objector closes their own objection, the
  Judgment service breaks a stalemate. A Scribe writes `outline.md` and
  `plan.md`; code renders `decisions.md` with the dissent and
  `open-questions.md`. `meeting.md` is the state: answers and feedback
  written there become Owner turns on the next run. `--eject-personas`,
  `--list`, `--context`, `--rounds`, `--max-turns`, `--no-pause`.
- **The room in `llm4ts watch`.** A typed `RoundtableTurn` event per turn;
  every attendee is a lane in the agent tree (`--ui tree`, `llm4ts watch`)
  showing its last turn and the item it is on; the Chair's and the Owner's
  turns go to the session log; the item under discussion is the run's open
  stage.
- **Library seams.** `@llm4ts/flow/Roundtable`: persona cards, the meeting
  file, the turn record, the derived state and the chair's `nextAction`,
  all pure. New errors `PersonaInvalid`, `MeetingInvalid`, `TurnsInvalid`,
  `AgendaPending`. `AgentTree` lanes carry a `kind` (`story` or `attendee`).

## 2.52.0

- **`epic-stories --defer-tests` (ADR 0045).** The judge's `tests` score,
  even 0, no longer fails a story; `LLM4TS_DEFER_TESTS=1` sets it too. The
  score and the judge's reasoning stay in the verdict. After the run,
  `debt.md` lists each merged story whose tests were excused, with its
  acceptance outcomes as tests owed. The coder is still asked for tests and
  a red test gate still fails.
- **`epic-stories --harden`** plans the open debt as a refine round under
  the full bar, as `epic-draft --harden` does; the two share
  `flows/lib/debt.ts`.
- **Library seams.** `StoriesOptions.judgeBar` enters the judge's cache key,
  so a verdict judged under another bar is never reused; `StoryVerdict`
  carries the `excused` dimensions; `judgeVerdictPath` and
  `lastStoryVerdict` read a story's last verdict.

## 2.51.0

- **Review per story, not per task (ADR 0044).** In `epic-stories`,
  `epic-mvp` and `epic-draft`, tasks run on their gates alone. When a
  story's tasks are in, every review lens and the story judge read the
  story's diff side by side, and one fix turn takes all their findings.
  Later rounds re-check only the reviewers that had findings, or a lens the
  fix brought a new kind of file. A restart resumes the review at its next
  round. `--review-at task` goes back to reviewing every task.
- **`--review-rounds <n>`** (default 3) bounds the story review;
  `--judge-rounds` and `LLM4TS_JUDGE_ROUNDS` set it too. Out of rounds, a
  judge still not cleared fails the story, and open lens findings are
  logged as `carried` while the story merges.
- **Library seams.** `reviewAndFixLoop` takes an opt-in `recheck` (reviewer
  memory, extra reviews such as the judge, the findings still standing);
  findings name their `lens`; `implementStoriesFlow` takes `reviewAt` and
  `reviewRounds`. Defaults are unchanged.
- **`llm4ts profile`** shows the largest review diff per story.

## 2.50.0

- **Parallel tasks inside a story are opt-in (ADR 0034 amendment).**
  `--task-concurrency` now defaults to 1, so every task runs in order in the
  story worktree. A live run on an IBM ACE estate at the old default of 2
  hit shared ESQL modules changed by two tasks at once (BIP2484E duplicate
  declarations, conflicting merges that threw away work) and 429 quota
  errors from two coders and ten review lenses at once.
- **Side by side only on declared, disjoint files.** With
  `--task-concurrency` above 1, a task runs beside another only when both
  declare `Owns:` and no owned path overlaps; otherwise it waits its turn.

## 2.49.0

- **`epic-draft`: working code first, tests later (ADR 0043).** A third
  flow on the epic-stories engine. Stories are planned without tests, each
  task gets one correctness lens for one round, findings are deferred, there
  is no story judge, and the test gate is off (`--with-tests` keeps it);
  typecheck, lint and build still run. `debt.md` lists the tests owed, the
  deferred findings and the test gate's failures on the epic checkout, and
  `--harden` plans that debt as a round under epic-stories' full bar.
- **Two seams on the epic spine.** A policy may set `deferNonBlocking`
  without the automatic follow-up round, and `selectGates` narrows the
  resolved gates (`withoutTestGate`). `unitStateDirs` lists an epic's state
  folders for any policy.

## 2.48.0

- **A story may defer its tests (ADR 0031 amendment).** A plan entry may set
  `testsDeferred` to the live runtime its code needs (IBM ACE flows and ESQL,
  a mainframe). The story judge and the story-board ruleset keep the `tests`
  score but never raise it as a finding, and the judge is told why. The
  planner is told when it may set it; `epic-mvp` never does.
- **Packs loaded from `.` keep their prompts and reviewer lenses.** A pattern
  such as `./prompts/*.md` matched nothing in `discover`, because walked paths
  never start with `./`; a leading `./` is now stripped from the pattern.
- **A wildcard owned path is its directory.** A trailing `/*` or `/**` on a
  story path prefix (as in `module/**`) is dropped, so files under it no
  longer fail the perimeter check.

## 2.47.2

- **`isolated` means scanned and unlinked.** A file under `sources:` that no
  Node or Edge rule looks at is no longer reported as an unresolved
  `isolated` unit; on a J2EE estate that was every Java class, 613 of 615.
- **`## Edge:` rules take `unknown: drop`.** A `file` target no unit owns is
  then ignored instead of becoming a literal edge plus an `edge-target` hole,
  which is what Java imports of the JDK need.
- **`j2ee-nextjs-spa` links Java classes** by import, instantiation and
  static call (`java-import`, `java-new`, `java-static-call`), so servlet →
  service → ESB wrapper paths exist, and its `sources:` now includes `.js`
  files so ajax calls in scripts become nodes. Its `sources:` and `files:`
  regexes are anchored with `$`, so `.json` (including the survey's own
  `graph.json`) never counts as a source.
- **Classic `web.xml` and forms that post to pages.** A `<servlet>` with a
  `<jsp-file>` is a `servlet-jsp` node anchored to that page, wired by
  `servlet-wiring` like a class servlet; a form action or ajax `url` naming a
  `.jsp` the estate owns links page to page (`jsp-form-to-page`,
  `jsp-ajax-to-page`). A join source counts as `join-from` only when
  nothing at all links from it.
- **Nested JSPs calling REST and server-side Java.** `jsp-static-include`
  (`<%@ include file=…>`, `.jspf` is a source), `rest-resource` nodes from
  class-level JAX-RS `@Path` or Spring `@RequestMapping` joined by the new
  `match: url-path` (segments inside the request, `{param}` wildcards, so
  `/bank/rest/invoices/42` reaches `@Path("/invoices")`), `jsp-usebean`,
  `jsp-static-call` and `jsp-new` from scriptlets, and `${bean.x}` EL
  references joined to `@Named`/`@Stateless`/`@Component` classes by the
  new `match: exact-ci`.

## 2.47.1

- **`llm4ts graph` finds the shipped packs again.** The verb handed the
  shell's flow tiers to the pack lookup, so `--pack j2ee-nextjs-spa` (and any
  kit pack by name) failed with `pack … not found`; it now resolves packs
  through the kit tiers (PR #58).

## 2.47.0

A lighter epic flow that reaches an MVP sooner, test-first (ADR 0042).

- **`llm4ts run epic-mvp`** runs on the epic-stories engine with its own
  policy. The planner gives each story one to four testable MVP outcomes
  (`acceptance`) and puts the rest in `later`. Stories the MVP does not need
  go to `mvp-cut.json`. Each story's coder first writes tests named with the
  outcome's tag, `[story-id#n]`. One review lens reads them once, the run
  proves them red, and the executor commits and freezes them. The story is
  then one task: make them pass. There are no review lenses and no story
  judge (`--review` adds one lens back); the gates, the perimeter and the
  oracle guard still run.
- **Per-test evidence.** `LLM4TS_TEST_REPORT` is the JUnit report the test
  gate writes. The alternative, `LLM4TS_TEST_ONE`, is a command run once per
  outcome, with `{tag}` or `{tagRegex}` filled in. An outcome is green only
  when every tagged test passed. The run refuses to start without one of
  them. The report must be git-ignored. Parsing lives in
  `@llm4ts/flow/TestEvidence`.
- **MVP verdict.** After the run, `parked.md` lists what is left, split into
  what blocks the MVP and what can wait, and `mvp.json` says whether the MVP
  is reached. `--land` refuses until it is. `--iterate` plans the parked
  items, or the ones its text names, as the next round. The typed
  `CriterionChecked` and `Parked` events show in the terminal and in
  `run_wait`.
- **Executor seam.** `StoriesOptions.redPhase` runs once per story before
  its tasks. A change to a test it froze is a Critical gate failure
  (`frozenTestsGate`, `stories/<id>.red.json`). `Story.later` is optional
  and enters the story hash only when set.
- **epic-stories as a spine.** `runEpicStories` takes a policy: an optional
  story judge, `preflight`, `generatePlan`, `checkPlan`, executor options
  per unit, `afterUnit`, `beforeLand`, `refineFeedback` and `argv`.
  `storyJsonSchema` is exported. epic-stories itself behaves as before.
- `examples/epic-mvp.roster.json` (planner high effort, reviewer low,
  coders medium). Live rehearsal against epic-stories:
  `specs/pending/epic-mvp-rehearsal.md`.

## 2.46.0

A chat agent can run llm4ts through MCP instead of a shell (ADR 0041).

- **`llm4ts mcp`** serves llm4ts to an MCP client (Grok Bot, Claude Code,
  Cursor). With no transport flag, or `--stdio`, it speaks MCP on stdin and
  stdout. `--http` serves `/mcp` on `127.0.0.1:4321` (`--host`, `--port`)
  and refuses to start without a bearer token from `LLM4TS_MCP_TOKEN` or
  `--token-file`; a request without the exact `Authorization: Bearer`
  header gets a bare `401`. The token is never logged, and the request log
  holds the method, the tool, the duration and the status, never the
  arguments. Repositories come from `--repo` (repeatable) or
  `~/.config/llm4ts/mcp.json` (any `--repo` replaces the file, it does not
  merge), and the client names them by id, never by path.
- **Read tools, always listed:** `preflight`, `list_flows`, `list_epics`,
  `list_runs`, `run_status`, `run_wait`, `run_events`, `run_log`,
  `story_detail`, `diagnose`, `transcript_tail`, `costs`, `profile`,
  `retro_list`. `run_wait` long-polls the trace and returns the next
  meaningful events, or nothing after `timeoutSeconds` (default 120, at
  most 300). `run_status` and `run_wait` carry a one-line `summary` from
  `summarizeTree` (`@llm4ts/runner/RunSummary`). `diagnose` covers an epic
  story (the retro digest for that story) and a plain run (the failing
  stage or task). `costs` gives the trace total, the ledger's figure beside
  it, and `differs` when they disagree.
- **Act tools, only when allowed:** `start_run`, `stop_run` and
  `retro_start` with `--allow-run`; `approve` (kind `retro`) with
  `--allow-approve`. A tool not allowed is absent from `tools/list`. Every
  client value is checked before it reaches the flow's argv or environment:
  `pack`, `epic`, `coder`, executors and `land` are names, `task` may not
  start with `-` or `@`, and `flags` refuses `--repo`, `-C`,
  `--prompt-file`, the typed knob flags, `--allow-mutating`, `--yes`,
  `--env` and `--target`.
- **A run supervisor.** The server starts each flow as a child process
  with its stdout and stderr in files, and passes `LLM4TS_RUN_ID` and
  `LLM4TS_TRACE_PATH`, which every flow now honours. Its registry and logs
  live in `${XDG_STATE_HOME:-~/.local/state}/llm4ts/mcp/<repoId>/`, outside
  the checkout. One flow that writes the checkout runs per repository
  (`--parallel-runs` raises it; `epic-retro` is exempt), and `start_run`
  with a repeated `requestId` returns the run it already started.
  `stop_run`, and stopping the server, send SIGINT, then SIGTERM after 30 s;
  a repeated `stop_run` sends nothing more. Children run in their own
  process group (under systemd use `KillMode=mixed`) and never see
  `LLM4TS_MCP_TOKEN`. A run whose process died while no server watched it
  is marked `lost`; one still alive after a server restart holds its
  repository until it ends, and `stop_run` stops it by pid.
- **Ctrl-C ends a flow cleanly.** The first SIGINT now interrupts the flow:
  finalizers run and the trace ends with `RunEnded{interrupted}`. A second
  SIGINT exits at once with 130, as Ctrl-C did before. SIGTERM does the
  same (a second one exits 143).
- **The doctor's `probe`.** `collectDoctorReport`
  (`@llm4ts/runner/Doctor`) returns the doctor's findings as data, and each
  connector says how far its health was checked: `probe: "version"` means
  only `<cli> --version` ran and proves no live login. `llm4ts doctor`
  prints what it printed before.
- **A Grok Bot operator template.** `docs/grok-bot/operator.md` holds the
  bot's rules, two routines, the install steps for the server behind an
  ssh forward, and the local stdio variant. The `using-llm4ts` skill now
  prefers the server's tools when one is configured.
- New subpath exports: `@llm4ts/flow/OperatorSchemas`;
  `@llm4ts/runner/RunReaders`, `RunSummary`, `StoryReaders`;
  `@llm4ts/shell/FlowProcess`, `OperatorActTools`, `OperatorConfig`,
  `OperatorNode`, `OperatorRuns`, `OperatorServer`, `OperatorTools`,
  `RunSupervisor`, `ShellErrors`.
- **`.llm4ts/` is never committed by a flow.** The first write under
  `<repo>/.llm4ts/` leaves a `.gitignore` there containing `*` (an ignore
  file already present is kept as it is), so traces, plans, transcripts
  and archived runs never show up in `git status`; and a flow commit
  (`commitAll`, used by the story executor and every modernize flow) takes
  the whole directory back out of the index, where it used to keep only
  the trace and the cost ledger out — a committed 249 kB trace was being
  read by every reviewer. `commitPaths` force-adds the paths it is named,
  so `pack-fork` and `port-ledger` still commit theirs. A run that only
  revised a tracked plan is `NothingToCommit`, not a failed commit. To keep
  hand-written flows or forked packs under `.llm4ts/` in the repository,
  write the ignore file yourself (`*` then `!flows/`) before the first run,
  or `git add -f` them.
- **The coder is kept away from the run state.** The autonomy contract
  (ADR 0027, `full` and `minimal` profiles) names `.llm4ts/` as the run's
  own state, never to be read, modified, deleted or committed unless the
  task names a path there. Every CLI seat is configured with
  `deniedPaths: [".llm4ts/**"]`: Claude Code gets `--disallowed-tools`
  with Read, Edit and Bash rules for the path (appended to any the
  operator passes, so a `--settings` file of theirs is untouched), Gemini
  CLI an admin-tier policy rule that denies every tool whose arguments
  name the directory under the seat's working directory. Both are graded
  `partial`: the file tools check the path, the shell rule matches the
  command text, so a path spelled another way can slip, and the run says
  so once at the start. Codex and pi have no per-path deny rule, so such
  a seat publishes `CapabilityUnenforceable` saying only the contract text
  keeps it out.
  `ConnectorCapabilities.pathDeny` (`enforced | partial | ignored`) and
  `FlowRunnerOptions.deniedPaths` are new; `port-guide` passes `[]`
  because its trial ports are written under `.llm4ts/port/trial/` by the
  coder. A roster seat or a connector config that sets `deniedPaths`
  itself keeps it.
- **A version probe is no longer a login.** On 2026-10-21 doctor called
  `claude` healthy with `auth: valid` while its OAuth session had expired;
  the flow died five seconds later with "OAuth session expired and could not
  be refreshed". A CLI connector's health check now runs the CLI's own
  offline login check after `--version` and reports `authStatus` from what
  it answers: `claude auth status --json`, `codex login status`,
  `pi auth check --model <model> --no-refresh --json` (when the seat has a
  model) and `cursor-agent status --format json`. None of them refreshes a
  token or bills a request. A stale Claude session shows as `auth: invalid`.
- **`auth: unknown (no probe)`** is what doctor prints for a CLI that is
  installed but offers no cheap login check (gemini, gh copilot, opencode,
  grok, antigravity), instead of `valid`. Nothing is printed about the
  login of a CLI that is not installed.
- **`CliVersionProbe.authProbe`** (`@llm4ts/core/Connector`): a connector
  declares its login check as the subcommand's arguments and how its output
  maps to an `AuthStatus`; `claudeAuthProbe`, `codexAuthProbe`,
  `piAuthProbe`, `cursorAuthProbe` are exported beside their connectors.
  `collectDoctorReport` and the MCP `preflight` tool report such a seat
  with `probe: "auth"`; `probe: "version"` still means only `--version`
  ran, and its `authStatus` is then `Unknown`, never `Valid`.
- **A test gate that ran zero tests, or whose test files failed to load, is
  red whatever the runner exited with.** `lintCommand` reads the runner's
  output after every gate (`GateTriage.testGateReasonOf`): Vitest's
  `No test files found` and `Tests  no tests`, Jest's `No tests found` and
  `Test suite failed to run`, pytest's `no tests ran` and collection errors,
  cargo's `running 0 tests`, mocha's `0 passing`, Surefire's `No tests to
run.` and `Tests run: 0`, and a JUnit class that fails to initialise. The
  issue carries a typed `gateReason` (`zero-tests` or `load-failure`) and
  opens with what it means, so the fix prompt, the story's findings and the
  review see the reason, not only the output; the gate's `Timed` event says
  `failed`. The reason is also a failing line of the baseline, so a target
  whose base already ran no tests inherits that (ADR 0027) while a change
  that breaks loading is charged with it. Recorded Vitest 4 and Surefire 3.5
  output sits under `packages/flow/test/fixtures/gates/`. On 2026-10-22 an
  `implement` run finished green while all its test files failed on import
  (an `@effect/vitest` beta importing a module effect 4.0.0 no longer has);
  that run had also run no gate at all, which is a separate matter.
- **`llm4ts costs` reports what each run's own summary and ledger line say.**
  The trace is a file in the target's working tree, and a run's trace can
  lose lines there (the run that printed $2.95 had a trace starting at line
  132, the coder's shell having seen the file; `llm4ts costs` then said
  $1.02). The report now reads each repository's `.llm4ts/costs.jsonl` and
  tops every run's trace samples up from its ledger line per agent and
  model (`CostReport.reconcileWithLedger`), the remainder stamped at the
  run's start with `source: "ledger"`; a run with no trace at all is taken
  wholly from its line. The text output names the runs completed this way;
  `--json` lists them as `ledgerRuns`. `requests` counts trace samples only.
  The MCP `costs` tool does the same for one run: `total` is the reconciled
  figure, `fromLedger` what the ledger line supplied, and `differs` is left
  for a trace that says more than its line.
- **A trace that lost lines says so.** `FlowRecorder.shortfall` counts every
  line from the first failed write on, with the error, and the runner prints
  `trace short: N lines not recorded …` beside the cost summary instead of
  leaving a quietly short trace.

Known, not fixed here:

- Steering a running story (retry, skip, add a story, approve mid-run)
  needs a control inbox the scheduler polls. It is the next project, and
  its tools will register on this server.

## 2.45.0

epic-stories takes its gates and worktree setup from the selected pack.

- **epic-stories runs the selected pack's gates.** With `llm4ts run --pack`
  (or `LLM4TS_PACK`), the pack's `## Gates` are the gate commands, in the
  order written; an empty section runs none. `LLM4TS_GATES` still overrides
  them, and with no pack the pnpm defaults are unchanged. A pack that cannot
  be opened fails the run before planning. If `LLM4TS_PACK` is exported in
  your shell for the modernize flows, epic-stories now uses that pack's gates
  too (for `cobol-springboot`, the `mvn` gates instead of pnpm).
- **Packs declare their worktree setup.** A pack's `setup:` field is the
  command epic-stories runs in each fresh story worktree before its gates.
  With a pack selected and no `setup:`, there is no setup step, so an ACE
  or Maven target no longer fails on `pnpm install --offline`.
  `LLM4TS_WORKTREE_SETUP` still overrides it, and with no pack the default
  is unchanged. `j2ee-nextjs-spa` and `scala-ts` declare
  `pnpm install --offline`, `jsp-nextjs` declares `npm install --offline`, and
  `soap-epic` now prints `llm4ts run epic-stories --pack ace12-rest` instead
  of the `LLM4TS_GATES=… LLM4TS_WORKTREE_SETUP=` workaround.
- **`Pack.gateList`** (`@llm4ts/flow/Pack`) lists a pack's gate commands in
  the order written. `Pack.gates` is keyed by name, which puts a gate named
  `1` or `2` first. The field is optional, so a hand-built `Pack` still
  type-checks.

## 2.44.1

- **The Gemini bridge's model mode works against Google's API.** With every
  Gemini tool denied, Gemini CLI sent an empty tool list, which Google
  rejects (`tools[0].tool_type: required one_of`), so every request failed
  with a 400. The policy now keeps one inert tool, `update_topic`, declared
  and denies the rest; the model is told never to call it.

## 2.44.0

The Gemini bridge runs on its own, for pi used directly.

- **`llm4ts gemini-bridge`** runs the Gemini bridge on its own until Ctrl-C,
  so `pi` can use the Gemini CLI subscription directly through an
  OpenAI-compatible server (ADR 0037's model mode by default, `--mode acp`
  for ADR 0016's route). It prints the `~/.pi/agent/models.json` entry and
  the `pi --model` to use.
- **Both bridge routes answer local tools only.** The ACP route now refuses,
  like the model route, a request with a browser `Origin`, a non-JSON body
  or a Host other than loopback, and reads at most 32 MB. `--token` (or
  `LLM4TS_GEMINI_BRIDGE_TOKEN`) makes the model route require a bearer
  token, set as pi's `apiKey`.

## 2.43.0

pi can run on the Gemini CLI subscription with Gemini as a plain model.

- **Gemini CLI as a plain model for pi** (ADR 0037).
  `LLM4TS_GEMINI_BRIDGE_MODE=model` makes the Gemini bridge serve
  `/v1/chat/completions` in OpenAI's shape. Each pi request is one `gemini`
  call with pi's system prompt in place of Gemini's, every Gemini tool
  denied by an admin policy and sub-agents off, so pi runs its own tools on
  the Gemini CLI subscription without Gemini's own agent overhead. Tool
  calls travel as a text protocol with one retry on a bad call. Validated
  on `gemini-3.8-flash` only. `llm4ts doctor` prints Gemini CLI's terms
  clause in this mode and refuses it when a system admin policy would
  keep Gemini's tools in view.

## 2.42.0

A story runs the tasks that need nothing from each other at the same time
(ADR 0034).

- **Parallel tasks inside a story.** The story's coder now plans each task
  with a `Depends on:` line (earlier tasks it needs, or `none`) and an
  `Owns:` line (the files it changes). A ready task beside a running one
  goes to a coder that is free right now, in its own worktree on
  `story/<epic>/<id>--task-<n>`, with its own setup, review and gates —
  plus a check that it stayed inside its `Owns:` paths — and merges into
  the story branch between the story coder's tasks. No free coder, a
  failure there, or a merge conflict gives the task back to the story's
  coder; it never fails the story. After tasks merged in, the story's
  gates run on them together and red becomes a revision task, bounded by
  `--merge-revisions`.
- **`--task-concurrency <n>`** (or `LLM4TS_TASK_CONCURRENCY`) caps the
  coders one story holds, its own included; default 2, and `1` runs every
  task in order as before. A plan without `Depends on:` lines runs in order
  whatever the setting.
- **The dashboard** lists a task running aside under its story
  (`└ task coder claude#2 · 3/5 …`), marks it in the checklist and the
  story board's doing column. `TaskStarted` carries `parallel` and the
  extra coder's clone.

## 2.41.0

A roster slot is a clone, every running agent is a line in the watch
dashboard, and tasks, board moves and harness sub-agents are in the trace.

- **A slot is a clone** (ADR 0033). `coderSlots` now defaults to `slots`;
  a roster that kept a slot for reasoning sets it explicitly. Leases carry a
  clone number: the roster log says `codex#2 takes coder for S01`, and the
  dashboard, the cost ledger (`byExecutor`, report schema 3) and transcripts
  show it. Independence stays at the executor level.
- **List-first dashboard.** `llm4ts watch` and `--ui tree` list every
  running story on one line each, with the harness's sub-agents indented,
  and one detail box for the selected story: the task checklist with the
  criteria each task satisfies, the stage, the tools, and a harness pause
  (retrying, compacting). The three-box cap is gone; the list fits the
  terminal and scrolls, and the selection follows the story that moved last
  until a key picks one. `b` opens the boards: the epic board and the
  selected story's task board.
- **Tasks and board moves are events.** `TasksPlanned`, `TaskStarted`,
  `TaskCompleted` and `StoryStatusChanged` are in the trace; the classic
  surface prints nothing new.
- **Sub-agents are observed.** Tool calls a harness delegated carry a
  `parent`; Claude's `Agent`, Codex's `spawn_agent` and Gemini's agents are
  the `delegate` tool category; Claude usage is summed over `modelUsage`,
  which includes sub-agents.
- **pi's richer events.** Retries and compaction show as a pause on the lane,
  tool durations come from pi, nested calls carry their parent, and an
  aborted turn is a typed failure.

## 2.40.1

A read-only pi seat can no longer reach MCP write tools, and pi's package move
is reflected.

- **pi read-only seats add `--no-mcp` and need pi 1.0.4.** Since pi 1.0.4
  `--tools read` keeps every MCP tool configured in `~/.pi/agent/mcp.json`, so
  a judge or reviewer seat could call an MCP write tool. The read-only argv now
  adds `--no-mcp`, and a read-only pi connector asks `pi --version` once before
  its first turn and refuses, typed, anything older than `piReadOnlyFloor`
  (1.0.4), as Gemini does below 0.37.0. Seats that are not read-only run on any
  pi as before. (ADR 0035, decision 0.)
- **Isolated pi seats keep the built-in llama.cpp provider.** `--no-extensions`
  disables it since pi 0.99.0; a model on `llama.cpp/...` gets
  `-e builtin:llama.cpp` back.
- **The positional pi prompt follows `--`**, so a prompt starting with a dash
  is not read as a flag. Stdin prompts are unchanged.
- Docs point at pi's new home, `github.com/earendil-works/pi`
  (`@earendil-works/pi-coding-agent`).

## 2.40.0

A story that turns the epic red when it merges is sent back to fix it instead
of failing, and the epic gates after a merge triage like the worktree's.

- **The epic gates after a merge triage like the worktree's.** A new failing
  line that is green on one rerun of the test gate is flaky and not charged.
  The full output goes to `stories/<id>/gates/merge/`, and the failure reason
  names that log, since the failing lines alone hide the assertion's values.
- **A story red after merging gets a revision instead of failing** (ADR 0032).
  The merge is undone, the story catches up with the epic, runs a revision
  task with the epic gates' failures, and merges again. This happens
  `--merge-revisions <n>` times (or `LLM4TS_MERGE_REVISIONS`, default 1,
  `0` for the old behavior). It covers two stories that each pass alone but
  break together.
- Gate failures are titled `gate failed: <command>` instead of
  `lint failed: <command>`: the test and build gates are not lint. The old
  titles are still recognized in stored results.

## 2.39.0

epic-stories spends less time on the critical path: bounded judge revisions,
and non-blocking findings deferred to a follow-up round (ADR 0031).

- **`epic-stories --judge-rounds <n>`** (or `LLM4TS_JUDGE_ROUNDS`): bounds how
  many times a story the judge did not clear is revised and rejudged before
  it fails. Default unchanged (2: one revision).
- **`epic-stories --defer-findings`** (or `LLM4TS_DEFER_FINDINGS=1`, ADR 0031):
  lighter review so dependents start sooner. Only Critical findings are fixed
  in place. The judge grades its dimensions: a partial non-`provides` score
  is a Warning. Everything else is deferred to `stories/<id>.deferred.md` and,
  once every story is merged, planned and run as one refine round.
  `reviewAndFixLoop` gains `settle: "clean" | "blocking"`, and
  `implementStoriesFlow` gains `deferNonBlocking`.

## 2.38.0

The survey graph becomes a code graph (ADR 0030).

- **Sub-file nodes and declarative joins.** Packs declare `## Node:`,
  `## Edge:` and `## Join:` sections beside `## Survey:`; an ajax call or a
  form joins the servlet `web.xml` maps its URL to (servlet-spec matching,
  per web app), COBOL paragraphs and sections carry `PERFORM`, `PERFORM …
THRU` and `GO TO` edges. Every edge records its rule and mechanism.
- **Probes.** `## Probe:` names a flow that must be connected; pack-check
  fails on a broken one, and `llm4ts graph probe` reruns them.
- **Bounded LLM pass.** `modernize-survey` offers the scanner's unresolved
  items to the read-only seat in batches; an answer is kept only when its
  quoted line is found in the file, and may fill an attribute or add an edge
  between existing nodes, never a node.
- **A cache the flows read.** `.llm4ts/graph/<pack>.json`, fresh while file
  hashes and rules match; extract, refine and convert read it, so LLM edges
  reach the analyst's closure instead of being rebuilt away. Specs open with
  the program's closure as a mermaid diagram; the inventory gains cluster
  diagrams and entry paths; `graph.dot` sits beside `graph.json`.
- **`llm4ts graph build | query | path | closure | stats | probe`**, each
  with `--format text|json|mermaid|dot`.
- Shipped packs: `j2ee-nextjs-spa` joins ajax and forms through `web.xml`
  (its `jsp-form-action`/`jsp-ajax-target` cluster kinds are unchanged);
  `cobol-springboot` and `cobol-kafka` gain section and paragraph nodes.

## 2.37.0

A third porting pack: `cobol-springboot-port`.

- **`kits/port/packs/cobol-springboot-port`** ports COBOL programs and
  copybooks to Java on Spring Boot 3, file by file, with the ADR 0028 flows
  (the `-port` suffix keeps it apart from the clean-room
  `mainframe-java/cobol-springboot` pack, which `LLM4TS_PACK=cobol-springboot`
  still names). The
  rulebook maps a program to one `@Service` with a paragraph per method,
  copybooks to a shared package ported once, `PIC` clauses to exact
  numerics (`BigDecimal` at the PIC's scale, never `double` for money),
  `FD`/`SELECT` and `EXEC SQL` to Spring Data repositories, `EXEC CICS` to a
  controller boundary, `PERFORM THRU`, `EVALUATE` and `GO TO` to structured
  flow with notes. `## Diagnostics` is Maven's compile in the `javac`
  format shipped in 2.36.0; `## Ledger` names level-01 records, FDs and
  paragraphs for `port-ledger` (RECORD, FILE, PARAGRAPH, SQL, CICS,
  COPYBOOK, REPORT, UTIL); `## Differential` runs fixture inputs through
  the legacy and the Java build; the `spring-fidelity` lens and a
  thirteen-item pitfall card (decimal scale, MOVE truncation and padding,
  signed overpunch, fall-through, REDEFINES, one-based subscripts, ROUNDED,
  dates, file status) do the review.

## 2.36.0

Harness discipline for every provider (ADR 0029), and two ADR 0028
addenda: worktree shards for the work queue and a `javac` diagnostics
format.

- **Effort per role.** `Effort` (`low | medium | high | max`) in core; a
  roster entry sets `"effort"` once or per role with a `default`, and the
  runner configures each seat with the effort of the role it serves. Claude
  Code gets `--effort`, Codex `-c model_reasoning_effort`, Pi `--thinking`,
  the Anthropic API `output_config.effort`, OpenAI `reasoning_effort`
  (`max` becomes `xhigh` where the harness says that); every other harness
  ignores it and the run's events say so (`CapabilityUnenforceable`).
  Nothing is sent until a roster asks. `ConnectorCapabilities.effort`
  records the grade.
- **Spend per role.** `llm4ts costs` ends with a by-role table (the seat's
  label: coder, planner, reviewer, judge, judgment, chat) with each role's
  share, so a run shows what the strongest model was spent on. The cost
  report schema is 2.
- **Headless isolation.** `CliConnectorConfig.isolated`, a roster entry's
  `"isolated": true`, or `LLM4TS_ISOLATED=1` ask a CLI seat to leave the
  repository's own hooks, MCP servers, settings, extensions and instruction
  files unloaded. Claude Code: `--bare` (enforced). Codex:
  `-c project_doc_max_bytes=0`, project config already skipped unless
  trusted (partial). Pi: `--no-extensions --no-skills` (partial). Gemini:
  `-e none` (partial). `ConnectorCapabilities.isolatedHeadless` grades it
  and a request below `enforced` publishes `CapabilityUnenforceable`.
- **A cached, measured Anthropic seat.** The Anthropic API connector marks
  the system block and the last message with `cache_control: ephemeral`
  and reports usage from `message_start` and `message_delta` (cache reads
  as `cached`, cache writes counted as input), so the seat is no longer
  estimated. `promptCache: false` turns the markers off. A `Chat` test
  holds the stable-prefix invariant every provider's cache depends on.
- **`llm4ts profile --against <trace|report.json>`** prints the delta of
  two runs in the harness-evals order: stories done and failed, explore
  calls before the first edit, coder turns, reviewer and judge calls, gate
  runs and failures, fabricated verification claims, low-confidence tasks,
  then wall, model, tool, gate and waiting time, each with its change and
  direction. `docs/harness-evals/README.md` states what a harness change
  ships with, including the `(tuned on <model>)` CHANGELOG line.
- **Work queue shards.** `runQueue` takes `shards` (`{ id, dir }`), hands
  each in-flight item one and never two items the same; `done` and `work`
  receive the shard. `port-files` with `LLM4TS_PORT_SHARDS=n` creates `n`
  worktrees under `.llm4ts/port/shards/`, binds its seats there, commits
  and merges each shard after every round, syncs them, and removes them at
  the end. One checkout stays the default.
- **`javac` diagnostics.** `parseDiagnostics(text, "javac")` reads javac's
  `File.java:12: error: …` and Maven's `[ERROR] …java:[12,5] …` lines, the
  Maven module (the path before `/src/`) as the unit; a pack's
  `## Diagnostics` accepts `format: javac`.

## 2.35.4

Coders stay in their working tree.

- **A workspace rule in the autonomy contract.** A Gemini agent was seen
  reading llm4ts's own installed source (`…/@llm4ts/flow/src/Review.ts`) to
  learn how its work would be reviewed. The `full` and `minimal` profiles
  now say the working directory is the coder's whole world: it does not
  look for the tool running it (installation, source, processes,
  environment) and reads llm4ts's files only where its instructions name
  them, such as a gate log.
- **Gemini enforces it.** A Gemini seat whose CLI lists `--admin-policy`
  runs every turn under an admin-tier policy that denies any tool call
  whose arguments name `node_modules/@llm4ts/` (llm4ts's installed
  packages), with a message telling the model why. Admin-tier rules
  outrank the allow-all of `-y`, so it holds for a coder. `gemini --help` is
  asked once; an older CLI runs as before.
- **Child processes no longer inherit the orchestrator's variables.**
  Coding agents, gates and setup commands are spawned without `LLM4TS_*`
  and `_` (the llm4ts binary's path), so an agent listing its environment
  is not pointed at the tool running it. The standard `OTEL_*` variables
  still pass, for tools with telemetry of their own.

## 2.35.3

Parallel calls of one role say what each is for.

- **Parallel reviewer leases say which lens.** A task review asks its
  lenses (adversarial, correctness, readability, tests) at once, and each
  takes its own reviewer lease, so the roster printed the same
  `takes reviewer for <story>` line four times. Each lease now names its
  purpose, e.g. `roster: topolino takes reviewer for home · adversarial lens`
  (adversarial votes add `· vote 2 of 3`), and so does the roster's waiting
  line. Each review round opens with one line naming its lenses, e.g.
  `review round 1 of "<task>": 4 lenses in parallel (…)`.

## 2.35.2

`epic-stories` says why it runs fewer stories than it could, and every run
shows what each story is doing right now, so running and stuck look
different.

- **Why stories wait.** When fewer stories run than the cap allows, the run
  logs one line each time the picture changes:
  `epic <id>: 1 running (concurrency 6, 7 coder slot(s)) · 6 waiting on
dependencies: b ← a; c ← a, b; …`, and how many ready stories are waiting
  for a coder slot. A plan that chains its stories no longer looks like a
  stalled scheduler.
- **Running or stuck, at a glance.** Every piece of timed work now says
  when it starts, not only when it ends: a new `Began` event (kind and
  label, never content) from model calls, gate and setup commands, git
  steps, merges, and waits for the merge lock or a roster slot. The agent
  tree shows a story's work under way with its time (`14m02s · pnpm test`,
  `3m10s · coder call`, `waiting for merge lock`), so a long gate reads as
  running, never idle. A story with nothing said for `LLM4TS_IDLE_AFTER` is
  **quiet** while a model call is open (`⏸ quiet 5m00s · coder call open`)
  and **idle** only when nothing is under way. The run's own work outside
  any story (the epic's gates) shows on the header's `now` line; the classic
  view prints a line when each gate or setup command starts; `llm4ts
profile` names a gap by the work that began it.
- **The lane names its first steps.** A story's baseline gates (the gates on
  the commit it starts from) and its task planning are now stages, so
  `watch` shows `story <id>: baseline gates` or `story <id>: plan tasks`
  instead of `starting` while they run.

## 2.35.1

`epic-stories` under a roster runs as many stories as asked again.

- **Stories fill the roster's coder capacity.** The scheduler sized each
  launch by the coder slots free that instant, which running stories' review,
  judge and verifier calls hold for a moment, and looked again only when a
  story ended. With `--concurrency 6` and a large roster, one story ran and
  the rest of the roster idled. Launches are now sized by the round's coder
  capacity (slots on executors not out of the round, held or not), capped by
  `--concurrency`; a story launched while a call holds its slot waits in its
  lease for that call.
- **More stories start when the round grows.** A ready story waiting only
  for capacity starts as soon as an executor comes back from a cooldown, a
  health outage or a resume, not when the next running story ends. The
  roster gains `capacity(role)` and `capacityChanged(role, from)`, and
  `RosterView` carries both.

## 2.35.0

LLM spans that show what was asked and answered, on every seat.

- **Content on structured calls.** With `LLM4TS_OTEL_CONTENT=on`, only
  streamed seat calls carried `input.value`, `output.value` and
  `gen_ai.input/output.messages`; structured and scoring calls (planner,
  reviewer, judge, PR summary) opened LLM spans with usage only, so on CLI
  backends such as Gemini many spans showed no text. They now carry the
  prompt and the decoded reply as JSON, through the same redaction and caps.
  With content off, nothing changes.
- **`llm4ts run --otel-content off|on|full`.** Forwards
  `LLM4TS_OTEL_CONTENT`, so turning content on no longer needs an
  environment variable. The flag wins over the shell's value.

## 2.34.0

The rest of phase 3 (ADR 0028): the three port flows that make the
rulebook, the cross-file table and the oracle.

- **`port-guide`.** Dimension auditors (the pack's `## Audit` or a default
  list) read the rulebook against a few sample sources and propose rules;
  three refuters vote each finding down or let it stand; a trial port of the
  samples by the rules and again natively yields the differences the rulebook
  forgot. `.llm4ts/port/guide-audit.md` shows each kept rule as a diff behind
  `- [ ] Approved`; the next run appends them to `prompts/porting.md`.
- **`port-ledger`.** Every unit the pack's `## Ledger` regex names in a
  source file is classified with the line that proves it; unknown and
  low-confidence rows plus a fifth of the rest face three refuters; the
  table lands at `<specs-dir>/ledger.tsv`, committed, and `port-files` hands
  each implementer its own rows: trust the table over local guessing.
- **`port-tests`, the differential tier.** Every test file the pack's
  `## Differential` names runs once on the legacy build for a baseline, then
  on the target; pass means exit 0 and the same pass count; diverge, crash
  and hang become `.diag.md` files one fixer each reads as its only runtime
  evidence, with two adversarial votes and the oracle guard on the fix; one
  rebuild per round until green, `LLM4TS_PORT_TEST_ROUNDS`, or `Stalled`.
- **`tsc` diagnostics** (`- format: tsc`) and the **`scala-ts` pack**: the
  ZIO → Effect rulebook, an `effect-fidelity` lens, a pitfall card and a
  ledger of declarations, for the llm4zio parity pilot.

## 2.33.0

Phase 3 of the rewrite-grade loops (ADR 0028): the Bun port's third shape
of work, as a primitive and two flows.

- **A work queue.** `runQueue` in `@llm4ts/flow/WorkQueue`: items with a
  filesystem definition of done, worked in rounds under a concurrency cap;
  a failure, or work that leaves no output, is the next round's item; a
  round that finishes nothing ends typed `Stalled` (`no-progress`); one
  ledger line per item with its confidence and todo count; items are lanes
  for `llm4ts watch` and `profile`.
- **`port-files`.** Every source a porting pack matches is drafted at its
  target path by one implementer that reads the rulebook, the pitfall cards
  and exactly one source (no other sources, no build, no git), reviewed by
  two adversarial votes, fixed by a separate fixer, ending in a
  `PORT STATUS` trailer the ledger records. Batches of 100 (6 when led by a
  file over 2200 lines), a commit per round, resume by target existing.
  `LLM4TS_PORT_PILOT=n` ports n files and writes `.llm4ts/port/pilot.md`
  with rates and extrapolation behind `- [ ] Approved`; the full run waits
  for it.
- **`port-compile`.** The pack's `## Diagnostics` command runs once per
  round (`json` lines or `cargo` messages), what is red is grouped by unit,
  one fixer per unit edits only that unit, two votes review, the flow
  rebuilds and commits, until dry or `Stalled` after two rounds without a
  lower count.
- **The `port` kit** with the `zig-rust` reference pack: the rulebook
  distilled from Bun's porting guide, a `port-fidelity` lens, the
  `pitfalls-zig-rust` card with the four regressions the Bun port shipped,
  `cargo check --message-format=json` as the diagnostics command. Packs gain
  `target:`, `comment:` and `## Diagnostics`.

## 2.32.0

Release B of the rewrite-grade loops (ADR 0027): review that assumes the
code is wrong, a loop that notices when it stalls, and a retro that edits the
rules.

- **An adversarial lens, with votes.** `adversarialReviewer` joins the
  minimal set: its only job is reasons the diff does not work.
  `LLM4TS_REVIEW_VOTES` runs it that many times per round, merged in code
  (any Critical blocks, Warnings one per place, an Info needs two votes).
- **Rules with teeth, everywhere.** A shared preamble (no stubs, no skipped
  or deleted tests, no layering workaround, "a paragraph-long justification
  means the code is wrong") opens every lens and every judge rubric; a pack's
  `## Review rules` extends it or sets `preamble: off`; a repository without a
  pack puts its rules in `.llm4ts/review-rules.md`, loaded as one extra lens.
  Expect one review-cache miss per lens after upgrading.
- **A separate fixer.** `LLM4TS_REVIEW_FIXER=separate` sends findings to a
  fresh chat on the coder seat with the fixer brief ("apply the findings,
  nothing else, skip a wrong one and say so") and the story's carried notes;
  the implementer's chat never sees its own review.
- **Findings that cannot be placed move down, never out.** A Critical with no
  file becomes a Warning, a finding naming a file outside the diff an Info,
  each a `ReviewFindingDemoted` event.
- **A loop that goes nowhere ends, typed.** A fix round that leaves the diff
  byte-identical, a coder turn that repeats one tool call with the same
  arguments five times in a row (`LLM4TS_STALL_REPEATS`), or, when
  `LLM4TS_STALL_MINUTES` is set, a turn with no output for that long, end the
  task as `Stalled` with the signal in the story's reason (ADR 0027
  decision 11). `Chat.ask` fails with `FlowLlmError | Stalled`; a caller typed
  against `FlowError` is unchanged.
- **The retro edits the loop.** The digest ends with a Signatures section when
  a pattern repeats across stories (gaming the oracle guard caught, the same
  reviewer finding in two stories, fabricated status in two); the seat may
  answer with `rules`, structured `append-rule` or `replace-section` edits
  to `.llm4ts/review-rules.md`, a pack's reviewers, `pack.md`, `lessons.md`
  or a pitfall card. The report shows each as a diff; the next run applies
  approved ones from the JSON and marks the report (ADR 0027 decision 12,
  amending ADR 0023).

## 2.31.1

- **A story's reviewer no longer waits for a paused executor while its own
  has a slot free.** A story coding on codex (two slots, one kept for
  reasoning) with claude, the only other reviewer, paused by the operator
  sat at "waiting for an executor to take reviewer: claude paused until …"
  for hours. The roster leased reasoning calls only off the story's own
  executor, for independence, and waited out any exclusion. A reasoning
  call now waits only for another call to end: when every other executor
  that takes the role is out of the round, or held by a coder, the story's
  own executor takes the call — on a free slot of its own when it has one,
  as an ordinary lease, else without a slot — and the trace says so: "codex
  takes reviewer for … on its own slot — not independent (every other
  executor that takes reviewer is out of the round)". Independence is
  decided per call, so the next review goes back to claude the moment it
  returns. `Lease.because`, `independenceBlocked` on the roster; ADR 0019
  amended.
- **claude's session limit takes it out of the round.** "You've hit your
  session limit · resets 8:20am (Europe/Rome)" was read as a plain provider
  error: retried three times on claude, then it failed the story. It is now
  a typed usage limit — any claude "… limit" line with a reset time, read in
  the zone claude states, or without one for the default cooldown — so the
  roster excludes claude until the reset and the call moves at once to the
  next executor that takes the role: another one, or the story's own on a
  free slot of its own, else a wait for the first to return. Nothing is
  retried on an executor that is out of quota.

## 2.31.0

Release A of the rewrite-grade loops (ADR 0027,
`docs/research/rewrite-grade-loops-plan.md`): gates with a memory, an oracle
guard, one autonomy contract, evidence checked against the transcript, and a
light fixture to compare releases on.

- **A story is charged only with the gate failures it caused.** The gates'
  result on the epic head is recorded as a baseline at run start and after
  every merge; failing lines already on the base are listed once as inherited
  (in the story findings and an "Inherited gate failures" section of the
  report) and never block; a test-gate line red once and green on one rerun
  is flaky and reported. The post-merge epic gate undoes a merge only for new
  failures, so an epic on a red base can merge. `implementPlanFlow` takes a
  `baseline` option for the same per task.
- **A gate has a timeout and a class.** `LLM4TS_GATE_TIMEOUT` (default 1200
  seconds) kills a hung gate and reports it as `hang`; a signal exit is
  `crash`.
- **Gate output is a file.** `stories/<id>/gates/<n>-<command>.log` in the
  run's state folder; the fix prompt carries its tail (`LLM4TS_GATE_TAIL_CHARS`,
  default 4000) and, for CLI coders, its path, as the coder's only runtime
  evidence. `--land` compacts logs to failing lines and deletes baselines.
- `gatesIn` moved from the epic-stories lib to `@llm4ts/flow/Gates`; the
  lib's `inAppDir` now forwards the lane and log arguments it used to drop.
- **No deleted or skipped tests without saying so.** The oracle guard
  (ADR 0027 decision 4) fails a gate round whose diff deletes a test file or
  adds a skip or focus marker, naming the file and line, and whose test gate
  passes fewer tests than the base when both counts are known. A story
  declares `testsChange: true` when changing tests is its job (the planner is
  told when); `sdd` and `modernize-implement` declare it for the red-tests
  task. Packs extend the test-file pattern and markers in a `## Oracle`
  section. Stories written before this release hash unchanged.
- **One autonomy contract, three profiles.** Every built-in coder prompt
  opens with the same paragraph from `@llm4ts/flow/AutonomyContract`
  (ADR 0027 decision 5); a roster entry picks `"contract": "full" | "minimal"
| "off"` per executor.
- **Evidence, not assertion.** The coder's `## Findings` ends with
  `verified: <command>` lines and a `confidence:` line; with transcripts on,
  each claim is checked against the tool calls the transcript shows for that
  task (ADR 0027 decision 6). A command that never ran is a `fabricated
status` Warning in the story findings, an evidence note the judge reads
  with the diff, an `EvidenceChecked` event, a profile counter per story and
  a finding ("the coder claimed 2 verification commands that never ran"),
  and a line in the retro digest. API coders are reported as unchecked.
- **A light fixture to compare releases on.** `examples/seed.sh epic` seeds
  a ten-file TypeScript repository with a fixed three-story plan and the
  failure modes this release targets planted on purpose (an inherited red
  test, a skipped test to restore, a story that must change an expectation);
  `examples/epic-light.roster.json` and `docs/harness-evals/README.md` hold
  the roster and the before/after protocol.

## 2.30.1

- **Spans reach Phoenix.** The exporter now sends OTLP **protobuf**, the
  encoding Phoenix accepts; 2.30.0 sent JSON, which Phoenix's traces endpoint
  answers with `415 Unsupported content type`, and Effect's exporter then
  dropped every batch for a minute at debug level — a run printed the Phoenix
  header and nothing arrived. Protobuf is OTLP/HTTP's default and every
  collector takes it. The start-of-run probe now POSTs an empty protobuf
  batch and trusts only a 2xx (Phoenix answered the old OPTIONS probe with
  405, which looked like "answers"), so a rejecting endpoint warns at once.
  Verified against a live Phoenix.

## 2.30.0

A run in Phoenix, Langfuse or any OpenTelemetry backend (ADR 0026).

- **`llm4ts run --otel`** exports spans to a local Arize Phoenix at
  `localhost:6006`; `OTEL_EXPORTER_OTLP_ENDPOINT` sends traces and metrics to
  any collector instead, every `OTEL_*` variable honoured. Effect's own OTLP
  exporter: no SDK, no new dependency.
- **One trace per story** (an AGENT span linked to the run's CHAIN span),
  tasks and merges as CHAIN spans, every seat call an LLM span with
  `gen_ai.*` tokens and the model name, harness tool calls as TOOL children
  of it (opened on `tool_use`, closed on `tool_result`), gates as TOOL spans,
  judge rounds as EVALUATOR spans carrying the dimension scores.
  `session.id` groups a run; `llm4ts.story`, `llm4ts.epic`, `llm4ts.role`,
  `llm4ts.executor` ride on every span. Effect's own function spans stay
  unexported, so a trace shows the flow, not the call stack.
- **Content stays home** unless `LLM4TS_OTEL_CONTENT=on` (prompts, replies,
  tool I/O; redacted, capped) or `full` (the system prompt too).
- **Costs**: exported only when the backend reported one; estimated usage is
  exported with the real model name and `llm4ts.usage.estimated=true`.
- **`llm4ts doctor`** prints where spans go and whether the endpoint answers.
- `@llm4ts/core/observability/{Tracing,Metrics,MeteredLlmService,StructuredLogger}`
  are deprecated; removal in the next major.

## 2.29.0

Why an `epic-stories` epic takes days with a CLI coder, and what now tells it
where to go (ADR 0025).

- **The planner sees the repository.** A deterministic orientation digest of
  the epic checkout's tracked files — folders with counts, small folders in
  full, package scripts, where tests live — goes to the planner and to every
  coder's system prompt, under `LLM4TS_ORIENTATION_CHARS` (default 8000, `0`
  to leave it out). No model call.
- **Stories name what to read first.** `readFirst` paths chosen by the
  planner; those not in the repository are dropped with a note; the rest open
  the coder's starting code before the shared read-only files.
- **Stories say what done looks like.** `acceptance` criteria from the
  planner: the coder sees them as "Done when", its task plan names the
  criterion each task satisfies, and the judge's `provides` dimension scores
  against them. Plans written earlier parse unchanged and keep every hash.
- **Findings travel between tasks.** Each task's reply ends with a short
  `## Findings` section, kept at `stories/<id>.notes.md` and prepended to the
  next task's prompt, so a six-task story explores once, not six times
  (`implementPlanFlow({ carry })`).
- **`llm4ts profile` shows coder work per story**: tool calls by kind, the
  tasks the coder gave itself, and the explore calls and time from its first
  task to its first edit — "16 explore calls and 8m00s before the coder's
  first edit".
- **Transcripts are on by default for epic-stories** (`LLM4TS_TRANSCRIPT=off`
  turns them off); `--land` compacts them to their shape instead of deleting
  them, so a slow story stays explainable without keeping customer code.
- Reviewed before release: unsafe `readFirst` anchors (`../x`, `/abs`, `.`)
  are dropped before git sees them, in refine rounds too; anchors take at
  most half of the starting-code budget; a changed story entry drops its
  carried notes; the profile's first-edit clock starts at the coder's first
  task and the "found its way" finding needs real explore calls; a
  `## Findings:` heading with a colon is read; findings given on the
  confirmation turn are kept; `build/` and `out/` are noise only at the top
  level; an empty `LLM4TS_ORIENTATION_CHARS` or `LLM4TS_STORY_CONTEXT_CHARS`
  means the default; `--land` reports unreadable transcript lines it dropped;
  a retro digest says when its transcripts are compacted.

## 2.28.1

- **A saturated roster no longer stalls `epic-stories`.** With executors
  whose every slot a coder may hold (one slot each, or `coderSlots` equal to
  `slots`), the default concurrency fills the roster with story coders, and
  each story's reviewer, judge and verifier call — which avoids its own
  coder for independence — waited for another story to end, while that
  story waited the same way: the run sat at "waiting for an executor to take
  reviewer: one busy; two busy" for good. The roster now borrows the
  context's own coder executor (whose coder is idle during the call) not
  only when nobody else can ever take the role, but also when every
  executor in the round that could is held by a coder, and says which:
  "not independent (every other executor that takes reviewer is held by a
  coder)". A call in flight on another executor is still waited for; an
  executor out of the round is never borrowed to sidestep a coder (its
  story will free a slot). Borrowing moves from the seat into the roster
  (`LeaseOptions.borrow`, `Lease.borrowed`, `coderHeld`), and a borrowed
  lease is released like any other, so the agent tree stops counting it
  forever. ADR 0019 amended.

## 2.28.0

The soap-ace flows in a locked-down bank network (ADR 0024).

- **One profile per environment.** `auth.<env>.json` beside `auth.json` under
  `.llm4ts/soap/<service>/`, selected by `LLM4TS_SOAP_ENV` or `-- --env`; a
  named environment without a file is an error. Every soap flow prints the
  file it loaded.
- **Explicit proxies, per side.** `proxy: { url, noProxy, auth }` or
  `"none"` on `fetch`, `call` and `sts`; the transport tunnels with HTTP
  CONNECT and never reads the proxy environment variables (`check` lists
  them as set-and-ignored). A refused tunnel is a `proxy` transport error.
- **CA material adds to the system roots.** `tls.ca` (PEM file) and
  `tls.caDir` (directory) are appended to Node's roots, `tls.trust:
"ca-only"` keeps only them, `tls.servername` names the host; pinned
  material is trusted as captured. Verification is never switched off.
- **`soap-sample "trust call|fetch|sts"`** reads the chain the endpoint
  presents without sending anything, prints subject, issuer, validity and
  SHA-256 per certificate and whether the system already trusts it, asks
  (`-- --yes` headless), and on yes writes `trust/<host>.pem` and sets the
  side's `tls.ca`. A changed certificate is shown as a replacement.
- **SAML tokens from an STS.** With an `sts` section every call first
  obtains a bearer token: `"sts init"` writes `sts.request.xml`, a WS-Trust
  1.3 Issue template the kit fills (`{{username}}`, `{{password}}`,
  `{{created}}`, `{{expires}}`, `{{nonce}}`, `{{appliesTo}}`); the first
  element named `sts.token.element` (default `Assertion`) is carried as
  the raw bytes of the response, so a signature survives, inside
  `wsse:Security` after the `wsu:Timestamp` and the UsernameToken. Held in
  memory for the run, renewed before `NotOnOrAfter`, never persisted.
- **`soap-sample "check"`** prints the selected profile as decisions, with
  no network.
- New skill `skills/configuring-soap-flows`: the order of operations in a
  locked-down environment, the profile shape, and what each error asks for.
- For kit authors: `SoapTransportShape` gains `peerChain`;
  `SoapHttpRequest` gains `proxy`; `ResolvedSide` gains `proxy`;
  `securityHeader` replaces `usernameTokenHeader` (kept as a wrapper);
  `CallOptions.token` takes a `TokenSource`; parsed XML elements carry a
  `span`.

## 2.27.0

- **`epic-retro`: a run's failures become proposed fixes behind an
  approval** (ADR 0023). After a red `epic-stories` run, which now prints
  the command, `llm4ts run epic-retro --repo <target> -- --epic <id>`
  digests what the run left behind — the trace, its transcripts when it
  was started with `--transcript`, the board, the report, and each story's
  plan, findings and judge verdict — into `retro/<runId>.digest.md`
  (written first; `LLM4TS_RETRO_CHARS`, default 60 000), and asks the
  read-only judge seat for one typed proposal: per failed or waiting story
  a diagnosis and exactly one fix — tasks appended to its plan, an edit to
  its entry in `plan.md` (which restarts it from a fresh worktree), a
  refine round, or nothing — plus run advice and, only where llm4ts itself
  misbehaved, advice for the library in `retro/<runId>-library.md`. Code
  validates the proposal (unknown stories, paths outside the repository,
  tasks for a story that never planned, edits that change nothing are
  dropped and listed) and writes `retro/<runId>.md`, ending in
  `- [ ] Approved`.
- **Tick it and rerun.** Before any story runs, `epic-stories` applies the
  approved, unapplied retros from their JSON: tasks as `Retro <runId>:
  <title>` on the story's plan, story edits saved to `plan.md` so the
  executor restarts that story; the report gets `- [x] Applied <date>` and
  the run says what changed. Unapproved reports are ignored; one whose
  proposal no longer fits the plan is skipped with a note. `--plan-only`,
  refine planning and `--land` apply nothing.
- For flow authors: `@llm4ts/flow/Retro` (digest, proposal schema,
  validation, report, apply) and `flows/lib/epic-retro.ts`. Additive.

## 2.26.0

Follow-up to 2.25.0 from the same live `epic-stories` run with the Gemini
CLI: judge and review seats failed, and every restart started over.

- **Gemini judges answer instead of planning.** Gemini's plan mode replaces
  the system prompt with a planning workflow (explore the codebase, consult
  the user, save a plan), so a read-only judge asked for JSON over a diff
  explored the worktree and often ended without an answer. Read-only Gemini
  seats now run headless in `--approval-mode default`: Gemini's own write
  policy denies the shell and every write tool when non-interactive, and the
  model keeps its agent prompt. Plan mode stays only under a sandbox (ADR
  0010 amendment). Checked on Gemini CLI 0.47.0 and 0.62.0.
- **Reviewers and the judge are told the diff is the whole subject**, with
  nothing to explore or run.
- **Findings survive a rerun.** Per story under
  `.llm4ts/epics/<epic>/stories/`: `<id>.findings.md` lists every review
  round of every task and every judge round with scores and issues, for
  people to read; `<id>.judge.json` keeps the judge's last verdict beside a
  fingerprint of what it judged, and a rerun's first judge round reuses it
  on an unchanged diff instead of asking again (the round after a revision
  always asks, and says `reused` on the events when it did not); each review
  lens's answer is kept the same way under `<id>.review/`, so a rerun over
  the same change asks nothing. Uncleared findings remain the `Revision n`
  tasks on the story plan.
- For flow authors: `reviewAndFixLoop` takes `cache` and `onRound`,
  `implementPlanFlow` takes `reviewCache` and `onReview`, and
  `@llm4ts/flow/ReviewCache` exports `fingerprintOf` and the generic
  `cachedValue`. All additive.

## 2.25.0

Two findings from a live `epic-stories` run with the Gemini CLI on a
J2EE-to-Next.js conversion.

- **Judge seats read, never act.** The story judge was reading the llm4ts
  source: without a roster it was the reasoner seat itself, running Gemini
  with `-y`. The runner now derives the judgment seat from a CLI reasoner
  with its tools taken away (`readOnly`) and exposes it as `context.judge`;
  the story rubric judge and derived judgments use it. A roster's judge
  role was already read-only. An API reasoner has no tools to take, so such
  a run resolves nothing extra.
- **Gemini read-only is enforced, from 0.37.0.** Gemini CLI's plan mode has
  been a policy-engine deny of every non-read-only tool since 0.26.0 and
  left `experimental.plan` in 0.37.0; its file tools refuse paths outside
  the workspace. The connector grades `readOnlyEnforcement: "enforced"` and
  refuses a read-only seat on an older CLI before its first turn, naming
  the version (ADR 0010 amendment). `examples/gemini-read-only-smoke.ts`
  checks the boundary live.
- **Gemini gets the seat's env and turn limit.** A roster `env` and a
  `turnLimit` were dropped on the way to the gemini process; the turn limit
  now reaches it as `model.maxSessionTurns` through a settings file that
  lives as long as the turn.
- **Node preflight for gates.** Gates run on the `node` on the PATH that
  launched `llm4ts`, not the one the application pins, and a mismatch was a
  red first story that said nothing about Node. `epic-stories`, the
  `convert-*` flows and `modernize-implement` now compare that node with
  `.nvmrc`, `.node-version` and `package.json` `engines.node` before the
  first gate and stop naming both versions and the pinning file; pnpm's
  `use-node-version` in `.npmrc` passes outright. `llm4ts doctor` reports
  the same under `gates:`. `LLM4TS_NODE_CHECK=off` skips it.
- The `j2ee-nextjs` Next.js scaffold and demo fixture pin Node 22 and carry
  a commented `use-node-version` in `.npmrc`; the demo preflight checks for
  Node 22; the RUNBOOK and kit README explain wrapping pack gates in a
  version manager (`fnm exec --using=.nvmrc pnpm lint`).
- **Breaking for implementers of `GeminiCliExecutorShape`:**
  `checkGeminiInstalled` answers the CLI's version text, and
  `makeNodeGeminiCliExecutor` takes a `TemporaryFilesShape`. Hand-built
  `FlowContextShape` values may add the optional `judge` seat.

## 2.24.0

- **Transcripts: what each seat is told and answers.** `llm4ts run …
--transcript` (`LLM4TS_TRANSCRIPT=on`) records every seat call under
  `.llm4ts/transcripts/<run-id>/`, one file per story: the input (a chat's
  system prompt and messages on its first call, then only what is new), the
  reply as it streams, each tool call and its result. Secrets are redacted,
  parts capped, files owner-only. Off by default; never in the trace, so the
  trace and `llm4ts profile` stay content-free. `--land` deletes the epic's
  earlier runs' transcripts.
- **Tail them while they happen.** In the agent tree (`--ui tree` and
  `llm4ts watch`), select a story or an executor and press `t`: its transcript
  replaces the boxes and follows the end; `r` filters by role, `PgUp`/`PgDn`
  scroll, `esc` closes. `llm4ts watch --tail <story|executor>` prints it like
  `tail -f`.
- The claude, codex and pi parsers carry each tool's output on its end chunk
  (for transcripts only).

## 2.23.0

Fewer, cheaper coder steps in `epic-stories`, and a profile that shows them.

- **The coder no longer re-runs the gates.** Every story coder's system
  prompt says the flow runs typecheck, lint and the tests after each task
  and hands failures back, so it runs at most the one test file covering its
  change. Traces showed coders re-running `pnpm test`/`typecheck` many times
  per task, each a model round trip plus a slow command.
- **The coder starts with the code in front of it.** Its system prompt now
  carries the code the story starts from: the shared read-only files it
  uses, then its owned files, each capped, within `contextChars` (default
  40 000 characters; `LLM4TS_STORY_CONTEXT_CHARS`, 0 to leave it out). This
  replaces the `ls`/`find`/`grep`/`cat` round trips coders spent exploring.
- **`llm4ts profile`** adds steps per coder turn and the model's time per
  step (each tool call is a round trip), and coder tool time by kind of work
  (explore, edit, test, build, install, git, other). The kind is worked out
  where the tool runs; only its name is kept, so the report stays
  content-free.
- **Breaking for implementers of `GitToolShape`:** it gains `listFiles`
  (`git ls-files`). Code that only calls the git tool is unaffected.

## 2.22.2

- **Less "unaccounted" in `llm4ts profile`.** Time that was measured but
  could not be placed in a story, and work nothing timed:
  - The story judge and the BLOCKED_ON verifier run on the story's own seat,
    so their calls count for the story, under their own roles (`judge`,
    `verifier`). Before, without a roster, they ran on the run's reasoning
    seat and their time landed outside every story.
  - Git operations are timed by name (`git commitAll`, `git merge`, …),
    shown as "git + merge".
  - Typed-judgment calls are timed as `judgment`.
- **A coder turn still running counts as model time.** Profiling a live run,
  a turn whose tool calls are recorded but which has not ended (one long
  Gemini turn) was all "unaccounted"; it now shows as model time in progress,
  less its tools, with a finding: "a coder turn still running for 15m00s
  (42 tool calls so far)".
- **The report explains what is left:** per story, the largest stretches no
  timing covers, named by the kinds of events around them ("3m40s between a
  review round and a judge verdict"), and the time timed outside any story.
  Still content-free.

## 2.22.1

- **A story whose branch has no changes is verified, not failed.** The
  story judge reads the current code of the story's owned paths on the epic
  branch and decides whether the story is already in place. If it is, the
  story is done ("verified already in place"), with nothing to merge, and
  its dependents go ahead. Before, it failed with "the story branch has no
  changes against the epic branch", even when an earlier story or run had
  already done the work.
- **Judge findings become a revision task.** When the judge finds gaps (on a
  story's changes or on its existing code), they are added to the story's
  plan as `Revision n: close the judge's findings` and run by the task loop
  like any other task: coder, review, gates, commit. Before, the coder got
  one direct turn with no review. A story still short after its revisions
  (`judgeRounds`, default 2: one revision) fails with the findings.
- The story judge seam takes an optional fourth argument, `subject`
  (`"diff"` or `"code"`); both built-in judges word their prompt for it.

## 2.22.0

- **Where the time goes.** A run now records how long things take, and
  `llm4ts profile [trace | --epic id] [--json]` reports it.
  - A `Timed` flow event (`model`, `tool`, `gate`, `git`, `merge`, `wait`)
    is published when the timed thing ends. Every seat call is timed under
    its role with its time to first output; the coder's tools from start to
    end (the claude, codex, pi and gemini parsers now mark a tool's end);
    each gate command with its story and exit code; merges, the merge lock
    and roster waits. The Gemini CLI's own API and tool time is kept.
  - The report splits each story into model, coder tools, gates, merge,
    waiting and unaccounted time, with model calls by role and executor,
    gates by command, turns and prompt growth, queueing before start, and
    the three biggest sinks first. It is content-free. Older traces are
    estimated from gaps and say so.
  - The agent tree shows each story's current activity and its duration,
    marks a story idle after `LLM4TS_IDLE_AFTER` (default 2m) without events,
    adds `turns · avg · gates` per story and the run's time split.
- **Gemini CLI:** `gemini --version` runs once per provider instead of
  before every turn (a second Node start-up per turn; docs/parity.md).
- `StoriesOptions.gates` and `setup` take the story's lane events as an
  optional second argument, so a gate's timing names its story.

## 2.21.1

- **No more flicker in the agent tree** (`--ui tree`, `llm4ts watch`),
  notably under tmux and in git bash on Windows. A redraw no longer clears
  the screen: after the first paint only the rows that changed are
  rewritten, an unchanged frame sends nothing, and each paint is one
  synchronized update (`ESC[?2026h … l`) for terminals that support it.
  Auto-wrap is off while the tree has the screen, so a full-width last row
  never scrolls. A resize or a prompt brings one full repaint.

## 2.21.0

- **Effect 4.0.0 (stable).** Every `effect` and `@effect/*` pin moves from
  `4.0.0-rc.115` to `4.0.0`, including the packages' exact `effect` peer
  dependency: an application that embeds `@llm4ts/*` moves to Effect 4.0.0
  with it. No llm4ts API changes.
  - The shell's CLI and prompts import the now-stable `effect/cli` (was
    `effect/unstable/cli`).
  - `Stream.scan` takes a lazy initial value (`withSnapshots`).
  - The internet-banking portal fixture imports `effect/http` and
    `effect/http-api` (was `effect/unstable/http`, `effect/unstable/httpapi`);
    its generated OpenAPI document is unchanged apart from key order.

## 2.20.0

- The **agent tree** (ADR 0022): a full-screen view of a running flow — the
  orchestrator, the judge's latest verdict with its scores, one box per
  story in flight with the executor that holds it, the other stories as
  status chips, the judge seat, a session log, tokens and estimated cost.
  - `llm4ts run <flow> --ui tree` (`LLM4TS_UI=tree`) shows it during the
    run; `q` returns to the classic view, which stays the default.
  - `llm4ts watch [trace] [--epic id] [--replay] [--speed n]` draws it from
    a trace: live, finished, or replayed on the trace's timestamps.
  - A short terminal shrinks the session log first, then drops it; the
    story boxes and status lines stay.
  - `@llm4ts/runner/AgentTree` is the pure core (`reduceTree`,
    `renderTree`, `onTreeKey`, `treeInputsOfTrace`);
    `@llm4ts/runner/AgentTreeSurface` and `@llm4ts/runner/Watch` host it.
- New flow events, additive (the trace stays schema version 1):
  - `ExecutorLeased`, `ExecutorReleased`, `ExecutorExcluded`,
    `ExecutorResumed`, `ExecutorHandedOver` replace the roster's
    `roster: …` Info lines; `rosterEventMessage` gives the classic
    terminal the same words.
  - `StoryJudged` on every judge round; a story judge may return a
    `StoryVerdict` (a `ReviewResult` with the rubric's scores), as the
    rubric judge of `epic-stories` now does.
- The trace ends with a `RunEnded` line (completed, failed, interrupted);
  the root `FlowContext` carries `trace` (run id and path), and
  `epic-stories` records each run in `.llm4ts/epics/<id>/runs.jsonl`
  (`@llm4ts/flow/EpicRuns`).

## 2.19.0

- **Refine rounds** for `epic-stories` (ADR 0021): feedback on a finished,
  not yet landed epic becomes a round of follow-up stories on the same epic
  branch.
  - `epic-stories -- --refine "<feedback>"` has the reasoning seat read the
    branch and plan follow-up stories; items it cannot place come back as a
    **not planned** list with the question to answer, never as guesses.
  - A round is its own story plan in `.llm4ts/epics/<epic>/rounds/<n>/`
    (`feedback.md`, `plan.md`, `not-planned.md`, its states, board and
    report), run by the unchanged story executor. Follow-up stories may
    claim files that merged stories own; ids are prefixed `r<n>-`.
  - `--refine --plan-only` plans and stops; a plain rerun finishes the open
    round. A round starts only when everything before it is merged.
  - `--land` waits for the rounds and cleans up after them; `--list` and
    the coverage ledger's progress count them.
  - `@llm4ts/flow/RefineRound`: `runAction`, `assembleRound`,
    `RefineProposal`; `LandOptions.rounds`; the typed `RefineRefused`.
    Without `--refine` and without round folders nothing changes.

## 2.18.0

- The **coverage ledger** for `epic-design`: the epic briefs of a target
  repository are read together, against the whole legacy extract pack.
  - `epic-design -- --coverage` writes `.llm4ts/epics/coverage.md` with no
    model call: scenarios accounted for, delivered and remaining, a table
    per program, conflicts between approved briefs, scenarios still
    deferred, unclaimed ones, draft proposals and stale citations.
  - A new brief inherits what the approved briefs of other epics decided:
    dropped and provided scenarios are not restated and count towards
    completeness, owned ones are not proposed again, deferred ones are
    offered. Drafts bind nothing.
  - Two new checks, `AlreadyOwned` and `ContradictsBrief`, raised as
    `[check]` open points naming the other epic and overridable with
    `keep: <why>`.
  - `@llm4ts/flow/CoverageLedger`: `buildLedger`, `inheritedFrom`,
    `renderLedger`. With a single brief in a repository nothing changes.
- Docs: `docs/vertex-service-account.md`, a guide to running flows on
  Google Vertex AI with a service-account key: which CLI harnesses accept
  it (Claude Code, Gemini CLI, opencode, pi; not Codex), the variables each
  reads, and an executor roster that combines them
  (`examples/vertex/roster.example.json`, loaded by a test so the guide and
  the loader cannot drift).

## 2.17.0

- New flow `epic-design`: from a legacy `modernize-extract` pack and a
  target repository to an approved **epic brief** that `epic-stories` plans
  from. Give it the epic in a sentence and `LLM4TS_LEGACY_REPO`; it selects
  the relevant legacy programs, proposes what the epic carries over, drops,
  finds already provided by the target or defers, and writes
  `.llm4ts/epics/<epic-id>/brief.md`. The file is the state: answer its open
  points, write feedback, rerun to revise, set `Status: approved` to
  approve. Every citation and pointer is checked, every scenario of a
  considered program must have one disposition, and what a fix round cannot
  clear is raised as a `[check]` open point.
- `epic-stories` (and `epic-stories-board`) plan from an approved brief in
  the epic's folder: `--epic <id>` finds a folder that holds a brief and no
  plan yet, the planner reads the brief in place of the one-line epic, and
  a draft brief stops the run. Without a brief nothing changes.
- `@llm4ts/flow/EpicBrief`: the brief's schema, parser, renderer and checks.

## 2.16.0

- `soap-ace`: new flow `soap-explore`, one command from a WSDL to a
  design draft. It discovers the service, writes a `happy-path` request for
  every operation, probes the read operations once in producer-first
  order (a value one response returns seeds the next request), writes the
  analyses and the 1:1 mapping, drafts the REST design (check plus one
  revise round), and writes `explore.md` with the next command for every
  gap. A rerun continues where the last one stopped; `--refresh`
  re-probes, `--no-design` skips drafting.
  - Only reads are called. Without `auth.json` nothing is. Before
    `operations.md` is confirmed, an operation is probed only in dev or
    test, and only when the file, the name heuristic and the judgment seat
    all say read. Mutating operations are never called.
  - Chained values stay in memory; request files on disk keep the masked
    form. `callOperation` gains an in-memory request and returns the
    response payload, live and masked.
  - Spec: `specs/pending/soap-explore.md`.

## 2.15.0

- `epic-stories-board`: a fork of `epic-stories` whose story judge is a
  blackboard ruleset (`flows/lib/story-board.ts`): four Score judgments,
  `decide`, and a company-editable bar (score ≥ 1.5 and `act` on every
  dimension). The run is a `BlackboardRun` trace event; answers are logged
  under the `story-board` judgment consumer. `epic-stories` is unchanged;
  its program is now `runEpicStories({ storyJudge })`.
- `@llm4ts/flow/Blackboard`: `decideRule`, `answerKey`/`decisionKey`,
  `publishBlackboardRun`, `runErrorToFlowError`.

## 2.14.0

- New primitive `@llm4ts/core/blackboard/*` (ADR 0020): a typed blackboard
  where company-written rules and `Judgment`-backed rules post facts until
  a decision is produced. `makeKey`, `on`/`all`/`when`, `derive`/`rule`/
  `judge`, `makeRuleset` (validated when built, unreachable rules pruned),
  `runRuleset` (forward chaining to quiescence, a firing trace, typed
  errors that name the waiting rules). No flow uses it yet.

## 2.13.1

- `soap-ace`: the kit's XSD reading and request validation, fixed after
  an in-depth review. Each of the 38 bugs has a regression test
  (`DeepReviewXsd.test.ts`, `DeepReviewInstance.test.ts`).
  - Invalid requests that were accepted, and would have been sent, are now
    rejected:
    - integers outside their type's range, with exact comparisons beyond
      2^53 and for exponent-form floats and doubles;
    - impossible dates and times;
    - malformed durations, `g*` values and base64;
    - `fixed` values;
    - facets lost from `simpleContent` restrictions and from inline
      anonymous bases;
    - half of an optional sequence;
    - two branches of a nested choice.
  - Patterns follow XSD regex syntax (`\-`, `\p{IsBlock}`, class
    subtraction). A pattern that cannot be translated is reported instead
    of accepting every value. `\$` is not an XSD escape, so a pattern
    using it is now reported.
  - Serialization:
    - a repeating sequence is written as interleaved groups;
    - a namespaced attribute, or one under
      `attributeFormDefault="qualified"`, gets a declared prefix;
    - `\r` survives as `&#13;`.
  - Valid requests that were rejected now pass: repeating and emptiable
    choices, `nillable="1"`, `totalDigits` with a leading zero, `length` on
    binary types (counted in octets), values with whitespace around them,
    and a simple-typed root element.
  - Reading a response reports children out of order and elements inside a
    simple value.
  - The catalog:
    - resolves global attribute refs;
    - keeps a `complexContent` restriction's base attributes;
    - models list types;
    - follows `xs:redefine` and reports each redefinition;
    - keeps same-named inline types apart.
  - New catalog keys are optional; a `catalog.json` written by 2.13.0
    still loads.

## 2.13.0

- New built-in kit `soap-ace`: SOAP services to REST APIs on IBM ACE 12.
  Four flows take a WSDL (file or URL, with auth from `env:`/`file:`
  references) to an ACE implementation plan that `epic-stories` runs
  unchanged:
  - `soap-discover <wsdl>` catalogs the WSDL/XSD and classifies the
    operations as read or mutating. Only document/literal bindings are
    kept; the rest are recorded as open questions.
  - `soap-sample` authors requests, imports SoapUI projects and calls the
    service over mTLS. Mutating operations are called only after an opt-in,
    and a request that fails the XSD is never sent. Every sample is masked
    before it is written, with pseudonyms that stay valid (IBAN, codice
    fiscale, partita IVA, PAN).
  - `soap-design` analyses responses, then drafts, revises and checks a 1:1
    REST design, and projects OpenAPI 3.1 (plus 3.0.3 for ACE).
  - `soap-epic` seeds the ACE repository (contracts, stubs, house rules,
    gate scripts) and writes the story plan. `soap-epic doctor` checks the
    local ACE install.
  - It ships with the `ace12-rest` pack, the `ace12-rest-api` scaffold,
    ESQL pattern cards and a `demo-bank-soap` rehearsal fixture. The ACE
    gate commands follow the ACE 12.0.7+ documentation but have not been
    run against a real ACE install yet; `LLM4TS_GATES` overrides them.
- `epic-stories` default gates follow the application's `package.json`:
  `pnpm typecheck`, `lint`, `test` and `build` run only when the app defines
  that script, and the run prints the gates in force. A Next.js app without
  a `typecheck` script failed every merge with
  `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "typecheck" not found`.
  `LLM4TS_GATES` still overrides.

## 2.12.0

- `epic-stories` supports an application in a subfolder (a Next.js app under
  `frontend/`). Worktree setup, the gates (per task, per story and on
  landing) run in `LLM4TS_APP_DIR`; unset, a repository without a root
  `package.json` uses its one first-level subfolder that has one. Before,
  such a repository failed every story at setup with
  `ERR_PNPM_NO_PKG_MANIFEST`; that error now names `LLM4TS_APP_DIR`.
- `LLM4TS_SETUP_AGENT=1` adds an agentic fallback to worktree setup: a
  failed setup gets one coder turn to make the worktree ready, then setup
  runs again as the check (`StoriesOptions.setupAgent`, off by default).

## 2.11.0

- `epic-stories` chooses its epic explicitly. `--list` shows this
  repository's epics: id, stories merged out of total, and whether each has
  landed. `--epic <id>` works on one by id (the plan's id or its folder
  name) without retyping its text. With neither text nor `--epic`, the run
  takes the one epic not landed yet. When several are open, or every epic
  has landed, it stops with the list rather than guessing. The flow's
  built-in demo text is used only when the repository has no epic yet.
- Landing cleans up after itself. The story worktrees are removed, but a
  worktree with uncommitted work is kept. Story branches fully merged into
  the target are deleted. What was kept is named. The epic's record stays
  (plan, board, report, story states, traces), and a `landed.json` records
  the landing. `--keep-worktrees` keeps everything.

## 2.10.0

- `epic-stories --land[=<branch>]` lands a finished epic on `main` (or
  `<branch>`) and runs no stories:
  - it refuses while any story is unmerged (`EpicIncomplete`);
  - it merges the target into the epic branch first, without committing, so
    conflicts are resolved on the epic side;
  - the coder resolves conflicts and red gates for up to three rounds;
  - only a green epic reaches the target, as one merge commit;
  - a loop that gives up rolls the epic branch back and leaves the target
    untouched (`LandingFailed`).

  New library pieces: `@llm4ts/flow/Landing` (`landEpic`) and
  `GitTool.mergeNoCommit`, which starts a merge, stops before committing
  and reports the conflicted paths. ADR 0013 addendum.

- RUNBOOK: Act 2 no longer retypes the epic text (the flow's default is the
  demo epic, and a retyped text that differs would start a new epic). New
  Act 4 shows landing.

## 2.9.7

- Roster: a resumed story keeps its previous coder only while that coder
  still ranks with the best free one. Continuity breaks ties; it no longer
  overrides a priority the operator changed (the demo's home story went
  back to a slow coder after codex had been moved first).

## 2.9.6

- A review round says what it found, not only how much. The review loop
  publishes `ReviewFindings` (round, settled, each issue's severity, title
  and file:line) instead of an "N issue(s), fixing" line; the terminal
  prints the count per severity and the five most severe issues with where
  they are (`--verbose` lists them all), and the trace records them for
  reading back after a run.

## 2.9.5

- Token counts move while a turn runs. A harness that reports usage per
  model call (pi) now has each report published as a display-only
  `UsageProgress` event, which the status rows add to the completed total,
  so a long agent turn shows its tokens growing instead of only elapsed
  time. The call's final `TokensUsed` stays what costs, the ledger and
  budgets count; the trace does not record progress.

## 2.9.4

- The live status block no longer leaves stale rows ending in `^[`. A
  keystroke (an arrow key, or a trackpad scroll the terminal turns into one)
  was echoed at the end of the last status row, wrapped onto a new line and
  stranded the row there. While the block is on screen, input echo is off
  and the cursor hidden; both come back when the run ends, on Ctrl-C too,
  and `llm4ts run` restores them after its flow exits in any case.
- pi and opencode turns count all their tokens. Both report usage per model
  message or step, and a reply was read as its last report, so an agent
  turn of many model calls counted as one: a 39-minute pi turn on the demo
  was recorded as 51 tokens in and 413 out while the server generated over
  13,000 in a single reply. Every usage chunk from these harnesses now
  carries the turn's running total (`cumulativeUsage`), which reaches the
  status rows, cost summaries, the ledger and budgets. pi's cache reads are
  recorded as `cached`.

## 2.9.3

- Each running story's status row reads like a coding agent's: elapsed
  time, tokens so far (`~3.5k tokens`, `~` when estimated), what it is doing
  (`Running shell…`, `Thinking…`) and, last, the stage title. Rows refresh
  every second, not only on events. A run without stories shows its token
  total on its status line.
- The status block no longer leaves stale rows behind: it is drawn with line
  wrap off and cleared to the end of the screen, so a row wider than the
  terminal (ambiguous-width characters count two columns in some terminals)
  is clipped instead of wrapping onto a line the redraw would miss.
- Capability events (`capability GitRead: git status`, gate commands) print
  only at `--verbose`; they stay in the trace.

## 2.9.2

- The `epic-stories` judge reads what the story's dependencies provide
  (`storyJudgeQuery`), and that using it as declared is correct. Without it,
  the judge failed bonifici-list's house style for importing
  `paymentsDomain` from `payments.fake.ts`, exactly where the payments
  contract story declared it. `judgeStory` takes the plan as an optional
  last argument.

## 2.9.1

- Concurrent stories stay apart on screen. Every stage, message, tool call
  and token report of a story carries its lane (the story id, and the roster
  executor working it: `FlowEvents` `lane`/`executor`, `withLane`), set once
  by `contextFor`, so every flow that rebinds contexts gets it. The terminal
  tags each line (`[bonifici-list · lemonade-deepseek]`, one colour per
  story), strips the worktree path from tool arguments, keeps a stage stack
  per story (one shared stack interleaved concurrent stages, closed the wrong
  one and showed only the story that started last), and pins one status row
  per running story with its current stage, elapsed time and tool-call
  count. At normal verbosity a story's tool calls are counted on its row
  instead of printed; `--verbose` prints them all, tagged. The trace records
  the lanes too.
- A claude call that fails in streaming mode now names what claude said
  (a bad model name, a usage limit) instead of only "exited with code 1":
  claude prints the reason as its reply and exits with an empty stderr.
  The non-streaming path reports stderr too. A streamed usage limit is now
  typed as well.
- Roster: an executor whose model its harness cannot serve ("There's an
  issue with the selected model") sits the run out, and a reviewer, judge,
  verifier or planner call whose executor is taken out moves once to
  another executor instead of failing the story.

## 2.9.0

An executor roster (ADR 0019): a run's seats can be served from a pool of
executors instead of one connector per seat. Additive: without a roster
file, every run behaves exactly as before.

- `@llm4ts/flow/Roster`: executors (a harness and a model) with roles
  (`planner`, `coder`, `reviewer`, `judge`, `verifier`), slots, reserved
  reasoning slots (`coderSlots`) and per-role priorities. Leases are scoped
  and wait when nobody is free. Exclusions come from infrastructure signals
  only (usage limit until its reset, repeated rate limits, a serving engine
  that is down until its health URL answers, a harness not signed in) and
  are persisted across runs. `RosterExhausted` when no executor can ever
  take a role.
- `@llm4ts/flow/RosterSeats`: a coder held per context that hands over to
  the next executor when its own is taken out (at most twice, with a
  takeover note), and reasoning seats leased per call away from the
  context's coder.
- The runner loads `~/.config/llm4ts/roster.json` and
  `<repo>/.llm4ts/roster.json` (`LLM4TS_ROSTER`, `LLM4TS_EXECUTORS`),
  probes every executor at start, serves every seat and `contextFor` from
  the roster, and prints the executors in the run header.
- Shell: `llm4ts roster`, `llm4ts roster pause <id> [--for …]`,
  `llm4ts roster resume <id>`, and `llm4ts run --roster … --executors …`.
- `epic-stories`: launches as many stories as there are free coders, leases
  each story's judge and `BLOCKED_ON` verifier away from its coder, names
  the coder on the board, and sums the estimates per executor in
  `report.md`. `StoriesOptions.judge` and `verifyBlocked` receive the
  story's seats; `contextFor` takes the executor to prefer on resume.
- pi, antigravity and copilot usage limits are typed `UsageLimitError`s.
- The demo roster: `examples/internet-banking/roster.example.json`, with a
  runbook section.

## 2.8.0

Findings of the 2026-09-22/24 `epic-stories` rehearsal on a local coder
(pi on LM Studio) with a claude reasoner:

- Story worktrees move out of the repository, to
  `<repo>.worktrees/<epic-id>/<story-id>` (`LLM4TS_WORKTREE_ROOT`). Coders
  ran `cd <repo> && …` in the epic checkout, even `git stash` and
  `git checkout`, which left stray files that failed every later merge
  ("conflicted", no paths) and the epic gates. Existing worktrees move on
  resume. The coder's rules now name its working directory, the epic
  checkout it must not touch, and every other story's paths with how they
  relate. A dirty epic checkout fails the run up front
  (`EpicCheckoutDirty`), and one dirtied mid-run stops new stories from
  starting. `MergeConflict` carries git's words when no path conflicts.
- A resumed story merges the epic branch in first (`-X theirs`), and again
  before its judge. A story branched before a dependency was re-merged no
  longer builds on, or is judged against, the old contract.
- The perimeter is part of every task's gate, so a stray path goes back to
  the coder before it is committed, not after the judge. Task plans naming
  another story's paths (a screen registering itself in `src/App.tsx`) are
  re-planned once, then those tasks are dropped. Before the judge, strays
  the coder does not revert are restored from the epic branch
  (`GitTool.restorePaths`).
- `BLOCKED_ON` is checked before it ends a story. A claim the plan refutes
  (own path, merged dependency, later story) and a claim the reasoning seat
  rejects after reading the named files (`verifyBlocked`) send the coder
  back once with the reason.
- A serving engine that is down (LM Studio "engine is recovering", "Metal
  backend is unhealthy", "Failed to load model") gets its own retry budget,
  15 s doubling to 2 min, instead of three retries inside five seconds. A
  story that still fails waits for the engine (`awaitRecovery`: the flow
  polls the local server) and is retried once. The next story is not failed
  on the same outage.
- LM Studio's context overflow (`context_length_exceeded`, "exceeds the
  context window") is recognised. A chat whose replayed history overflows is
  retried once with the current turn alone.
- `LLM4TS_CODER_FLAGS` / `LLM4TS_REASONING_FLAGS` add CLI flags to a seat,
  and the flow warns when a local single-model server backs more than one
  parallel coder.

## 2.7.2

- Fix a run that completed every stage and then never finished: the event
  count a consumer drains towards was incremented before the event reached the
  PubSub, so a publish interrupted while backpressured left a target no
  consumer could ever reach, and the cost tracker, trace recorder, and
  judgment log each spun on it forever. The runner writes its cost summary
  only once every consumer reports drained, so the run hung with all its
  stages printed and ticked green and no summary following. `publish` now
  counts an event only once the PubSub accepts it, and all four consumers
  share one bounded drain (`awaitConsumed`, `defaultDrainTimeout`) that
  reports whether it caught up; the runner says so when it did not, rather
  than printing quietly incomplete totals. The terminal consumer was already
  bounded, which is why stage lines kept printing while the summary never did.

## 2.7.0

- Every seat the runner resolves is now metered with `EstimatedUsage`, so a
  backend that reports no token counts (Antigravity, Copilot, Cursor) still
  accrues: usage is counted from characters and published under the model
  label `estimated:<model>`, which `llm4ts costs` keeps in its own column and
  never mixes with a measured total. Before, the meter was opt-in per flow, so
  a flow that did not wrap its seats left an empty cost summary, no ledger
  record, and nothing for the cross-run report to read. Measured usage always
  wins. `FlowRunnerOptions.estimateUsage: false`, or `LLM4TS_ESTIMATE_USAGE=0`
  in the environment, restores the raw seats.
- `makeEstimatedUsageMeter` now carries an estimate back on `scoreLabels`'
  distribution and forwards `scoreLabelSequence` (only when the seat has it),
  so the judgment seat reports usage on a backend that measures none instead
  of recording it where only the meter's own totals could see it.

## 2.6.0

- Add `llm4ts costs`: tokens and cost across past runs per day, hour, run,
  and model from the `.llm4ts/` traces, in a chosen time zone, with measured
  and `estimated:<model>` usage in separate columns and an optional
  `--runs-per-day` projection (`@llm4ts/flow/CostReport`,
  `@llm4ts/runner/Costs`). Every `runNode` run now records its trace and
  appends a `CostRecord` to `.llm4ts/costs.jsonl` by default — before, only
  `llm4ts ask` wrote a trace — with `FlowRunnerOptions.tracePath`,
  `costLedgerPath`, and `persistRun: false` as the overrides. A flow's
  `commitAll` no longer stages the trace or the ledger (`runnerBookkeeping`
  in `@llm4ts/flow/GitTool`), and the seed flow no longer counts `.llm4ts/`
  or a lone `.gitignore` as target content.
- `LlmJudgmentConfig.batching`: `shared-prefix` sends a request's state once
  with every question and reads each answer as its own label distribution
  (an optional `scoreLabelSequence` primitive, native on `mlx-lm`, derived
  from structured output elsewhere); a position the batch cannot read falls
  back to an independent call. `LLM4TS_JUDGMENT_BATCHING` and `--batching`
  on `judgment:eval` and `judgment:replay` select it; `independent` stays
  the default until the Phase 1 comparison is recorded.
- Add outcome-derived calibration and missed-lens/severity measures to `judgment:replay`,
  separate seat token totals, and shared Markdown output/provenance for judgment tools.

- Add `judgment:eval` with labelled-set accuracy, calibration, policy and missed-issue
  measures, latency and optional server RSS, reproducible Markdown reports, and fake-backend tests.

- Add `judgment:label` to seed held-out datasets from commits and observations,
  track pending human labels, and validate promotion with shared dataset schemas.

- Opt-in judgment observation logs capture complete state, question, answer,
  outcome, and backend identity as schema-validated JSON lines, with sealed
  `Classified` values redacted and scoped draining in the runner.

- Judgment consumers now default to observe: review pre-screen, satisfied
  probe, and program judge publish typed `JudgmentObserved` outcomes while
  preserving the full path; advise adds operator notices, and explicit act
  retains automation.

Typed judgments (ADR 0017), the Jev "System One" idea brought into llm4ts:
atomic Choice / Score / Truth questions evaluated against one state, answered
with probabilities, confidence, `support` and an `origin` (backend,
checkpoint, extraction method, calibration evidence, escalation) instead of
generated text.
Vocabulary in the new root `CONTEXT.md`.

- `@llm4ts/core/judgment/*`: schemas mirroring TypeSafe's wire names
  (`noul` is `truth`), the `Judgment` service with typed accessors, three
  layers — `LlmJudgment` over any LLM service, `TypeSafeJudgment` for the
  hosted model, `FakeJudgment` for tests.
- `scoreLabels` on every LLM service (`@llm4ts/core/LabelScoring`), with a
  `labelProbabilities` capability. Derived from structured output by
  default; `mlx-lm` answers it from token log-probabilities in one forward
  pass. A spike on the same 4B weights: 19/20 correct at 0.22 s per question
  versus 17/20 at 1.26 s for verbalized JSON.
- A new `mlx-lm` API connector (`makeMlxLmProvider`, preset `mlxLm`,
  `LLM4TS_PROVIDER=mlx-lm`), streaming over the OpenAI wire format.
- LM Studio structured output is now schema-constrained
  (`response_format: json_schema` on `/v1/chat/completions`, thinking
  disabled, `reasoning_content` fallback) instead of prompt-coerced.
- The runner's fourth seat, `judgment` (`FlowRunnerOptions.judgment`,
  `LLM4TS_JUDGMENT_PROVIDER` / `_MODEL`), defaulting to the reasoning seat;
  `LLM4TS_JUDGMENT_BACKEND=typesafe` with `TYPESAFE_API_KEY` selects the
  hosted model. Judgment usage is metered as agent `judgment` (ADR 0005
  amended).
- `@llm4ts/flow/Judgment`: `JudgmentPolicy` (verbalized answers held to a
  higher bar), `decide`, `judgeOrEscalate`, `cachedJudgment`. Consumers:
  `judgeWithJudgment` (the rubric judge as Score questions), the review
  pre-screen (`reviewAndFixLoop({ prescreen })`, off by default until
  `pnpm judgment:replay` clears its bar), and
  `ImplementPlanOptions.satisfiedProbe: "judgment"`.
- `tools/judgment/replay-review.ts` (`pnpm judgment:replay`): replays the
  review lenses over recent commits with and without the pre-screen and
  reports tokens, time, skipped lenses, and issues lost by severity.

## 2.5.0

`pack-fork`: real per-category grounding, live findings, and an enforced
approval gate — from user feedback on the first real run: only the first of
four convention passes ever received grounding file content, nothing showed
the real findings while the flow ran, and no flow enforced the fork's own
approval marker.

- `workspace.discover("**")` enumerates the target repo's real file tree
  (plain code, no LLM call), then one toolless structured call
  (`GroundingSelection`) picks which real paths matter per category — never
  inventing a path — before all four passes read their own selection's
  content, not just Tech Stack & Dependencies.
- Both the selection call and every category pass publish their full
  findings to the flow's event stream as they complete, not just a
  checkmark.
- A new `provenance.md` records which files justified which category and
  why, alongside `conventions.md`.
- `LLM4TS_FEEDBACK=<text>` on a re-run targeting an existing fork captures
  its prior `conventions.md` before "clean" removes it, and feeds both that
  and the feedback into every pass — including file selection — instead of
  starting over.
- `modernize-implement` now calls `requireApproval` against any pack whose
  own `README.md` carries the draft/approved marker, refusing to run
  against an unapproved fork before doing anything else — enforced, no
  override. Generic on the marker's presence, not pack-fork-specific; a
  pack with no `README.md` is unaffected.

## 2.4.2

- **`pack-fork`: give the reasoning seat zero tools, not just read-only.**
  The actual, confirmed cause of the "no text to parse as structured
  output" failure that persisted after 2.4.1 — isolated by testing
  `gemini-cli` directly (works) against `pi` + the Gemini ACP bridge
  (fails). Every flow's reasoning seat is built `asReadOnly(coder)`, which
  stops writes but still lets the model call a read tool; `pi -p`'s
  one-shot mode keeps that tool available unless told otherwise, and
  `structuredAndPublish()` has no tool-loop continuation, so a turn the
  model resolves as a tool call instead of text comes back with nothing to
  parse. New `CliConnectorConfig.noTools` (mapped to pi's own `--no-tools`
  flag) and an `asToolless()` helper alongside `asReadOnly()`; pack-fork's
  reasoning seat now uses it.

## 2.4.1

- **`pack-fork`: cap the grounding-heavy Tech Stack & Dependencies prompt.**
  It's the only one of the four convention passes carrying grounding file
  content (`package.json`/`tsconfig.json` or `pom.xml`/`build.gradle`), so
  its prompt could run far larger than the other three, ungrounded passes —
  a systematic source of `"Failed to parse response as structured output"`
  failures over the pi + Gemini ACP bridge path (a response cut off by an
  output-token ceiling can't satisfy the structured-output parser, and the
  parse-repair retry resent the same oversized prompt, so it failed the
  same way twice). Now wrapped in `Context.withShrink` + `Context.capped`,
  the pairing every other `modernize-*` flow already uses ahead of a
  structured LLM call.

## 2.4.0

A new flow, `pack-fork`, for the reverse of `modernize-*`: instead of
translating a legacy estate against a pack's contract, it analyzes an
existing production repository and forks a pack whose `conventions.md`
captures that repository's own established tech stack, naming, shared
components, and auth/data patterns — so a later `modernize-implement` run
against the fork reuses what's already there instead of guessing. See
`docs/adr/0018-pack-fork.md` and the new `using-pack-fork` skill.

- `Pack.conventions` — an optional field loaded exactly like `pack.lessons`,
  folded into `modernize-implement`'s generation prompt the same way.
- `pack-fork.ts`: four bounded LLM analysis passes (fixed frontend/backend
  category presets), explicit `LLM4TS_TARGET_KIND`/`LLM4TS_FORK_AS`, writes
  the fork to `<repo>/.llm4ts/kits/forked/packs/<name>/` via `commitPaths`
  (scoped to only the fork's own files, never sweeping the operator's other
  uncommitted work), with a post-hoc `target-conventions` reviewer lens as a
  backstop. Guards against forking a pack into itself (failing fast with a
  usage error) when `LLM4TS_PACK` and `LLM4TS_FORK_AS` would resolve to the
  same directory.
- A fully commented root `.env.example` covering every `LLM4TS_*` and
  provider variable.

## 2.3.1

Everything needed to actually run the ADR 0016 Gemini ACP bridge end to end,
found and fixed via a live run against a real `gemini` + `pi` on a remote
server — the class of bug the default deterministic test suite can't catch
by design (no installed provider CLIs in CI):

- **`session/new`'s `http`-type `mcpServers` entry needs `name` and
  `headers`**: gemini-cli 0.59.0 rejects one missing either field with a
  Zod `invalid_union` error under JSON-RPC -32603 — the public ACP docs
  this was first built from show only `{type, url}`. `GeminiAcpSession`'s
  `acpNewSessionParams` now sends both; `headers: []`, since the bridge is
  a local loopback with nothing to authenticate.
- **`/v1/messages` now streams**: pi's bundled Anthropic SDK sets
  `stream: true` unconditionally, so the bridge emits a well-formed
  Anthropic SSE event sequence (`message_start`/`content_block_*`/
  `message_delta`/`message_stop`, or an in-band `error` event) instead of a
  single JSON body, which pi's client couldn't parse.
- Route matching keys on the request path rather than the raw URL.
- `LLM4TS_GEMINI_BRIDGE` now actually wires the bridge into a `pi`-coding
  flow run, not only the example script.
- `llm4ts doctor` validates `~/.pi/agent/models.json` the way `pi` itself
  parses it and lists which configured models are bridge-routed and
  auth-configured, rather than one satisfied/unsatisfied bit.
- `examples/gemini-acp-probe.mjs`: a standalone raw-ACP diagnostic script
  with no `@llm4ts/core` dependency, isolating the protocol layer from pi
  and the bridge stage by stage — kept in the repo for the next protocol
  surprise.
- `examples/gemini-acp-bridge-smoke.ts` confirmed passing end to end
  against real infrastructure: pi completing a tool-calling turn with
  gemini's OAuth subscription supplying the reasoning.

## 2.3.0

- **Gemini ACP bridge** (ADR 0016): lets `pi` draw its inference from a
  `gemini-cli` OAuth subscription instead of a model API key or Vertex
  credential, for accounts where that subscription is the only paid model
  access available. `GeminiAcpSession` (`@llm4ts/core`) speaks ACP (`gemini
--experimental-acp`, JSON-RPC 2.0 over stdio) rather than Google's A2A
  protocol — official, no pinned third-party server package. A local bridge
  (`@llm4ts/runner`'s `NodeGeminiAcpBridge`, `LLM4TS_GEMINI_BRIDGE`,
  `LLM4TS_GEMINI_BRIDGE_PORT`) speaks the Anthropic Messages API on
  `/v1/messages` (what `pi`'s `~/.pi/agent/models.json` custom-provider entry
  points at) and MCP over HTTP on `/mcp`; gemini's own tool calls pause there
  and resume from pi's own tool execution, so pi's tool loop — not gemini's —
  drives every file edit. Additive: nothing about this is enabled unless
  `LLM4TS_GEMINI_BRIDGE` is set. `llm4ts doctor` reports whether pi's config
  points at the bridge but never writes that file. Plumbing only — no new
  kit, no retuned prompts; existing packs run unchanged.

## 2.2.1

- **`modernize-pack-upgrade`**: continue a modernization that an older
  llm4ts extracted (say 0.16.2) with the current release. Deterministic, no
  model call: it checks every program's artifacts against the current pack
  rules and spec schema (a 0.16 pagespec with a prose `esbService` fails
  2.x's identifier rule), regenerates the traceability and mapping indexes
  and `rules.txt` under the current coverage rules, stamps the README with
  the llm4ts version and resets its approval, and with
  `LLM4TS_MARK_DEEPEN=1` writes a `## Deepen` mark per incompatible program
  into `decisions.md` so `modernize-refine` re-extracts exactly those with
  the current prompts. Every README writer now stamps `Written by llm4ts
X.Y.Z`; a pack without the stamp is an older one. Guide chapter 7 is the
  fork story.

## 2.2.0

Additive: no breaking change. Every addition is opt-in by the presence of a
file or a pack section; an estate that never runs refine behaves as in 2.1.0.

- **`modernize-refine`** (ADR 0015): an optional phase between extract and
  seed, rooted at the legacy repository, driven by two human-owned overlays
  under `docs/modernization/`. `decisions.md` records what the extracted pack
  should become — `drop`, `provided` (with a verified target pointer),
  `defer`, `wrap`, per program or Gherkin scenario, plus `?` marks the model
  resolves in an agent session on the read-only target
  (`LLM4TS_TARGET_REPO`), `## Deepen` marks that re-extract one program with
  a mandatory focus, and `## Open points` the questions a proposal could not
  settle. `domains.md` groups the surviving scenarios into domain features,
  seeded deterministically from the survey graph by the pack's new
  `## Consolidate` section, named by the model, every scenario exactly once.
  `plan.md` is regenerated per domain feature, `rules.txt` gains a
  `# waived` section, every refine write resets the README approval, and the
  flow halts with a typed `OpenPointsPending` until the files answer.
- **`llm4ts refine`**: the interactive front of the same files — mark
  programs and scenarios, deepen, run the flow, answer its open points,
  regroup, approve. Nothing it does is unreachable by editing the files and
  running `llm4ts run modernize-refine`.
- `modernize-seed` projects the overlays: feature files reach the target
  with only their surviving scenarios, the overlays are copied and hashed
  into provenance, and seeding refuses an unapproved overlay.
  `modernize-implement` briefs the coder and the compliance judge with the
  decisions; `modernize-verify` leaves waived rules out of the universe;
  `convert-all` lists a disposed page with its disposition instead of
  converting it, and `convert-page` scopes the coder and the judge.
- Packs: `## Consolidate` (`cluster:` / `context:` edge kinds, validated
  against the pack's survey rules), the optional `refine-propose` and
  `consolidate` prompt sidecars (pack-check warns when missing), and for
  `j2ee-nextjs-spa` two survey rules (`jsp-form-action`, `jsp-ajax-target`)
  that make the demo estate cluster into its hero features. The
  `j2ee-nextjs-spa` plan prompt now derives tasks per domain feature.
- **`convert-feature`** (ADR 0012 addendum): once refine has produced an
  approved `domains.md`, the unit of delivery in the `j2ee-nextjs` kit is
  the domain feature — one `convert/<feature>` branch, one
  `contracts/<feature>.openapi.yaml` that is the deterministic union of the
  pages' API sections (`openApiForFeature`; a disagreement is a typed
  `ContractConflict`, never a silent merge), one port, then each page with
  its tests in navigation order (`navigationOrder` over the pack's cluster
  edges). The judge scores every page against its spec and the feature
  against its contract of record, through the pack's new `feature-files:`
  template. `convert-all` walks the features by earliest wave when the map
  is approved and falls back to the per-page walk otherwise; the board
  item's detail lists the pages.
- New flow modules `@llm4ts/flow/Decisions` and `@llm4ts/flow/Domains`;
  `coverageReport` accepts a waived set; the extraction phase's per-program
  analyst and judge moved to `flows/lib/modernize-extract.ts`, shared by
  extract and refine.

## 2.1.0

- Dependents of a failed story are `waiting`, not `skipped`: the board and
  `BoardSync` gain a `wait` transition and a `waiting` status ("on hold
  until the predecessor is fixed and rerun"), rendered under **Waiting**
  with `waiting for <story>`; `skipped` stays what it was, the final
  disposition of an item deliberately left out (a page triaged as dead).
  `StoryProgress.skipped` is now `StoryProgress.waiting` and story outcomes
  say `waiting` — a rename inside a module released four days ago, called
  out here rather than hidden.

- **Fixed**: a story restarted because its plan entry changed kept the old
  branch's task checkpoint, so the fresh branch inherited "every task
  complete", ran no coder, and went straight to the judge with an empty
  diff — which the judge then scored on the prompt. The restart clears the
  checkpoint, and a story branch with no changes against the epic branch
  fails deterministically before any judge call.

- Internet-banking portal fixture on `effect@4.0.0-rc.115`, the engine's
  own pin, with no source change: the kit's HttpApi contracts, the fake
  transport, and the hooks compile and pass their gates unchanged. Install
  it with `pnpm install --ignore-workspace` (and `pnpm add … --ignore-workspace`):
  the fixture's `.npmrc` alone does not stop `pnpm add` from writing the
  workspace's lockfile.

## 2.0.0

### Breaking

Four cleanups the 1.x contract could not carry. Each has a one-line
migration.

- `LLM4ZIO_CODER` is no longer read; `LLM4TS_CODER` is the only coder
  selector. Migration: rename the variable.
- `LLM4TS_JUDGE_SOURCES_LIMIT` is no longer read; `LLM4TS_CONTEXT_BUDGET`
  is the only context budget. Migration: rename the variable.
- The pack manifest field `programFiles:` is now `program-files:`, matching
  the other multi-word header fields (`specs-dir`, `features-dir`,
  `spec-schema`). A manifest with the old spelling fails to load with the
  rename spelled out. Migration: rename the field; the value is unchanged.
  The `Pack.programFiles` property in TypeScript keeps its name.
- A page spec's `apiCalls[].esbService` must be an identifier
  (`ESB_ACCT_LIST`); a spec that carries prose there no longer decodes.
  Found in the second rehearsal, where the analyst wrote its uncertainty
  into the field and the contract published it as the service name.
  Migration: omit the field when the service is unknown; the prompt now
  says so.

- Effect moves from `4.0.0-beta.102` to `4.0.0-rc.115` (`effect`,
  `@effect/platform-node`, `@effect/platform-node-shared`, `@effect/vitest`,
  all pinned exactly). Exported types now come from the release-candidate
  line; a consumer's own `effect` must match. Inside, the beta's
  `Schema.TaggedErrorClass` is the RC's `Schema.TaggedError`, the CLI
  constructors are capitalised (`Argument.String`, `Flag.Boolean`,
  `Prompt.Select`), and `SchemaError` lives in `effect/Schema` — none of
  which is llm4ts API, but anyone extending its error classes sees the
  rename. Migration: `npm i effect@4.0.0-rc.115` (or `effect@rc`).

Nothing else changed: the subpath exports, the runner barrel, the flow and
kit layouts, the three discovery tiers, and the remaining `LLM4TS_*`
variables are as in 1.0.0.

## 1.0.0

No code changes over 0.18.1. This release declares the public surface
stable, now that it has been exercised by a live rehearsal without needing
to change:

- **Package subpath exports** of `@llm4ts/core`, `@llm4ts/flow`,
  `@llm4ts/runner`, `@llm4ts/shell`, and `@llm4ts/js`, plus the
  `@llm4ts/runner` root barrel for flow authors. Importing package-private
  files remains unsupported.
- **Flows**: one TypeScript file, the first `//` line its description,
  discovered in the project (`.llm4ts/flows/`), global
  (`~/.config/llm4ts/flows/`), and built-in tiers with that precedence, run
  by `llm4ts run` with `--repo`, `--pack`, and `--verbose`, resumable from
  `.llm4ts/` in the target repository.
- **Kits** (ADR 0014): the directory layout `packs/`, `scaffolds/`,
  `patterns/`, `flows/`, `fixtures/`, `README.md`, discovered in the same
  three tiers, and pack selection by bare name, `kit/pack`, or a directory
  holding `pack.md`.
- **Pack manifests**: the header fields and sections documented in
  `kits/README.md` and the guide, including `spec-schema`.
- **Environment**: the `LLM4TS_*` variables listed in
  `docs/configuration.md`; secrets never appear in arguments, logs,
  traces, or errors.

Behaviour of the modernization and conversion flows keeps evolving with
the rehearsals; those changes stay additive within 1.x. The pinned
reference is llm4zio v4.3.0.

## 0.18.1

- A wave-scoped extraction (`LLM4TS_WAVE`) can now clear its gate: the
  coverage check gates only units captured from the wave's own program
  files and reports the others as belonging to later waves, with a closing
  run without `LLM4TS_WAVE` enforcing estate-wide coverage. Before, every
  wave but the last failed on units it could not cover and burned its three
  fix rounds on them — found in the first live rehearsal of the workshop
  runbook. `SpecChecks` gained `capturedUnits` (units with their source
  files) and `coverageReport` (the gated result plus the out-of-scope list);
  `coverage` accepts an `inScope` option.
- Packs can declare `spec-schema: pagespec` (the `j2ee-nextjs-spa` pack does):
  the extraction gate then decodes every program spec's ```json pagespec
  block by code, before the judge, and reports an undecodable one as a
  per-program Critical finding the fix turn repairs. Found in the same
  rehearsal, where a spec written by an estate-wide fix round carried a
  prose `apiCalls`entry and`convert-page` was the first to reject it. The
  finding states the exact block shape (`pageSpecShapeHint`), which turned
  two failed fix rounds into one that passed.
- A page spec's API call can now return one of the page's DTOs, or a list
  of it: `apiCalls[].responseDto` names a `dtos` entry by domain name and
  `responseShape` is `single` or `list`. `openApiFor` emits the DTO as a
  shared component and wraps a list in an array schema, and contract paths
  are always rooted. Found in the rehearsal's Act 2: with only flat field
  mappings the contract turned `accts[].curBal` into a scalar and the
  converter built a single-balance page the judge rejected.
- `openApiFor` emits one operation per method under a path: calls sharing
  a method and path (a page load and its JSON refresh on the same GET)
  collapse into the first, whose description names the variants, instead
  of a duplicate YAML key.

## 0.18.0

### Breaking

- Packs, scaffolds, and pattern cards moved out of `flows/` into two
  **kits** under `kits/` (ADR 0014): `mainframe-java` (COBOL/JCL and ACE
  packs, Spring Boot and Kafka Streams scaffolds, the COBOL pattern deck)
  and `j2ee-nextjs` (JSP packs, Next.js and Spring BFF scaffolds, the
  `convert-page`/`convert-all` flows, the demo-bank fixture). `LLM4TS_PACK`
  now takes a bare pack name (`cobol-springboot`, the default), `kit/pack`,
  or a directory holding `pack.md`; the old `packs/<name>` relative form
  only resolves when such a directory exists under the launch directory.
  `@llm4ts/runner/Packs` lost `loadUniversalPatternCards` (use
  `loadKitPatternCards(opened)`) and `locatePack` takes the discovered kits
  instead of root directories. `node_modules/@llm4ts/shell/flows/packs` no
  longer exists; the shipped kits are at `node_modules/@llm4ts/shell/kits`.

- `@llm4ts/modernize` is retired. `Approval` and `Artifacts` moved to
  `@llm4ts/flow/Approval` and `@llm4ts/flow/Artifacts` unchanged; the
  `Modernize`/`Model` state machine, which no flow ever called, is removed
  (`docs/parity.md` records the divergence: phases run as resumable scripts
  over artifact checkpoints and markdown approval gates). The npm package is
  deprecated in favour of `@llm4ts/flow`.

### Changed

- The autonomous loop moved to `tools/ralph/` (`ralph-auto.sh`,
  `RALPH_AUTO_PROMPT.md`); its progress file is no longer tracked.
  `examples/` keeps the embedding scripts and starters; the demo-bank
  fixture lives with its kit.

### Added

- `@llm4ts/runner` gained a root export, the flow author's barrel: the
  runner and flow verbs a flow script uses (`runNode`, `runFlowMain`,
  `resolveFlowInput`, `coderFromEnv`, `apiConnectorFromEnvironment`,
  `openPack`, `completeAndPublish`, `implementPlanFlow`, `stage`,
  `implementTaskLoop`, `reviewAndFixLoop`, `lintCommand`, `makePlanStore`,
  `planFrom`, `defaultPlanPath`, events, errors) re-exported so a script
  needs one import line. Re-exports only; the subpaths stay the contract.
  Every shipped flow now imports from it.
- A built-in `hello` flow: one prompt to the configured provider, mock by
  default, so `npx -y @llm4ts/shell run hello` is a zero-setup first run and
  `llm4ts view hello` is the template a project flow starts from. The
  README, the guide's chapter 3, and the flow-authoring skill all carry
  that file verbatim, pinned by the sync tests.
- The README is chapter zero of the guide: try it, do real work, write a
  flow, fork a built-in, kits, embed it — each the first screen of a
  chapter — followed by the packages, configuration, and reference links.
- Kit discovery in `@llm4ts/runner/Kits` across the project
  (`.llm4ts/kits/`), global (`~/.config/llm4ts/kits/`), and built-in tiers,
  with project > global > builtin shadowing by kit name and an error naming
  the candidates when two kits of one tier ship the same pack.
- `llm4ts kits` lists the discovered kits with their packs and flows;
  `llm4ts run --pack <ref>` forwards a pack reference as `LLM4TS_PACK`; a
  kit's flows join `llm4ts list` labelled `[<tier> kit:<name>]`.
- Kit READMEs, `kits/README.md`, and ADR 0014 document the layout and the
  resolution rules; the guide, skills, and flows README now point at kits.

## 0.17.0

- Getting started guide under `docs/guide/`: seven one-screen chapters for
  a developer with a coding agent installed — install and `doctor`, run
  `implement` on a throwaway repo, write a zero-install hello flow under
  `.llm4ts/flows/`, fork a built-in with `llm4ts view`, write a
  modernization pack, troubleshoot the five first-run errors — with six
  Mermaid diagrams (the ladder, flow discovery and launch, the implement
  loop, what `runNode` wires, the modernization phases with their human
  gates, and a spec-driven TDD phase over a pack). `docs/flow-authoring.md`
  stays the deep reference the guide hands over to.
- `modernize-pack-check`, the phase before the first paid one: loads a pack
  exactly as survey and extract do, matches `sources:`, `programs:`, and
  every `## Coverage:` and `## Survey:` rule against the estate at `--repo`,
  prints a sample of each rule's units, and lists likely mistakes as
  warnings. No model call; a `sources:` or `programs:` regex that matches
  nothing fails the check.
- Two agent skills beside `using-llm4ts`: `authoring-llm4ts-flows` (write,
  verify offline, and fork a flow) and `authoring-llm4ts-packs` (write a
  pack and check it). Their embedded templates are the same text as guide
  chapters 3 and 5, and `examples/test/skills-sync.test.ts` runs the hello
  template through the shell's resolve fallback against the mock provider
  and loads the pack template with the real loader, so neither can drift
  from the API.

## 0.16.2

- Portal fixture: eslint ignores `.llm4ts/` and any nested `dist/`. The
  epic checkout's `eslint .` walked into the story worktrees under
  `.llm4ts/worktrees/`, each holding a built bundle, and the first story to
  merge in the rehearsal was rolled back by 6975 lint errors that were not
  its own. Any target repository that keeps worktrees under `.llm4ts/`
  needs the same exclusion in tools that walk the tree.
- The committed Conto e Bonifico plan is more precise where the rehearsal
  showed the coder choosing a narrower reading: the Payments contract
  names its three transfer states and what the code `000000` does, the
  create payload lists its fields including a typed beneficiary, and the
  transfer form depends on the Accounts contract it draws source accounts
  from. Two stories had stopped with `BLOCKED_ON` on exactly those gaps.

## 0.16.1

Findings of the first live rehearsal of `epic-stories` (ADR 0013):

- `implementStoriesFlow` gained a `setup` step run in every story worktree
  before its coder — a worktree is a fresh checkout without installed
  dependencies, so the gates could not run there and the coder wandered
  outside its perimeter trying to install them. The flow defaults it to
  `pnpm install --offline` (`LLM4TS_WORKTREE_SETUP` overrides; empty
  disables).
- `LLM4TS_CODER_MODEL` / `LLM4TS_REASONING_MODEL` select the seats' models
  (pi takes `provider/model`), which is how a pi sitting on an exhausted
  free tier is moved to a provider with capacity.
- **Fixed**: a failed `pi -p` completion reported an empty reason. pi
  explains a refusal on stderr (a provider quota, a missing model) and
  prints nothing on stdout; both streams are reported now.
- The shell's `run` command parses its own flags first, so a flow's flags
  go after `--`; the runbook and README say so.
- `BLOCKED_ON:` counts only when the coder's reply ENDS with it: a coder's
  own skills can make it announce a missing reference checkout and then
  carry on, and a story that then completed its tasks was being failed.
  The rules now say tooling, dependencies and reference repositories are
  never a reason to stop.
- The story-plan generator is told that every story owns the test files
  it must write, and the committed Conto e Bonifico plan gives its two
  contract stories a test file each: the judge asks for tests, and a story
  cannot add one outside its owned paths — both contract stories stopped
  with `BLOCKED_ON` for exactly that during the rehearsal.
- Story task loops run with `noopTaskPolicy: "complete"`: a task the coder
  found already satisfied, without replying the exact sentinel, was failing
  the whole story although the story is judged and gated afterwards.
- **Fixed**: pi reports a provider refusal (a usage limit, an auth failure)
  as an assistant message that stopped with an error, on a process that
  exits 0; the stream read it as an empty successful reply, so a whole
  story of tasks "completed" in seconds with no changes once the coder's
  plan ran out. Such a stop is a typed `pi error: …` failure now.
- **Fixed**: `makeLocalBoardSync` lost transitions under concurrent
  mutation — three stories starting at once each loaded the board, changed
  their own item, and the last save won, so the board showed one active
  story out of three. Every mutation now holds one permit.

## 0.16.0

- Parallel story execution (ADR 0013). `@llm4ts/flow/StoryPlan` holds an
  epic's stories with declared dependencies and file ownership, validated
  deterministically (every violation reported at once) and persisted as an
  editable ` ```json storyplan ` block. `@llm4ts/flow/Perimeter`
  fails a story whose branch touched paths outside its `owned` set.
  `@llm4ts/flow/Stories.implementStoriesFlow` runs stories in per-story git
  worktrees under a concurrency cap, each through the unchanged
  `implementPlanFlow`, judges and perimeter-checks the branch, merges it
  into the epic branch one at a time, re-gates the epic head after every
  merge (rolling a red merge back), skips a failed story's dependents
  (`failFast` stops instead), resumes by story-entry hash, treats the
  coder's `BLOCKED_ON:` reply as a typed `MissingDependency`, and writes
  the board and an `EpicReport` whose usage figures are estimates.
- `@llm4ts/flow/GitTool`: `merge` (a conflict fails typed with the
  conflicting paths and aborts), `addWorktreeNewBranch`, `removeWorktree`
  with `force`, `branchExists`, `deleteBranch`, `isAncestor`.
- `@llm4ts/flow/FlowContext`: optional `contextFor(workDir)` — the runner
  rebinds every seat to another directory (a story worktree) while sharing
  the run's events and cost tracker.
- New typed errors: `StoryPlanInvalid`, `PerimeterViolation`,
  `MissingDependency`, `MergeConflict`, `StoryFailed`.
- New flow `epic-stories`: a reasoning seat (`LLM4TS_REASONER`, default
  claude) splits an epic into a story plan, persisted for approval
  (`--plan-only`; an existing file wins over regeneration), then `pi`
  coders (`LLM4TS_CODER`) implement the stories in parallel worktrees under
  `--concurrency` (default 3), each judged and perimeter-checked before its
  merge into `epic/<epic-id>`; `--fail-fast` stops at the first failure.
  The expected split of the demo epic is committed as
  `flows/fixtures/epic-stories/conto-bonifico.md`.
- **Fixed**: the built-in flows shipped inside `@llm4ts/shell` could not
  load `convert-page`, `convert-all` (and now `epic-stories`): they import
  `./lib/<name>.ts`, and `scripts/sync-shell-flows.mjs` copied only the
  top-level scripts. The sync now transpiles `flows/lib/*.ts` beside them
  and rewrites relative `.ts` specifiers to the shipped `.js`.
- **Fixed**: a fresh `npm install` of `@llm4ts/shell` resolved
  `@effect/platform-node-shared` to a newer beta (the transitive range is
  `^4.0.0-beta.102`) whose modules the pinned `effect` beta does not have,
  and npm's peer resolution spun for minutes before failing. The shell now
  pins `@effect/platform-node-shared` at the same exact beta as everything
  else, so consumers resolve the matching version.
- New fixture `examples/internet-banking/portal`: a client-only retail
  internet-banking SPA (Vite, React 19, Effect HttpApi contracts over a
  stateful fake transport, English and Italian, per-feature dictionaries,
  routes and nav with `App.tsx` as the single composition point, Profilo as
  the exemplar feature) — the target of the `epic-stories` demo, with seed
  and smoke scripts and a runbook.

## 0.15.1

- **Fixed**: a structured call whose reply did not decode as the requested
  JSON (`Failed to parse response as structured output: …`) failed the flow
  outright. The retry decorator now re-asks up to `parseRetries` times
  (default 2, independent of the transient and flaky budgets) with the
  parse failure quoted back to the model and an instruction to reply with
  the JSON alone — `repairPrompt` in `@llm4ts/flow/TransientRetry`. Every
  re-ask is the original prompt plus the latest failure, never a repair of a
  repair. A transient or flaky failure inside a structured call still takes
  its own budget and re-sends the same prompt. Streams and tool calls are
  untouched: `isStructuredParseFailure` is a `ParseError`, which only the
  structured entry points raise.

## 0.15.0

- `modernize-extract` extracts and judges the programs of a wave
  concurrently: `LLM4TS_EXTRACT_CONCURRENCY=<n>` (default 1, the previous
  sequential behaviour). The programs are independent — each analyst reads
  only its source and resolved closure and writes only its own four files —
  so this divides wall time without changing tokens, cost, or the bench
  projection. Supporting changes:
  - `extractProgramsResumably` (`@llm4ts/modernize/Artifacts`) takes
    `{ concurrency, onCreated }`: units run under a bounded `Effect.forEach`,
    `onCreated` runs per program once its artifacts are on disk (the seam
    for pattern tagging and the program's commit), and a failure stops new
    programs from starting while the ones in flight finish and land before
    the first failure, in unit order, is re-raised. `programArtifactPaths`
    names a program's four files.
  - `GitTool.commitPaths(message, paths)` stages and commits only the named
    paths (additions, modifications, deletions; an empty list is
    `NothingToCommit`). The per-program commit uses it under one permit, so
    a sibling's half-written artifacts never ride along the way `commitAll`'s
    `git add -A` would sweep them in.
- **Fixed**: a Gemini CLI turn halted by its loop breaker ("A potential
  loop was detected … The request has been halted", or a bare "Loop
  detected") failed the flow outright. The turn is lost, the quota is not,
  and a fresh process with the same prompt ordinarily completes — so the
  retry decorator now classifies it as a flaky stream (the fresh-retry
  budget, six attempts by default; `isFlakyStream` is true, `isTransient`
  false), and the Gemini provider makes sure the reason reaches it:
  `geminiLoopDiagnostic` lifts the stderr line into an anonymous stream
  error the way quota diagnostics already were, and a halted turn that
  still exits 0 with no assistant text fails as a `ProviderError` naming
  the halted turn instead of surfacing as an empty response. The signal
  list lives once, in `@llm4ts/core/providers/CliSupport`
  (`loopDetectionSignals`, `isLoopDetectedMessage`).
- **Fixed**: `GitTool` reported a `Process` error instead of `NothingToCommit`
  when the tree held only untracked files — git says "nothing added to
  commit" there, not "nothing to commit".

## 0.14.0

- **Fixed**: `modernize-survey` reasoned about every estate in COBOL terms.
  The graph-refine and triage prompts were hard-coded in the flow script
  (dynamic `CALL`s, `EXEC PGM=&PGM`, PROC expansions), so a J2EE run under
  `packs/j2ee-nextjs-spa` swapped the regexes but not the instructions.
  `@llm4ts/flow/Survey` now exports `surveyRefinePrompt` /
  `surveyTriagePrompt`: a stack-neutral frame that states the graph's
  provenance from the pack's own `## Survey:` rule names and takes the
  stack-specific paragraph from two new pack sidecars,
  `prompts/survey-refine.md` and `prompts/survey-triage.md`. The COBOL packs
  carry the former wording verbatim; `j2ee-nextjs-spa`, `jsp-nextjs`, and
  `jsp-bff-nextjs` describe web.xml mappings, includes, forwards, redirects,
  form and ajax targets, and how to weigh fragments, servlets, and ESB
  wrappers. A pack without the sidecars gets a neutral default.
- **Fixed**: discovery overflowed its 1 000-result cap on any real J2EE
  estate before the first source was seen — every file under the repository
  root counted, `.git/objects`, `target/`, and `WEB-INF/lib` included, and
  the only override was for read bytes. `Workspace.discover` now takes
  `matching`/`excluding` regexes so the cap counts candidate units;
  `surveyGraph` and `matchingFiles` pass the pack's `sources:` through it;
  `WorkspaceLimits.excludeDirs` prunes `.git`, `.hg`, `.svn`,
  `node_modules`, `target`, `build`, `dist`, and `out` at any depth
  (`LLM4TS_EXCLUDE_DIRS=<names>` replaces the list);
  `legacySourceWorkspaceLimits` allows 20 000 results
  (`LLM4TS_MAX_DISCOVER_RESULTS=<count>` overrides); packs gain an optional
  `exclude:` regex for vendored or generated sources; and the survey aborts
  an overflow with those knobs named instead of a bare limit number.
- **Fixed**: path-shaped edge targets never matched a unit. A JSP include
  of `header.jsp` captured that path while the node was named `header`, so
  every layout fragment showed zero incoming edges and the inventory flagged
  the most-included files in a web estate as retire candidates — with the
  triage prompt told to trust it. `surveyGraph` now folds a capture onto the
  unit whose basename matches; unknown references stay as captured.

## 0.13.5

- `@llm4ts/flow/AzureDevOpsTool` reads and writes a work item's own links,
  the ones Azure DevOps holds natively where a GitHub issue has only prose:
  - `workItemLinks(id)` decodes `System.LinkTypes.*` relations from
    `az boards work-item show --expand relations` into `WorkItemLink`
    values. Artifact links and hyperlinks share that array and are skipped
    here, exactly as `developmentLinks` skips these.
  - `linkWorkItem(id, kind, targetId)` adds one. A work item link takes
    `--target-id`, where an artifact link takes the `--target-url` of a
    `vstfs:` URI — the CLI accepts both flags on the same command, so
    confusing them is silent.
  - `WorkItemLinkKind` covers `Parent`, `Child`, `Related`, `Predecessor`
    and `Successor`, with `linkReferenceName` / `linkKindOfReference`
    mapping to and from the `System.LinkTypes.*` reference names. Forward
    points away from the primary end (a parent's link to its child is
    `Hierarchy-Forward`), and an item's `Predecessor` is the one it waits
    for — which is what "blocked by" means on a board.
  - `workItemIdOfUrl` reads the id from a relation's REST url.

## 0.13.4

- **Fixed**: `LLM4TS_CODER=gemini-cli` ran **claude**. `coderFromEnv`
  matched only the short names (`gemini`, `agy`, …) and its `default:`
  branch returned claude, so any other value — a connector's own id, a
  typo — silently selected a different vendor's CLI. `gemini-cli` is the
  id llm4ts prints in events, traces and errors, which makes it the name
  an operator is most likely to write.

  Every coder now answers to its connector id as well as its short name,
  trimmed and case-insensitively. The ids are derived from the presets, so
  renaming a connector cannot leave a stale alias behind.

- New `coderFromEnvironment` — the checked reading, matching
  `apiConnectorFromEnvironment`: an unset variable is still the claude
  default, but an unknown one fails with `ScriptUsage` naming the coders
  llm4ts knows instead of running one the operator did not ask for. The
  `llm4ts` CLI uses it. `coderFromEnv` keeps its signature and its
  fall-back-to-claude behaviour for existing callers, and now resolves
  aliases.

- New `coderIds` and `coderFor(name)` for consumers that validate their
  own configuration.

## 0.13.3

- **Fixed**: `listWorkItems` crashed with
  `SchemaError: Unexpected end of JSON input` whenever the query matched
  nothing. The Azure CLI prints **nothing** for a command whose
  implementation returns `None` — not `[]` — and `az boards query` returns
  `None` precisely when the WIQL matches no work items. So an empty queue
  arrives as empty stdout with exit code 0, which is the ordinary state of
  a board between pieces of work rather than a failure.

  `parseWorkItems` (and `parseWorkItemIds` through it) now reads empty
  output as no rows. Malformed output is still a decode error: only
  emptiness means "nothing matched".

## 0.13.2

- **Fixed**: every `listWorkItems` call was rejected by Azure DevOps with
  `TF51006: The query statement is missing a FROM clause`. The WIQL was
  built as `SELECT TOP n [System.Id], … FROM WorkItems …`, and WIQL has no
  `TOP` clause — it looks like SQL, but the grammar is only SELECT / FROM /
  WHERE / ORDER BY / ASOF. The row cap is the REST `$top` parameter, which
  `az boards query` gives no way to send. `TOP n` leaves the SELECT list
  unparseable, so the server never reaches FROM and rejects the query
  whole.

  `wiqlFor` no longer emits it, and `WorkItemFilter.limit` is applied to
  the decoded result instead. The query keeps its `ORDER BY [System.Id]
ASC`, so the prefix that survives is exactly the rows `TOP` would have
  returned, in the same order.

- New `defaultWorkItemLimit` (100) in `@llm4ts/flow/AzureDevOpsTool`, the
  cap `listWorkItems` applies when a filter names none.

## 0.13.1

- **Fixed**: CLI tools that install as a `.cmd` on Windows could not be run
  at all. `az` and an npm-installed `gemini` are batch files there, and
  `nodeProcessExecutor` spawns without a shell — which never appends a
  PATHEXT extension (so a bare `az` is not found) and, since
  CVE-2024-27980, refuses to spawn a batch file outright (`spawn EINVAL`).
  The same word typed at a PowerShell prompt works, because a shell does
  both of those things.

  The executor now does them itself, for batch files only: resolve the
  command through PATHEXT, then hand it to `cmd.exe /d /s /c` with each
  argument quoted for the Microsoft C runtime. Turning on Node's
  `shell: true` would not do — it builds its command line as
  `${file} ${args.join(" ")}` with no quoting at all, which splits any
  argument containing a space and hands a WIQL `<>` to cmd.exe as
  redirection.

  Nothing changes off Windows, or on it for a real executable: `git`,
  `node` and `.exe`-shipped CLIs are still spawned directly.

- New `@llm4ts/runner/WindowsCommand`: `quoteArgument`, `resolveCommand`,
  `isBatchFile`, `batchInvocation`, `windowsInvocation` — the pure pieces
  of the above, exported so consumers can reason about them and so they are
  testable on any platform (they use win32 path semantics explicitly rather
  than inheriting the host's).

## 0.13.0

- `@llm4ts/flow/AzureDevOpsTool` reads and writes a work item's
  **Development** section — the links that tie a work item to the git
  objects that implement it, which is how Azure DevOps expresses what
  GitHub gets from an issue living inside a repository:
  - `developmentLinks(id)` decodes the `ArtifactLink` relations
    (`az boards work-item show --expand relations`) into `GitArtifact`
    values. Non-git Development links (builds) and ordinary hierarchy
    relations are skipped rather than half-decoded.
  - `linkArtifact(id, artifact)` adds one, via
    `az boards work-item relation add`.
  - `repository(name?)` resolves a repository's GUIDs through
    `az repos show`, because artifact URIs address projects and
    repositories by id and no caller can derive those from a name.
  - `artifactUri` / `parseArtifactUri` build and read the `vstfs:` URIs
    (`Ref`, `PullRequestId`, `Commit`). The project/repository/value
    triple is one percent-encoded segment, which is what lets a branch
    name keep its slashes; a malformed escape yields `undefined` rather
    than a thrown `URIError`.
- `workItemShowArgs` takes an optional `expand` (`relations` / `all`).
- **Fixed**: a work item whose Development section has never been touched
  omits `relations` entirely rather than sending an empty array. A
  constructor default does not apply on decode, so that — the normal state
  of every work item — would have failed to parse.

## 0.12.0

- **Breaking**: `@llm4ts/flow/AzureDevOpsTool` drives the `az` CLI instead
  of the Azure DevOps REST API (ADR 0011), so it matches the `gh` protocol
  its siblings already use. `makeAzureDevOpsTool` now takes a process
  executor and a working directory where it took an `HttpClient`;
  `AdoRequest`, the `*Request` builders, `authorizationHeader`, and
  `parseWiqlIds` give way to exported argv builders and `--output json`
  parsers
  (`parseWorkItemIds` is the replacement). Every call passes
  `--detect false` so the CLI cannot retarget another organization from a
  git remote, and `quoteWiql` escapes WIQL literals so a tag cannot rewrite
  a query.
- **Breaking, security**: `AdoConfig.pat` is removed. Azure DevOps
  credentials belong to the CLI (`az devops login`, or
  `AZURE_DEVOPS_EXT_PAT` read by `az` itself), exactly as GitHub's belong
  to `gh` — the library no longer accepts, holds, or forwards a token. It
  adds no variables of its own to the `az` process either; the child
  inherits the host's environment, which is how `az` reads that variable,
  so a PAT stays in the environment and never reaches argv or a log.
- `AzureDevOpsTool` grows the control-plane operations the CLI makes cheap:
  `listWorkItems` (one WIQL call returns whole work items, no id fan-out),
  `readComments`, `writeComment`, `createWorkItem`, `editTags`
  (read-merge-write over the semicolon-joined `System.Tags` field, matching
  the service's case-insensitive tags), `openPrForBranch`, `updatePr`,
  `writePrComment`, `prPolicies` (branch-policy evaluations mapped to
  `Success` / `Failure` / `Pending`), and `completePr`. `WorkItem` gains
  `createdBy` and `changedDate`; `createPr` reuses an active pull request
  for the branch instead of failing on a duplicate.

## 0.11.0

- Read-only is a capability removal, not a request (ADR 0010,
  `specs/pending/cli-read-only-enforcement.md`): claude's `readOnly` now
  emits a `--tools Read,Grep,Glob,Skill` allowlist — orca #89 proved plan
  mode removes no tools and a `disallowed-tools` denylist misses `Bash`
  and MCP write tools by construction. `ConnectorCapabilities` gains
  `readOnlyEnforcement` (`enforced` — claude/codex/pi and API providers;
  `advisory` — the plan-mode family; `ignored` — copilot/cursor), the
  capability matrix documents the grades, and the runner publishes
  `CapabilityUnenforceable` when a `readOnly` seat resolves to a
  non-enforced connector. Explicit `flags.tools` wins on conflict.

- Parity: adopt llm4zio v4.3.0 (`0494a4ad`) — bounded context for the
  modernization pipeline (`specs/pending/llm4zio-4.3.0-parity.md`):
  - **Fixed**: `TransientRetry` no longer retries deterministic client
    errors. Gemini wraps every error — including 400s — in
    `[API Error: …]`, so the `"api error"` transient signal retried
    unfixable failures three times and reported them as transient. A
    deterministic-4xx guard now wins; new `isContextOverflow` /
    `isContextOverflowMessage` classifiers share one phrasing list with
    `Context.withShrink`.
  - New `@llm4ts/flow/Context`: `cap` (hard character cap, marker
    included, head ¾ / tail ¼), `capped` (caps, publishes a `FlowEvent`,
    records the truncation), `withShrink` (full → ½ → ¼ retry ladder for
    prompt-too-large failures; exhaustion names the knob), `budget`
    (`LLM4TS_CONTEXT_BUDGET`, default 400k chars, with
    `LLM4TS_JUDGE_SOURCES_LIMIT` as the deprecated alias), `truncations`
    and `isolateTruncations`. Truncations are recorded only by
    `capped`/`withShrink`, so no call site can truncate silently.
  - `Provenance.contextTruncations` (defaulted; old manifests still load)
    — the implement, review, and verify flows append this run's recorded
    truncations to `provenance.json`, so a verdict rendered on a
    partially-read spec pack says so in the evidence chain.
  - `GitTool.diffVsBaseScoped(base, paths)` — path-scoped diff; empty
    paths yield `""` (never the whole diff) and the `GitRead` guard still
    runs, so denials still audit.
  - `Pack.programFiles` template + `filesFor(program)` (compiled
    `RegExp`; case-insensitive name-match fallback), and
    `Survey.closureFor` — the breadth-first, cycle-safe, bounded include
    closure.
  - New `@llm4ts/flow/ProgramJudge`: per-program spec-compliance judging
    (each call sees one program's spec and one program's diff slice),
    cached per program via `ReviewCache`; a spec'd program with no
    matching changed file is a **Critical** finding, not a silent pass.
  - Modernize flows decomposed: implement uses a fresh chat per task and
    per-program judging plus a bounded traceability pass; review scopes
    each lens to the diff of the files it matched and drops the diff from
    the distill prompt; verify triages equivalence failures per program;
    extract hands the analyst a resolved include closure (bounded by
    `LLM4TS_ANALYST_TURNS` / `LLM4TS_MAX_CLOSURE_FILES`) and uses the
    shared Context ladder; survey caps its graph-refine and triage
    prompts.

## 0.10.0

- `BasecampTool.writeCardComment` returns the created `CardComment`
  (parsed from `comments create --json`; it returned void), and the new
  `editCardComment(commentId, body)` updates a comment in place via
  `comments update` — the pair a consumer needs for living work-log
  comments edited as agents work, the same evolution
  `GitHubTool.writeIssueComment` took in 0.7.4 for Nightcall's living
  checklists. Driven by Dunder Mifflin's ongoing-work trace design.

## 0.9.1

- `effect` is pinned to the exact beta (4.0.0-beta.102) in every
  package's peer range and in the pack-smoke consumer. The 0.9.0 release
  gate failed when the caret range resolved effect 4.0.0-beta.104, which
  removed `Schema.TaggedErrorClass`; prerelease betas break APIs, so the
  supported version is now stated exactly. Upgrading the effect pin is a
  deliberate migration, not a range drift. (0.9.0 was never published.)

## 0.9.0

- `BasecampTool` grows the memory/policy surface: `listMessages` and
  `createMessage(title, body)` (posted with `--no-subscribe`) for
  message-board lesson posts, `listTodolists` and `listTodos(id)` for
  read-only checklist rubrics. Message/todolist commands pass `--project`
  only (never `--card-table`); list decoders stay null-tolerant. Driven
  by Dunder Mifflin's agency-memory design: lessons as searchable,
  CEO-curatable messages; policy as CEO-editable todolists.

## 0.8.1

- `BasecampTool` list decoders (`parseCards`, `parseCardComments`,
  `parseColumns`) tolerate the CLI's `null` output for empty listings —
  an empty column printed `null`, not `[]`, and `listCards` failed with a
  parse error. Found by the first consumer (Dunder Mifflin) on its first
  heartbeat against an empty board; steps already handled this.

## 0.8.0

- New `@llm4ts/flow/BasecampTool`: a Basecamp card table as an agent work
  queue, wrapping the `basecamp` CLI through the same `ProcessExecutor`
  protocol, args-builder style, and capability guards as `GitHubTool`.
  Columns are data discovered from the board (one cached fetch per tool
  instance) with case-insensitive `resolveColumn` failing typed
  (`ColumnNotFound` lists the available titles); cards
  list/read/move/create/assign, card comments, and card steps round out
  the claim→work→report→done loop. Card and comment bodies stay verbatim
  rich-text HTML in `contentHtml` fields — writes pass through to the
  CLI, which accepts Markdown. ADR 0009.
- Core capabilities grow `BasecampRead`/`BasecampWrite` and a `basecamp`
  grant level in `Grants`; grants serialized before the field existed
  decode as `"None"`, so old persisted grants deny Basecamp access.

- `GitHubTool.readIssueComments` decodes an issue's comment thread
  (author login, body, createdAt) via `gh issue view --json comments` —
  the read side of the comment channel, letting a consumer's triage agent
  act on human feedback (e.g. an epic-validation loop where the CEO's
  comments seed the next iteration's decomposition).

## 0.7.5

- `GitHubTool` gains `mergePr` (method squash/merge/rebase, optional
  `--delete-branch`) and exposes `viewOpenPr` — the open PR whose head is
  the working directory's current branch. Together with `prChecks`, a
  consumer can implement continuous delivery: verify a PR's checks are
  green and merge it without a human click. Same `gh` protocol and
  `GhRead`/`GhWrite` guards.

## 0.7.4

- `GitHubTool.writeIssueComment` returns the created comment's
  `IssueCommentRef` (parsed from the URL `gh issue comment` prints;
  undefined when absent), and the new `editIssueComment` PATCHes a
  comment body via `gh api` — together they let a consumer post a plan
  as a task-list comment and check items off by editing it as work
  completes. Same protocol and guards; ADR 0008 lineage.

## 0.7.3

- Backend-reported cost reaches invoices. `TokenUsage` gains an optional
  `costUsd`; the Claude CLI connector and agent session parse the result
  event's `total_cost_usd` into it, `CostTracker` sums it per cell and
  prefers it over pricing-table estimates (which only fill in when the
  backend reported nothing), and the result event's `modelUsage` key
  doubles as a model-name fallback so usage stops rendering as
  `(unknown)` when the init line was missed. Driven by a Nightcall run
  that burned 766k coder tokens and invoiced $0.00.
- `implementPlanFlow` accepts `noopTaskPolicy: "complete"`: an unconfirmed
  no-change task is marked complete with an Info notice instead of
  aborting the flow. Default stays `"fail"`. For pipelines whose final
  state is re-judged downstream (CI gate, fresh-context QA), one coder
  that will not utter TASK_ALREADY_SATISFIED no longer sinks a branch of
  otherwise-finished work — the failure mode that killed three attempts
  on the same issue while its importers sat complete and green.

## 0.7.2

- Equivalence observations accept JSON scalars. A replay harness dumping a
  COBOL record emits numerics as JSON numbers, but the observation schema
  required strings, so `{"ZSTC": 0}` failed the whole replay stage with
  `Expected string, got 0 at [0]["fields"]["ZSTC"]` instead of producing a
  diff. Field maps (`fields`, `key`, `set`, and a vector's `inputs`) are now
  canonicalised to strings on every side that reads them — replayed output,
  stored vectors, and the model-generated vectors — so comparison stays
  string-based and symmetric. `null` reads as no value (empty). Note that
  JSON numbers carry no trailing zeros: a harness needing fixed precision
  (money, `PIC 9(5)V99`) should emit those fields as strings, which
  `flows/README.md` now states.

## 0.7.1

- A finished task is no longer lost to a base-ref lookup (issue #8). A
  36-minute implement stage died on `git diff --name-only main...HEAD`, with
  the failure reported as nothing but that command. Three fixes:
  - `defaultBase` returned the literal string `"main"` when it could not find
    a remote HEAD, without checking that any such ref existed. In a repository
    with no remote and a differently named default branch — exactly what
    `modernize-seed` produces — the next diff failed with "unknown revision".
    Every answer is now verified with `rev-parse --verify` (`origin/HEAD`,
    `origin/main`, `origin/master`, `main`, `master`), falling back to the
    branch's root commit so a diff still describes the work.
  - Changed files only narrow which reviewers run, so `reviewAndFixLoop` no
    longer fails when that lookup fails: it publishes an explanatory notice
    and runs every reviewer, which is what an empty list already meant.
  - `ProcessError.message` is only the command that failed. The new
    `describeFlowError` appends the process output that explains it, so stage
    failures and the final "flow failed" line read
    `git diff --name-only main...HEAD: fatal: ambiguous argument …` instead of
    just the command.

## 0.7.0

- Runs show what the agent is doing while it does it (issue #6). A stage
  driving a coding agent rendered as a bare spinner for minutes; two gaps
  caused that:
  - CLI connectors emit a zero-delta chunk per tool call, but `collect` folds
    a stream into its final response and dropped them, so no `ToolUse` event
    was ever published — the terminal already knew how to draw one. The new
    `@llm4ts/flow/Activity` seam (`withToolActivity`, `toolUseFrom`,
    `summariseToolArgs`) republishes them, and `Chat` (with an `events` sink)
    and `completeAndPublish` wrap their streams with it. Arguments are
    summarised to their salient value on one bounded line, so a call renders
    as `● run_shell_command (ls -R docs/modernization)` rather than a JSON
    blob or a whole file body.
  - `makeTransientRetry` — which already published
    `⟳ flaky stream (fresh retry) — retry 1/6: …` notices — was never wired
    to anything. Every seat the runner resolves (coder, reasoning, reviewers)
    is now wrapped, so a flaky CLI stream (empty response, malformed tool
    call) retries visibly instead of failing the whole stage silently. The
    connector's other members, `capabilities` included, are preserved.

## 0.6.3

- Runs report their token usage and cost again (issue #4). Two independent
  faults produced the same "cost: no usage reported (the selected backend
  emits no token counts)" line:
  - The Gemini CLI reports **per-model session metrics** —
    `stats.models["<model>"].tokens` with `prompt`, `input`, `candidates`,
    `thoughts`, `cached`, and `total` — but the stream parser only understood
    a flat `{total_tokens, input_tokens, output_tokens}` shape, so every
    gemini run discarded its counts. `parseGeminiStreamStats` now sums the
    per-model metrics across every model a run touched (a quota fallback
    reports both), maps `prompt` to the uncached input the pricing table
    expects, counts thinking tokens as output, and still accepts the flat
    shape. Partial counts are no longer dropped wholesale.
  - `executeStructured` discards the usage its provider reported, and the
    modernization phases and reviewer lenses are built almost entirely from
    structured calls — so no `TokensUsed` event was published on those paths
    regardless of backend. The new `@llm4ts/flow/Usage` seam
    (`structuredAndPublish`, `publishUsage`, both re-exported from
    `@llm4ts/flow/Flow`) publishes usage alongside the decoded value, and
    survey, extract, verify, review, and the review-and-fix loop now use it.
    A schema retry publishes its own usage, because it costs its own tokens.

  Not yet covered: the structured calls in `Planner` and `PrSummary`, which
  take no event sink today; their usage remains unreported.

## 0.6.2

- The estate-reading modernization phases (survey, extract, bench) open the
  legacy repository with a new `legacySourceWorkspaceLimits`: an 8 MiB
  per-file read cap instead of the 1 MiB workspace default, which failed an
  entire survey on its first multi-megabyte program or generated copybook.
  `LLM4TS_MAX_READ_BYTES=<bytes>` overrides the cap for estates that exceed
  even that, and `WorkspaceLimitError` now names the offending file
  (`read bytes exceeded limit 1048576; received 1659258 (path/to/file)`), so
  a limit hit is actionable without a debugger.

## 0.6.1

- The built-in flow tier ships transpiled JavaScript instead of TypeScript.
  Node refuses to strip types from `.ts` files under `node_modules`
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so an installed
  `@llm4ts/shell` (npx, `npm install -g`) crashed on `llm4ts run <flow>` —
  0.6.0's from-anywhere pack discovery only worked from a repo checkout.
  `sync-shell-flows` now transpiles each flow with the TypeScript compiler,
  flow discovery accepts `.js` alongside user-authored `.ts` flows (project
  and global tiers are unchanged), and the pack smoke test now launches a
  built-in flow from the installed `node_modules` layout — the check that
  would have caught this before publish.

## 0.6.0

- Modernization pack discovery no longer requires launching from a directory
  that holds `packs/`. The new `@llm4ts/runner/Packs` seam (`openPack`,
  `locatePack`, `loadUniversalPatternCards`) resolves `LLM4TS_PACK` (default
  `packs/cobol-springboot`) against the launch directory first, then against
  the flow script's own directory; an absolute `LLM4TS_PACK` is used as-is,
  and a missing pack fails with a `PackNotFound` error naming both searched
  roots instead of an opaque `pack.md` read error. All seven modernize flows
  route through the seam, and pack-relative reads (prompts, pack patterns,
  `lessons.md`, the scaffold) follow the directory the pack was actually
  found in.
- `@llm4ts/shell` now ships the modernization resources its built-in flows
  need: `sync-shell-flows` copies `packs/`, `patterns/`, and `fixtures/`
  alongside the flow scripts, and `@llm4ts/modernize` joins the shell's
  dependencies so the built-in modernize flows resolve. Together with the
  discovery fallback, `llm4ts run modernize-survey --repo <estate>` works
  from any directory.
- `llm4ts run` accepts `--repo <path>` directly and forwards it to the flow,
  matching `llm4ts ask`; previously only the `run <flow> -- --repo <path>`
  spelling reached the flow.
- `flows/README.md` documents the pnpm workspace footgun the discovery
  fallback cannot fix: `pnpm --filter @llm4ts/flows …` invoked outside the
  llm4ts checkout prints pnpm's `No projects found in "<dir>"` and exits 0
  without running anything — a message easily mistaken for the Gemini
  "No project found" credential error that `llm4ts doctor` explains.
- The Release workflow gains a `workflow_dispatch` trigger: run it manually
  against `main` after a version bump and it verifies the lockstep versions,
  runs the full verification chain, publishes, and pushes the matching
  `vX.Y.Z` tag itself. Tag-driven releases behave exactly as before.

## 0.5.0

- `@llm4ts/flow/GitHubTool` gains `createIssue` (title, body, labels;
  returns the parsed `IssueRef`), completing the work-queue surface for
  consumer-side epic decomposition — a triage agent splitting one epic
  issue into child work items. Same `gh` process protocol, `GhWrite`
  guard, and args-builder style; ADR 0008 amended accordingly.

## 0.4.0

- `@llm4ts/flow/GitHubTool` gains four work-queue operations so a GitHub
  repository can serve as an agent work queue: `listIssues` (label, state,
  and assignee filters, schema-decoded into the new `IssueSummary` via the
  new `RepoRef`), `editIssueLabels` (repeated add/remove flags; an edit
  with no labels on either side is a no-op that never spawns `gh`),
  `assignIssue`, and `closeIssue`. All four follow the existing `gh`
  process protocol and are guarded by `GhRead`/`GhWrite`. This is an
  intentional additive extension beyond the pinned llm4zio v4.2.0 `GhTool`
  surface, recorded in ADR 0008 and the parity ledger; the first consumer
  is the Nightcall work-queue orchestrator.

## 0.3.1

- `llm4ts doctor` gains a prerequisites section: environment a connector needs
  before a run starts, as opposed to whether its CLI is installed. The first
  check covers the Gemini CLI, which resolves credentials during auth setup and
  fails a Workspace or enterprise account with "No project found" when neither
  `GOOGLE_CLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT_ID`, `GEMINI_API_KEY`, nor a
  Vertex AI configuration is present — a message that names nothing about
  llm4ts. A personal OAuth login needs no environment at all, so an
  unconfigured environment is reported as a caveat rather than a failure, and
  the hint names the shell-startup trap that commonly hides the variable from
  non-interactive shells and IDE terminals. Key values are never echoed.

## 0.3.0

- Legacy modernization reaches full parity with the pinned source's example
  suite. The four target-side phases ship as flows —
  `modernize-seed` (deterministic clean-room seeding with a provenance
  manifest), `modernize-implement` (per-task implementation behind the pack's
  gates, plus a branch-level spec-compliance judge), `modernize-verify`
  (generated equivalence vectors, replay, rule coverage, failure triage into
  plan tasks), and `modernize-review` (lens review distilled into fixes,
  improvements, and pack lessons) — alongside `modernize-bench`, which
  measures an extraction run and feeds the survey's per-wave cost projection.
- New `@llm4ts/flow/Wall` enforces the clean-room boundary every target-side
  phase checks, and `@llm4ts/flow/Patterns` loads the translation pattern
  cards extraction tags and implementation injects. Both are covered by
  deterministic tests.
- `modernize-extract` closes its remaining fidelity gaps: per-program judge
  verdicts are cached and fingerprinted (`gate/<NAME>.json`), an empty judge
  response retries at half then quarter context, traceability fragments are
  tagged with the pattern cards their source matches, and a turn-limit trip
  after the artifact landed keeps the work.
- All six reference packs ship under `flows/packs/` — `cobol-springboot`,
  `cobol-kafka`, `ace-integration`, `ace-kafka`, `jsp-bff-nextjs`, and
  `jsp-nextjs` — with the four target scaffolds they seed
  (`spring-boot-service`, `kafka-streams-service`, `spring-bff`, `nextjs-spa`),
  25 universal COBOL pattern cards, and `cobol-kafka`'s pack-local
  event-streaming cards. `flows/test/pack.test.ts` validates every pack:
  manifest fields, gates, judge rubric, compilable coverage/survey regexes,
  prompt sidecars, reviewer lenses, and that each declared scaffold and replay
  script actually ships. `@llm4ts/flow/Package` now exposes `packageVersion`
  for provenance manifests.

- Every modernization phase is covered by an offline end-to-end smoke: the
  flows, runner, pack loader, gates, replay harness, and git all run for real
  with only the coding-agent binary stubbed. Three bugs surfaced and were
  fixed: `${dir}/**/*` never matched files directly under a directory, so
  `modernize-seed` silently copied zero specs and still reported success (the
  same glob was gathering spec text in `-implement` and `-review`);
  `modernize-verify` built its provenance update as a plain object, which the
  schema encoder rejected at the end of an otherwise successful run; and
  `modernize-implement` left the final task's plan update uncommitted.
- `modernize-bench` now measures tokens, not just wall-clock: structured calls
  report their usage through the event tap, and the evaluator's seat is
  wrapped so judge tokens are attributed too.
- `modernize-seed` aborts when a spec pack contributes no specs instead of
  seeding an empty target.

## 0.2.2

- New modernization flows, porting `llm4zio`'s legacy-rooted phases:
  `flows/modernize-survey.ts` (deterministic dependency graph, LLM
  graph-refine with evidence, triage, human-approved wave plan) and
  `flows/modernize-extract.ts` (per-program resumable spec extraction,
  layered SpecChecks + LLM-judge gate, bounded fix rounds, approval-gated
  spec pack). Both ship as shell built-ins; the target-side phases are
  queued in `specs/pending/modernize-flow-suite.md`, with divergences
  recorded in `docs/parity.md`.

## 0.2.1

- Republish: `@llm4ts/shell@0.2.0` reached npm with unrewritten
  `workspace:*` dependency ranges (published with `npm publish` instead of
  `pnpm publish`) and was uninstallable. 0.2.1 is identical in content
  across all packages and published via the release workflow.

## 0.2.0

- **Breaking:** the `llm4ts` bin moves from `@llm4ts/runner` to the new
  `@llm4ts/shell` package (ADR 0006). The old bin's behavior survives as
  explicit verbs: `llm4ts ask "<prompt>" [--repo <path>]` (one-shot
  streaming) and `llm4ts doctor`. `@llm4ts/runner` keeps `Cli` and `Doctor`
  as library exports.
- New `@llm4ts/shell`: three-tier flow discovery
  (`.llm4ts/flows/` > `~/.config/llm4ts/flows/` > built-ins), `run` /
  `list --json` / `view` verbs, an interactive menu with a per-run coder
  override, and child-process flow execution with project-wins module
  resolution. Try it with `npx -y @llm4ts/shell`.
- The runnable agent flows moved from `examples/` to a top-level `flows/`
  directory and now double as the shell's built-in flows; each flow's first
  line is a `//` description the shell lists. `examples/support.ts` is gone —
  flows import the published `@llm4ts/runner` subpaths directly.

## 0.1.4

- `implementPlanFlow` gains `chatPerTask`: each task can run in a fresh
  `Chat` seeded with the configured system prompt plus the plan's current
  completion state, with review-fix rounds sharing that task's chat
  (ADR 0003). `implementTaskLoop` threads the progressing plan into its
  per-task callback.
- No-change tasks are no longer inferred complete: the coder is asked to
  confirm with a literal `TASK_ALREADY_SATISFIED`, and a silent no-op fails
  the task instead of marking it done. Commit-refusal messages now carry
  the tail of the failing gate's output.
- New `docs/flow-authoring.md` — the rung-by-rung guide from one-shot
  prompts to custom spines — pinned to real sources by sync tests.
- Specs are read-only for autonomous agents (ADR 0004).

## 0.1.3

- Review-loop robustness at the structured-output boundary: decoding-side
  defaults for reviewer/judge/plan schemas (a model omitting an optional
  field no longer hard-fails the flow), one bounded reviewer retry on parse
  errors, review diffs switched to `git diffAll` so untracked new files are
  visible to reviewers, empty-diff tasks skip review and commit, and
  `implementPlanFlow` refuses to commit while a configured lint gate is
  still failing after review settles.
- Ralph-grade terminal observability: run header with seats and trace path,
  per-stage durations, `LLM4TS_TIMESTAMPS=1` line timestamps, honest cost
  summary (no empty sections; explicit note when a backend reports no token
  counts), and a closing line with total duration and stage counts.

## 0.1.2

- No library changes. Added `pnpm version:set` for lockstep version bumps,
  the Ralph autonomous-loop tooling (`ralph-auto.sh`, `RALPH_AUTO_PROMPT.md`,
  `specs/`), and engineering-guide updates.

## 0.1.1

- No functional changes. Releases now publish through npm trusted publishing
  (OIDC) instead of a long-lived token, with provenance attestation retained.

## 0.1.0

- Added `@llm4ts/flow/Flow` with `implementPlanFlow` (the plan → branch →
  per-task coder/review/commit spine) and `completeAndPublish`; examples now
  compose it instead of hand-assembling the loop.
- Added the `llm4ts` CLI `--help`, `--version`, and `doctor` (connector and
  credential health report); errors now name the environment variable or
  missing binary that fixes them.
- Promoted `LLM4TS_PROVIDER`/`LLM4TS_MODEL` resolution
  (`apiConnectorFromEnvironment`) and script helpers (`resolveFlowInput`,
  `runFlowMain`) from the examples into `@llm4ts/runner`.
- Introduced `makeApiConnector` and CLI `versionProbe` factory seams; the six
  API providers and eight CLI connectors now share health, structured-output,
  and capability derivation.
- Consolidated connector identity (`connectorProvider`,
  `connectorDefaultBaseUrl`) and removed a silent OpenAI base-URL fallback for
  unknown API connector ids.
- Shipped in-memory `PlainFileStore`/`Workspace` fakes in `@llm4ts/flow` for
  deterministic tests; flow behavior tests moved into the flow package.
- Removed unused `LlmService` accessor functions, per-provider layer
  constructors, and pass-through streaming aliases (ADR 0002); `effect` is now
  a pinned peer dependency and packages ship LICENSE, README, and source maps.

- Recreated the public LLM, connector, provider, streaming, tool, evaluation,
  observability, flow, repository, replay, cost, benchmark, and equivalence
  contracts from the owned `llm4zio` v4.2.0 baseline.
- Added Node runtime composition, CLI and MCP stdio entry points, terminal
  rendering, and a credential-free executable example.
- Added the six-phase resumable modernization product with human approval gates.
- Added the Promise/exception JavaScript facade and reproducible npm package
  metadata.
- Added source-compatible API configuration enrichment at runner resolution,
  including default endpoints, redacted environment credentials, and target
  repository rooting for CLI agents.
- Added opt-in real examples for HTTP providers, edit-capable coding CLIs, a
  fully local LM Studio-to-pi handoff, and repeated LLM-as-a-Judge evaluation.
- Added atomic stateful chat, structured planning/readiness, file-scoped bounded
  review/fix loops, lint gates, and structured pull-request summaries.
- Added resumable implementation, GitHub issue-to-PR, and executable
  specification-driven development examples.
- Added disposable Rust, Scala, and Java starter repositories plus a seed/run
  script for complete implementation, local, issue-to-PR, and SDD workflows.
