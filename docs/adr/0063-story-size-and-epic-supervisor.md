# ADR 0063: A Story Size for Weaker Coders, and a Supervisor Over the Epic

Status: Accepted · Date: 2026-12-03 · Extends ADR 0013, ADR 0023, ADR 0054, ADR 0057

Decision 5 is amended by ADR 0064: the supervisor may also release a frozen
red test for a rewrite. ADR 0065 adds a third moment it acts: a coder turn
that runs long.

## Context

Two things came back from real runs with a weaker coder (Gemini Flash
through pi or the Gemini CLI) on an eleven-story epic.

**Stories were too big.** The planner had one rule about size, "a story
fits one agent session: one screen, one contract, or one component", and
asked for two to six acceptance criteria. Nothing tied a story's size to
the coder that would implement it. In that run each story took about an
hour and around two million tokens, and the judge, which clears a story
only on a full score in every dimension, sent story after story back.

**Nobody watched the run.** A story's coder, reviewers and judge see one
story. The rescue (ADR 0054) is one turn by the judge's agent, still inside
that story. `epic-retro` (ADR 0023) reads a failed story against the whole
run and proposes tasks, but only afterwards, by hand, behind an approval.
The control inbox (ADR 0057) can retry a story in a live run, but only a
person sends the command. So a story that failed stayed failed, and its
dependents waited, until someone ran the retro and the epic again.

The same run showed a third, smaller thing. The story that failed did so
because the rescue turn rewrote a test the red phase had frozen (ADR 0053):
the gates then failed on "frozen red test changed", and the story was lost
to a change it was never allowed to make.

## Decision

1. **A story size, small by default.** The planner is told that a coder
   handles one small change well and a large one badly: every story has
   one or two acceptance criteria and changes one file and its test, or one
   behaviour, and anything larger is split into stories that depend on each
   other, even when that makes many. `--story-size normal` (or
   `LLM4TS_STORY_SIZE=normal`) is what the planner did before, up to six
   criteria per story, for a coder strong enough to carry it. The size
   takes effect when the plan is written; an existing `plan.md` is not
   re-planned.
2. **The plan is held to its size.** A story with more acceptance criteria
   than its size allows (two for `small`, six for `normal`) is named back to
   the planner, which is asked once more, together with the test-only
   stories ADR 0053 already sends back. A plan that still has one is the
   operator's to edit, and the run says which stories.
3. **A supervisor seat, inside the run.** `StorySupervisor` is a service
   the executor reads when the flow provides it. epic-stories provides one
   by default (`--no-supervisor`, `LLM4TS_SUPERVISOR=off`), asked through
   the judge's read-only seat. It is shown what no story's agent sees: the
   failed story, why it failed and of which kind, the tail of its findings
   log, what the stories it depends on provide, and where every story of
   the epic stands.
4. **A failed story gets one supervised retry.** Before a failure is
   recorded, the supervisor may answer with tasks and advice. The tasks go
   on the story's own plan as `Supervisor n: …`, each carrying the advice;
   what the story review remembered and the judge's cached verdict are
   dropped; the story is ready again and relaunches in its worktree, and
   its dependents are not put on hold. The supervisor's diagnosis is
   written to the story's findings log.
5. **Tasks and advice only.** The supervisor cannot change the story plan,
   split a story, edit another story's files, change a frozen test or a
   review rule. When a story can only succeed by one of those, it gives no
   tasks and says what a person has to decide; that sentence is appended to
   the story's failure reason, so it is on the board and in the report.
6. **It cannot loop.** One supervised retry per story, and at most
   `max(2, stories / 3)` in a run. No tasks means no retry. A supervisor
   that fails to answer leaves the story as it failed. It is not asked
   about an outage, a halt, or under `--fail-fast`.
7. **One note for a review that is not converging.** When a story review
   round leaves as many findings as the round before, the supervisor is
   asked once for that story and its note opens the next fix turn: which
   finding to settle first, what the findings have in common, what another
   story already provides.
8. **The rescue cannot lose a story to a frozen test.** The rescue prompt
   names the frozen red tests. After the rescue turn, any of them it
   changed is restored from the commit the red phase froze, and the run
   says so, before the gates and the judge decide.

## Consequences

- Every new plan gets more, smaller stories unless it asks for `normal`.
  More stories means more merges and more judge verdicts; the bet is that
  each one passes. A first live run with a weak coder bore it out: three
  stories of one or two criteria finished in half the time a two-story
  epic had taken, two of them clean in their first review round.
- A failed story costs one supervisor call, and when it answers with tasks,
  one more pass of that story's tasks, review and judge. A run that would
  have ended with a failed story and its dependents waiting can end done.
- The supervisor is a model reading a log. Its tasks are run and gated like
  any other, so a wrong diagnosis costs a retry, not a wrong merge.
- A frozen test that is itself wrong still fails its story: the supervisor
  can only say so. Deciding that a red test may change stays with a person.
- `epic-mvp` and `epic-draft` do not turn the supervisor on; a flow sets
  `supervisor: true` in its `EpicStoriesOptions`.

## Considered and left out

- **Splitting a failing story mid-run.** It helps most with weak coders,
  and it changes the approved plan without the operator seeing it, with
  owned paths and dependencies to re-validate while other stories run.
  Tasks and advice first; splitting if retries with advice prove too weak.
- **Choosing the size from the coder's model name.** A guess. The flag is
  honest about who decides.
- **Letting the supervisor amend review rules.** Rules it would change go
  through `epic-retro`, behind its approval.
