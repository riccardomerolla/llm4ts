# ADR 0066: Units, Small Verified Runs an Outer Harness Launches

Status: Proposed · Date: 2026-12-11 · Extends ADR 0017, ADR 0041, ADR 0053, ADR 0058

## Context

Coding harnesses (agy, Claude Code, pi, opencode, codex) now plan work and
launch their own sub-agents. A person who works in one of them has two ways
to use llm4ts today. `implement` plans its own tasks, and the epic flows plan
stories, so both bring a second plan beside the harness's own. The operator
server (ADR 0041) starts and reads runs, but a run is a whole flow, and its
outcome is a trace to interpret.

What a harness's own sub-agent cannot give is what llm4ts already has: a
result that passed gates and a judge, an agent from another vendor, a run
that outlives the harness's turn, and a pack's standards applied without
being prompted for. The harness needs these in a piece small enough to
launch many of, with a typed answer.

Two shapes for that piece were prototyped on 2026-12-11, each driven end to
end on the built CLI with a stub coding agent
(branches `prototype/unit-a-one-story` and `proto/unit-b`, both throwaway):

- A brief turned into a one-story plan on the stories spine ran green with
  a three-line change. It also switched the caller's branch, created a
  second worktree that nothing removes, two branches and a merge commit,
  and left an epic folder with a plan, a board and a report. A second brief
  with the same goal text resumed the first.
- A standalone flow over `implementPlanFlow`, `reviewAndFixLoop`,
  `redPhaseOf` and `judgeStory` ran green with no change under `packages/`.
  It left two commits and one folder. `redPhaseOf` reads only `id`, `title`
  and `acceptance` of its story, and `files`, `testGate`, `appDir` and
  `processes` of its context, so a brief reaches it through a small adapter.

## Decision

Decisions the owner made:

- **The harness plans.** It splits the work, writes each brief, decides
  what runs next and bounds how many units run at once. llm4ts keeps no
  plan and no queue for units.
- **The harness brings the checkout.** A unit runs in the directory it is
  given and creates no worktree and no branch.
- **A unit that needs a decision exits and is resumed.** It does not stay
  alive waiting.
- **A unit cannot launch units.**
- **The name is `unit`.** `EpicUnitContext` in the runner is renamed.

The design:

1. **A unit is one run of one flow, `unit`, on a typed brief.** `UnitBrief`
   is a tagged union with four kinds:
   - `code`: goal, acceptance criteria, owned paths, files to read first.
     The unit writes red tests and freezes them (ADR 0053), codes, runs the
     gates, runs the review lenses and the judge, and fixes within its
     rounds.
   - `fix`: a failing gate or a list of findings, and owned paths. As
     `code` without the red tests.
   - `review`: a diff or a branch. The lenses and the judge read it. The
     unit writes nothing.
   - `explore`: a question. The answer names files and lines. The unit
     writes nothing.

   Every brief also carries an id, the coder, an optional pack, optional
   gate commands and a test command, optional limits (fix rounds, wall
   clock), `handBack` (`commit`, the default, or `dirty`) and an optional
   `swarm` label. A brief that does not decode is refused before any agent
   is called.

2. **Every unit ends with a `UnitResult`**, written to
   `.llm4ts/units/<id>/result.json` and printed with `--json`: the kind,
   the run id, a verdict (`accepted`, `rejected`, `failed`, `question`), the
   findings, each gate with whether it passed and the tail of its output,
   the judge's dimensions, the commit when there is one, the frozen test
   files, the rounds used and the cost. The process exits 0 on `accepted`
   and non-zero otherwise.
3. **A question is a result.** When the gates or the judge stay red after
   the unit's rounds, the verdict is `question` and the result carries a
   `UnitQuestion` (what is undecided, the options the unit sees, the
   evidence). The harness runs the same brief again with an `answer`. The
   unit resumes from `UnitState` (`.llm4ts/units/<id>/state.json`: base
   commit, red commit, frozen files, phase, rounds used, answers received),
   so the red tests are not written again. A brief with an id that already
   has an `accepted` result returns that result.
