---
name: swarming-with-llm4ts
description: Use when splitting coding work into small tasks to run in parallel through llm4ts units (code, fix, review, explore), one verified run per typed brief, over the llm4ts MCP tools or `llm4ts unit`.
---

# Swarming with llm4ts

A **unit** is one small verified run on a typed **brief**: red tests, code,
gates, review lenses and a judge, ending in a typed result and an exit code.
You plan and split; each unit does one piece; you read verdicts and decide
the next **wave**. A unit cannot launch units: the agents a unit starts are
refused (`UnitNested`), so all planning stays with you.

## The loop

1. **Split** the work into pieces that each fit one brief: one goal, its
   acceptance criteria, the paths it owns. Pieces in one wave own disjoint
   paths. Done when every piece names its owned paths and no two overlap.
2. **Brief** each piece (shapes below). Give every brief of a wave the same
   `swarm` label and an id unique in the repository.
3. **Checkout**: one git worktree per writing unit (`code`, `fix`), since
   one writing unit runs per checkout. `review` and `explore` read without
   writing and run in any checkout, beside a writer.
   `git worktree add ../app-wt-multiply -b unit/multiply`.
4. **Spread and cap**: name a different `coder` per brief where you can
   (claude, codex, pi, gemini, agy, opencode) and cap a wave at about as
   many units as coders you have. llm4ts does not schedule across units.
5. **Start** the wave, then **wait** for results one by one.
6. **Read** each verdict and act on it (table below).
7. **Next wave**: merge accepted branches, re-split what failed, repeat.

## Briefs

Every brief: `kind`, `id`; optional `coder`, `pack`, `gates` (argv lists,
such as `[["pnpm", "test"]]`), `test`, `limits` (`fixRounds`, `minutes`,
`questions`), `handBack` (`commit`, the default, or `dirty`), `swarm`.

```json
{
  "kind": "code",
  "id": "multiply",
  "goal": "Add multiply to calc.mjs",
  "acceptance": ["multiply(3, 4) returns 12"],
  "owned": ["calc.mjs", "calc.test.mjs"],
  "gates": [["node", "--test"]],
  "coder": "codex",
  "swarm": "wave-1"
}
```

- `code`: `goal`, `acceptance`, `owned`, optional `readFirst`. Gates come
  from `gates` or a `pack`; with neither the unit is refused.
- `fix`: `owned` and `findings`, a `failing` gate command, or both.
- `review`: `commits`, one commit (`HEAD`) or `from..to`; optional `focus`.
  It reads commits only: commit work before asking for its review.
- `explore`: `question`, optional `paths`. The answer names files and lines.

## Verdicts

| Exit | Verdict             | What you do                                                            |
| ---- | ------------------- | ---------------------------------------------------------------------- |
| 0    | `accepted`          | One commit on the checkout's branch (`commit` in the result); merge it |
| 0    | `pass` / `answered` | Read `findings` or `answer.anchors` and go on                          |
| 1    | `fail`              | A review found blocking problems: brief a `fix` with its findings      |
| 2    | `question`          | Answer `question.asked`, then start the same brief with the answer     |
| 3    | `failed`            | Read `reason`; re-split or drop the unit                               |
| 4    | none                | Refused or broken off before a verdict; the message says why           |

A unit that asked resumes where it stopped: the same id and the same brief
with an answer. Another brief under that id is refused until you drop the
unit. A unit that is not `accepted` leaves its changes uncommitted in its
checkout; the result's `base` is the commit to reset to.

## Over MCP

With the llm4ts MCP server (`llm4ts setup <harness>` installs it; starting
units needs `--allow-run`):

- `start_units` with a list of `{repo, path, brief}`: `path` is the
  absolute path of a worktree `git worktree list` names for the
  repository. It starts each in turn and names the refusals.
- `units_wait` with the run ids: it returns the first unit to settle and
  the ids still `pending`. Call it again with those.
- `start_unit` with `brief` and `answer` resumes a unit that asked.
- `unit_result` for one run; `list_runs` and `costs` with `swarm` for a wave.

## Over a shell

```bash
llm4ts unit --brief multiply.json --json --repo ../app-wt-multiply
llm4ts unit --brief multiply.json --answer answer.md --repo ../app-wt-multiply
llm4ts unit --drop multiply --repo ../app-wt-multiply
```

Start each writing unit in its own worktree as a background process, and
wait on the exit codes. `--json` prints the result on stdout; it is also in
`.llm4ts/units/<id>/result.json` of the checkout. `--drop` forgets the
unit's state and leaves the working tree alone.
