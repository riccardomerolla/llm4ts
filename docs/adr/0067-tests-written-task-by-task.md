# ADR 0067: Tests Are Written Task by Task

Status: Accepted · Date: 2026-12-14 · Amends ADR 0053 · Extends ADR 0034, ADR 0064

## Context

Under ADR 0053 a story's tests were written, reviewed and frozen in one red
phase before its tasks were planned. The tasks then ran one at a time, each
in a fresh chat, and each was gated on every gate, the whole test suite
included.

Read together, those two rules do not fit:

- **A task was gated on tests that were not its own.** After task 1 of
  three, the tests for tasks 2 and 3 were still red, as they had to be. The
  gate charged them to task 1, whose two fix turns were spent on output
  that belonged to later tasks. The task either aborted ("refusing to
  commit") and failed the story, or passed by implementing the whole story,
  which left the remaining tasks with nothing to do.
- **The task's coder was told nothing about them.** Its prompt did not say
  the tests existed, which files they were, that they were frozen, or which
  it was meant to turn green. The coder that wrote them was another chat.
- **A task beside the held coder could not pass at all** (ADR 0034): it may
  only write its own `Owns:` paths, and the red tests needed code in others.
- **A test may import a module that does not exist yet**, so the typecheck
  gate stayed red until the last task.
- **A retry was more lenient than a first run.** On resume the gate baseline
  was recorded with the red tests already failing.

`epic-mvp` never had the problem because it runs one task per story. The
weaker the coder, the more often a story died here.

## Decision

1. **The tasks are planned first, and the tests follow the tasks.** The
   planner is told that each task is one behaviour a test can check on its
   own, and ends every task with a `Tests:` line saying what its tests
   check. This reverses ADR 0053 decision 4, where the planner followed the
   tests.
2. **A task with tests gets two turns in one chat.** The first writes only
   that task's tests. The second writes its code. The coder therefore has
   its tests in context when it writes the code, because it has just
   written them. A test that checks an acceptance criterion the task
   `Satisfies` carries the criterion's tag, `[story#n]` (ADR 0042).
3. **The tests are frozen between the two turns.** When the first turn
   ends, the test files it changed are committed (`<story>: tests for
"<task>"`) and added to the story's frozen tests. A test an earlier task
   froze that this turn changed is put back first. From then on the frozen
   gate, the rescue and later tasks treat them as ADR 0053 treats red tests.
4. **The gate needs no special case.** After a task's test turn the only
   red tests in the suite are its own; after its code the whole suite must
   pass. That is the gate every task already ran.
5. **Red is checked, not required.** With a test gate, the suite runs once
   after the test turn. Tests that already pass are said on the lane and
   written to the findings log for the judge; the task goes on. A task that
   wrote no test goes on too, on the gates alone.
6. **Nothing reviews the tests before the code.** The red-tests reviewer of
   ADR 0053 and ADR 0064 is not run. The story's code review is the tests'
   first reading, and the judge reads them too.
7. **A review finding in a test releases it.** Because that reading comes
   after the freeze, a finding a reviewer or the judge places in a frozen
   test (by its `file`) releases that test for the fix turn that answers
   it. After the fix it is frozen again, and it must still name every tag
   it named (ADR 0064 decisions 2 and 3). A gate's finding never releases a
   test: a test that fails is not a test that is wrong.
8. **A task with nothing to test says so.** `Tests: none` and why. It gets
   no test turn and runs without the test command; the other gates run. The
   story's own gates still run the whole suite before the review, so a
   regression such a task caused is caught there.
9. **Acceptance criteria are still accounted for.** When the tasks are
   done, a criterion whose tag no frozen test names is said on the lane and
   written to the findings log. It does not fail the story: the judge
   scores `tests` with that in front of it.
10. **It is the default, and the old phase stays.** `LLM4TS_TEST_FIRST_PER`
    is `task` by default; `story` is ADR 0053 unchanged. A story that already
    holds story-level red tests finishes that way. A task with no `Tests:`
    line (a revision, a supervisor's task, a plan written before this) runs
    as tasks always did. `epic-mvp` keeps its per-story red phase.

## Consequences

- A story's later tests are written with its earlier code in view. That is
  ordinary test-driven development, and it gives up the property that all
  of a story's tests were written against no code at all.
- A test is frozen before anyone but its author has read it. The review
  that follows can have it rewritten, which ADR 0064 allowed only through
  the supervisor or a person.
- One test-suite run per task with tests is added (the red check), and the
  two red-tests reviewer calls per story are gone.
- A task run beside the held coder writes its tests and code in one turn,
  unfrozen: its tests are frozen by nothing until a later run. Parallel
  tasks are off by default.
- `RedTests` gains `tasks`, the tasks whose tests are written with the
  files each wrote, so a task cut off after its test turn is not asked for
  its tests again.

## Considered and left out

- **Keeping the story-level phase and gating each task on its own tags.**
  It needs per-test evidence to tell whose failure a line is, a mapping
  from tasks to tags the planner declares and nothing checks, and a
  single-task fallback when the evidence is missing. Three mechanisms for
  what the order of work gives for free.
- **A reviewer per task's tests.** It is what made the story-level phase
  slow, and the code review reads the tests anyway.
- **Failing a story on an uncovered criterion.** A weak coder forgets a tag
  more often than it forgets a test; the judge is the better reader of that.