4. **The flow composes what the epic already uses.** The red phase,
   the perimeter gate and the gate composition are narrowed to types that
   name neither a story nor an epic, and both the epic and the unit call
   them. The unit does not go through `implementStoriesFlow`. The first
   release has no rescue turn (ADR 0054), no supervisor and no judge
   re-check memory.
5. **Gates come from the pack or the brief.** With neither a pack nor gate
   commands in the brief, a `code` or `fix` unit is refused with a typed
   error that says what to add. The judge's dimensions come from the pack,
   or are a generic set; the kit rubric in `storyDimensions` is not used.
6. **Hand-back.** With `handBack: commit` a green `code` or `fix` unit
   leaves its work committed on the branch the checkout already had, and
   the result names the commit. With `dirty` it leaves the changes
   uncommitted and lists the files. A unit that is not `accepted` commits
   nothing beyond its frozen red tests.
7. **One writing unit per checkout** follows from ADR 0058 unchanged: the
   flow process holds the lock. `review` and `explore` do not take it.
8. **Executors are the harness's to spread.** The roster (ADR 0019) is a
   service inside one process, so separate units do not see each other's
   leases. Each brief names its coder, and the skill tells the harness to
   spread units across executors and to cap a wave.
9. **No units inside a unit.** The flow sets `LLM4TS_UNIT` in the
   environment of every agent it starts. `llm4ts unit` and `start_unit`
   refuse with the typed `UnitNested` when it is set.
10. **CLI.** `llm4ts unit --brief <file> [--answer <file>] [--json]` runs
    one unit in the current directory, or in `--repo <path>`.
11. **MCP, on the operator server:**
    - `start_unit`: a brief, a repository id and an optional `path`. The
      server accepts the path only when `git worktree list` for the
      registered repository names it. ADR 0041's rule stands otherwise: no
      other path comes from a client.
    - `units_wait`: several run ids, returns the first `UnitResult` to
      exist or times out as `run_wait` does.
    - `unit_result`: one run id.
    - `start_units`: a list of `start_unit` inputs, started one by one. It
      adds no scheduling.
    - `list_runs` and `costs` accept `swarm` as a filter.
12. **Getting it into a harness.** `llm4ts setup <harness>` writes the MCP
    server entry and copies the `swarming-with-llm4ts` skill to where that
    harness reads skills. The layouts are one table with a row per harness.
    The skill teaches the loop: split, brief, one checkout per writing unit,
    start, wait, read verdicts, answer questions, next wave. A harness with
    only a shell follows the same skill over `llm4ts unit`.

## Consequences

- The unit is a second, thinner per-story loop. A fix to story behaviour in
  `StoryReview.ts` or `StoryGates.ts` does not reach it. The intended end is
  that the epic's story executor calls the unit loop; until then each
  difference is a choice to record.
- A harness that ignores the advice in decision 8 starts five units on one
  executor and gets slow or rate-limited units. llm4ts does not prevent it.
- Cost in the result needs the seats metered as the epic's are. In the
  prototype the judge and the typed judgments were missing from the count.
- Units appear in `list_runs` and `watch` as runs. `.llm4ts/units/` grows by
  one small folder per unit and is never pruned by llm4ts.
- A wall-clock limit ends a unit as `failed` with the reason. Its state
  stays, so the same brief continues it.

## Delivery

1. `code` and `fix`, `UnitState`, the CLI verb, the narrowed shared steps
   and the rename of `EpicUnitContext`.
2. `review` and `explore`, the MCP tools, `llm4ts setup` and the skill.
3. Plugins for the harnesses that have a marketplace.

## Considered and left out

- **A brief as a one-story epic.** Prototyped; see Context. It takes the
  checkout from the harness and leaves an epic to clean up per unit.
- **A swarm daemon with a queue.** llm4ts would schedule units and create
  worktrees. That is a second plan beside the harness's.
- **A unit that pauses for its answer.** It would hold the checkout lock
  and an executor while the harness thinks, and be lost with the server.
- **Executor slots in a shared file.** Correct across processes, and more
  machinery than a first release needs. It is the next step if decision 8
  proves too weak.
- **The server creates the worktree.** It removes the path from
  `start_unit` and gives isolation back to llm4ts.
- **A cost ceiling per unit or swarm.** Left until a real session asks for
  it; the limits are rounds and wall clock.
