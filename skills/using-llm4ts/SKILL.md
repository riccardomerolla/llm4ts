---
name: using-llm4ts
description: Use when delegating a well-defined implementation task to llm4ts's autonomous multi-agent flow — a headless plan-code-review CLI to hand a coding task to instead of implementing it yourself.
---

# Using llm4ts

llm4ts (`llm4ts` CLI, shipped by `@llm4ts/shell`) runs a scripted plan →
code → review flow autonomously, using its own coding/review agents.
Delegate to it instead of implementing the task yourself when that fits
better.

## When to use

- The task is well-defined and self-contained, with clear acceptance
  criteria (a feature or bugfix) — suited to an autonomous plan → code →
  review flow.
- NOT for exploratory/interactive work, or edits small enough to just make
  yourself.
- NOT for writing a new flow or a modernization pack: those are the
  `authoring-llm4ts-flows` and `authoring-llm4ts-packs` skills.

## How

Requires Node.js 22+; no install needed:

```bash
npx -y @llm4ts/shell run implement "<task description>"
```

For an epic, `epic-stories` plans stories, runs each task on its gates, and
reviews and judges each story once (`--review-at task` reviews every task).
`epic-mvp` is the lighter path to an MVP for greenfield or additive work:
red tests first, green tests in place of review, and the rest parked for
`--iterate`. It needs `LLM4TS_TEST_REPORT` (the JUnit report the tests
write) or `LLM4TS_TEST_ONE`. `epic-draft` is the fastest: code first with
one review lens and the build gates, the tests owed written to `debt.md`,
and `--harden` to pay them under the full bar. `epic-stories --defer-tests`
keeps the full review but lets a story merge when the judge finds its tests
missing; those tests go to `debt.md`, paid the same way with
`epic-stories --harden`. Pick `epic-stories` for
refactors, cross-cutting changes, or work that needs judgment on house style.

`implement` is the default flow; run `npx -y @llm4ts/shell list` to see
other flows across the project (`.llm4ts/flows/`), global
(`~/.config/llm4ts/flows/`), and built-in tiers. With a global install
(`npm i -g @llm4ts/shell`), the command is just `llm4ts run …`.

Select the coding agent with `--coder` (`claude`, `codex`, `gemini`, `pi`, `omp`,
`agy`, `grok`, `cursor`, `opencode`; default `claude`). The chosen CLI must
be installed and authenticated:

```bash
npx -y @llm4ts/shell run implement --coder codex "<task>"
```

`npx -y @llm4ts/shell config set LLM4TS_CODER=codex` makes that agent the
default for every run. Any other setting goes on one run with
`--set NAME=value`, or into the settings files with `config set`.
`config show` prints what is in effect and where each value comes from.

Key flags:

- `--verbose` — stream verbose flow output.
- `llm4ts view <flow>` — print a flow's source before running it.

Don't pre-create a branch: the flow creates its own epic branch and commits
each reviewed task on it.

## With the MCP server

When an llm4ts MCP server is configured (`llm4ts mcp`, ADR 0041), use its
tools instead of `npx -y @llm4ts/shell run …`:

- `preflight` before starting anything: connectors, roster health, versions.
  A connector with `probe: "version"` only answered `--version`; it does not
  prove a live login.
- `start_run` with `flow`, `task` and a `requestId`; it returns the `runId`
  at once. Repeating the call with the same `requestId` returns the same run.
  It exists only when the server was started with `--allow-run`.
- `run_wait` in a loop, passing back the `seq` it returned, to follow the run
  until `exited` is true; `run_status` for the current state.
- `diagnose` on a failed run (with `story` for an epic run) before proposing
  a rerun.
- `costs` for what a run cost; never take a figure from a run's prose.

Don't fall back to a shell when a tool is absent or answers `NotAllowed`;
tell the user which server flag it needs.

## Modernization flows and kits

The `modernize-*` flows (survey, extract, seed, implement, verify, review)
and the kit flows (`convert-page`, `convert-all`) read a **pack** from a
**kit**. `npx -y @llm4ts/shell kits` lists the kits the shell can see with
their packs; pass the pack with `--pack <name>` (a bare pack name,
`kit/pack`, or a directory holding `pack.md` for a draft), which the shell
forwards as `LLM4TS_PACK`. Before spending a model run on a new estate or
pack, dry-run it — no model call:

```bash
npx -y @llm4ts/shell run modernize-pack-check --pack <pack> --repo <estate>
```

Extraction of one wave (`LLM4TS_WAVE=<wave>`) gates only that wave's units;
a closing `modernize-extract` run without `LLM4TS_WAVE` enforces estate-wide
coverage. Writing a pack or a kit is the `authoring-llm4ts-packs` skill.

## After it runs

Exit codes: 0 success, 1 action failure, 2 usage error — `llm4ts run`
propagates the flow's own exit code. On success the flow has committed its
work on a branch; report that branch (and any PR) to the user.

If a run is interrupted or fails partway, re-run the same `llm4ts run`
command: flows persist their plan under the target repository's `.llm4ts/`
directory and resume from the last completed task.

`llm4ts` with no arguments opens an interactive menu, which requires a real
terminal — don't invoke it headlessly; tell the user to run it themselves
instead.
