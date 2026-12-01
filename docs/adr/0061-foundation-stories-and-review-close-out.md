# ADR 0061: Foundation Stories, and a Story Review That Closes Its Findings

Status: Accepted · Date: 2026-12-01 · Extends ADR 0044, ADR 0053

## Context

Three things made the story review of epic-stories cost more than it
returned.

**The first story of most epics is scaffolding.** The planner usually opens
an epic with a story that sets up the project: build and package files,
configuration in YAML, JSON, XML or properties, CI, the folder layout. It
holds no business logic. The flow treated it like any other story:

- test-first (ADR 0053) asked for red tests of its acceptance criteria, and
  failed the story with "no test was written" when there was nothing to
  test;
- the judge held it to all four dimensions, so `tests` at 0 was a Critical
  finding and a build file that did not follow the house rules for source
  code cost `house-style`;
- the adversarial, readability and test lenses read configuration files as
  if they were code, and every non-blocking finding bought another round.

The only way out was `testsDeferred`, which is reserved for code that runs
in a live runtime, or a different flow (`epic-draft`, `epic-mvp`) for the
whole epic.

**The judge judged afresh on every round.** ADR 0044 decision 4 says a
reviewer that reruns gets its own earlier findings and is asked whether
they were fixed. The lenses did. The judge did not: `ExtraReview.review`
handed it its prior findings and the story review ignored them, so each
round was a new verdict over the whole diff. A fix that closed every
finding could still meet a new one, on code the judge had already accepted.

**Findings left open when the rounds ran out were only written down.** With
the judge cleared and lens findings still open, the story merged and the
findings were logged as `carried`. Nothing fixed them unless someone ran
`epic-retro`, which only reads failed stories. A retro turns what it finds
into tasks on the story's plan; the review did not.

## Decision

1. **A story may be `kind: "foundation"`.** The planner sets it only on a
   story that scaffolds the project and holds no business logic, and is
   told never to set it on a story with behaviour of its own. It is an
   optional field of `Story`, absent everywhere else, and enters the story
   hash only when set, so no existing plan restarts. The operator can add or
   remove it in `plan.md` like any other field.
2. **What a foundation story is spared.**
   - No red phase: `needsRedPhase` is false for it.
   - The judge does not hold it to `tests` (the score is still recorded),
     and is told what the story is: `provides` is scored on whether what it
     promised exists and is wired, and configuration and build files are
     held to being correct and consistent, not to the house rules written
     for source code. `testsExcuseOf` is the one place that says a story
     ships no tests of its own, for `testsDeferred` and for this.
   - Of the configured lenses, only correctness reads it
     (`foundationLenses`), beside the repository's own review rules.
   - It settles on `blocking` (ADR 0031): only a Critical finding sends it
     back for another round. What is left is logged as
     `carried: foundation story`, the judge's non-blocking findings
     included.
     The gates are unchanged: a foundation story must still install, compile
     and pass whatever the epic's gates run.
3. **The judge re-checks its own findings.** From its second verdict in a
   story review, the judge's subject opens with its earlier findings and
   the rule that a dimension is marked down only for a finding still
   present or a problem the fix introduced (`judgeRecheckLead`). This is
   ADR 0044 decision 4 applied to the judge. The lead is part of what is
   fingerprinted, so a cached verdict is never reused across it.
4. **Out of rounds, open findings become one last revision.** When the
   story review ends with the judge cleared and Critical or Warning lens
   findings still open, they become a `Revision n: close the review's open
findings` task on the story's plan. The task loop runs it like any
   revision: a coder turn, the story's gates, a commit. The story then
   merges. That revision is not reviewed again; the findings log says so
   (`closed by a last revision, not reviewed again`). Info findings are
   still only logged as `carried`. Under `--defer-findings` nothing changes:
   open findings wait for the refine round as before.

## Consequences

- A foundation story costs one lens call and one judge call when it builds,
  instead of a red phase and up to three rounds of four lenses.
- A story marked `foundation` by mistake gets a light review. The planner
  instruction and the operator's read of `plan.md` are the guard; the gates
  and the judge's `provides` score still apply.
- The last revision changes code after the judge cleared the story, and no
  model reads that change. The story's gates and the epic gates do. This is
  the trade: a finding fixed without a re-check, over a finding never fixed.
- A judge that re-checks can miss a problem it overlooked the first time.
  The lenses had the same limit since ADR 0044.
- Story review with a deferring run, task-level review, the rescue (ADR 0054) and `epic-retro` are unchanged.

## Not decided here

- **Planning a story's tasks before its dependencies merge.** The task
  split reads the dependencies' landed code and, under test-first, follows
  the story's own red tests, which need its worktree. Splitting ahead means
  planning against code a review may still change, so it needs a rule for
  when a plan made early is still good. Left for its own ADR.
- A lighter review of non-source files inside an ordinary story.
- A per-finding account from the fix turn (fixed, or disputed and why)
  shown to the re-check.
