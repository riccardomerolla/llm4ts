# ADR 0064: Releasing a Frozen Red Test

Status: Accepted · Date: 2026-12-03 · Extends ADR 0053, ADR 0063

## Context

Under test-first (ADR 0053) a story's red tests are written before its
code and then frozen: no later turn may change them, and the gates fail a
change that does. That is what makes them a check of the implementation
and not a mirror of it.

A real epic showed what happens when the frozen test is the thing that is
wrong. The red phase wrote `OicrOrderPlacementServiceTest` with reflection
helpers to reach its subject and with mock stubs it never used, and froze
it. To keep Mockito's strict stubbing from failing those tests without
touching the file, the coder added a method to the production service that
detects it is under test and turns strictness off. The story review marked
both the production hack and the test's reflection helpers Critical. The
hack could only go if the test changed, and the test could not change. The
rescue rewrote it and was stopped by the frozen gate.

The supervisor (ADR 0063) read all of this correctly, and under "tasks and
advice only" could do one thing: decline, and say a person had to unfreeze
the test. There was no way for a person to do that either, short of
deleting state files by hand. The story stayed failed and held its
dependents.

## Decision

1. **A frozen red test can be released for a rewrite.** `RedTests` records
   the released paths. While a path is released, the frozen gate, the
   rescue's put-back and the judge's "frozen tests" note leave it alone, so
   the story's next tasks may rewrite it. Every other frozen test of the
   story stays frozen.
2. **A release is not a waiver.** When a test is released, the criterion
   tags it carries (`[story#n]`, ADR 0042) are recorded. When the story's
   tasks finish, each released file must still name every tag it named: a
   rewrite may change how an outcome is checked, never stop checking it.
   A file that dropped one fails the story (`red-phase`).
3. **It is frozen again.** Once those tasks are done and the tags hold, the
   released tests are frozen at the new commit and nothing is left
   released. Later fix turns and the rescue are held to them as before.
4. **The supervisor may release one.** `SupervisorPlan` gains `unfreeze`,
   a list of paths. The supervisor is shown the story's frozen tests and
   told it may release one only when the test itself is what is wrong: it
   reaches its subject by reflection, stubs what it never uses, tests the
   test framework, or forced a hack into production code. It must then
   give a task that rewrites the test to check the same outcomes directly
   and a task that removes what production code did to satisfy the old
   one, and it is told never to release a test because the implementation
   fails it. A path that is not a frozen test of that story is ignored.
   The release is said on the story's lane and written to its findings
   log. `LLM4TS_SUPERVISOR_UNFREEZE=off` takes the power away: the
   supervisor then declines and says what a person must decide, as before.
5. **A person may release them too.** `--unfreeze <story>` releases all of
   that story's frozen tests, adds a task to its plan to rewrite them, and
   drops what its review and judge remembered, so the run that follows
   takes the story up again. It is the answer to a supervisor's
   "needs you" on a frozen test, and the way to act when the power above
   is off.
6. **A bad test is harder to freeze in the first place.** The red-tests
   reviewer is told what a frozen test must never be: one that reaches its
   subject by reflection where an import would do, stubs what it never
   uses or needs lenient mocking, checks the test framework, the file
   system or the source text and not the behaviour, or can only pass if
   production code detects that it is under test. And the tests are read
   twice: when the first reading finds gaps and the coder fixes them, the
   reviewer reads again, and gaps still there get one more fix turn before
   the freeze.

## Consequences

- The supervisor is no longer "tasks and advice only" (ADR 0063, decision
  5). It still cannot change the story plan, split a story, touch another
  story's files or a review rule.
- A model now decides, in a narrow case, that a test may be rewritten.
  What bounds it: only that story's frozen tests, only for the retry it
  already had, the criterion tags must survive, the tests are frozen again,
  and the rewritten story still has to pass its gates, its review and its
  judge. What it cannot bound is a rewrite that keeps the tag and weakens
  the assertion; the review's test lens and the judge are the check on
  that, as they are on any test.
- The red phase costs one more reviewer call, and sometimes one more coder
  turn, on stories whose first tests had gaps.
- A story that was failing on a frozen test and held its dependents can
  now finish in the same run.

## Considered and left out

- **Demoting review findings that point at a frozen test.** It would have
  ended the loop in the case above by hiding a finding that was right.
- **Releasing every frozen test of a story at once from the supervisor.**
  It names paths; a person's `--unfreeze` is the blunt form.
- **Re-running the red phase.** It would throw away tests that are fine
  and write new ones with the same reviewer, when the supervisor has
  already said which file is wrong and why.
