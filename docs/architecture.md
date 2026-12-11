# Architecture

The workspace follows one dependency direction:

```text
core → flow → runner → js
                 └────→ shell → temporal
```

No package imports another package's `src` directory. `@llm4ts/runner`'s
root export is the flow author's barrel: re-exports of the runner and flow
verbs a flow script uses, with the subpath exports staying the contract for
everything else. `pnpm unused` fails when a package's source or tests import
a package above it in this order; `js` and `shell` share a layer, so the
runner knows nothing of the shell. `temporal` sits above the shell and
reaches it through its bin only.

The public surface is decided in the sources (ADR 0050). A module whose
first line is `// @internal: <reason>` has no subpath; every other module
under `packages/<pkg>/src` has one. `pnpm unused` derives each `exports` map
from that and fails on drift, on an import of an internal module from outside
its package, and on `export *`; `pnpm exports:write` rewrites the maps.

## Core

`@llm4ts/core` owns backend-neutral contracts. Runtime values and expected
errors are Schema-backed. Provider implementations depend on injected HTTP,
process, and temporary-file interfaces, so normal tests never require a network
or installed provider CLI.

## Flow

`@llm4ts/flow` adds workflow vocabulary without selecting a runtime: flow
context, events, plans, persistence, capabilities, Git/forge tools, review
packs, replay, costs, benchmarking, and behavioral equivalence. Filesystem and
process effects remain injected.

## Runner

`@llm4ts/runner` is the Node composition edge. It provides live Node
implementations, connector registration, scoped terminal/trace/cost consumers,
and CLI parsing. Protocol stdout is isolated from terminal output.

## Units

A unit (ADR 0066) is one run of the `unit` flow on a typed brief, in the
checkout an outer harness gives it, with no worktree and no branch. The
harness plans; llm4ts keeps no queue of units. The values and the state
machine are in `@llm4ts/flow/Unit`, the loop of a writing unit in
`@llm4ts/flow/UnitRun`, and the runner's part, `@llm4ts/runner/Unit`, is
wiring: flags, refusals, pack, seats, cost.

```text
Red → Code(entry) → Judge → Commit → Accepted
          ↑           │
          └─ revise ──┘   gates or judge still red, or out of time → Asked
Asked ── answer ──→ Code(entry + 1)        too many questions → Failed

Review  → Reviewed (pass | fail)     commits unreadable, out of time → Failed
Explore → Explored (answered)        no anchored answer, out of time → Failed
```

The state is saved after every phase, so a process that stops anywhere,
asks, or runs out of time resumes from `.llm4ts/units/<id>/state.json`.
The red tests are frozen by a hash per file, not a commit; a unit commits
once after its judge passes, or never with `handBack: dirty`. Every agent a
unit starts carries `LLM4TS_UNIT`, and `llm4ts unit` refuses under it.
`review` and `explore` units share that lifecycle (one function in
`UnitRun.ts`) and write nothing: they take no writer lock, run with no
roster and on read-only seats, so they run beside a writing unit.

The operator server (ADR 0041) starts units too. `start_unit` runs the
`unit` flow in the registered repository's checkout or in a worktree that
`git worktree list` names for it, with the brief and answer written to the
run's log folder. Its supervisor counts writers per checkout, so writing
units in separate worktrees of one repository run at once; `units_wait`
reads each run's `result.json` until the first settles. `llm4ts setup
<harness>` installs the server and the `swarming-with-llm4ts` skill in a
harness from one table of harness layouts (`Harnesses.ts`). The skill's
folder is also a plugin for each harness's own install, its manifests
written from the same table (`HarnessPlugin.ts`).

## Modernization phases and kits

The six modernization phases are the `modernize-*` flow scripts shipped in
the shell's built-in tier, each resumable on its own artifacts:

```text
pack-check → survey → extract → seed → implement → verify → review
```

Existing program specifications and verification vectors are artifact-level
checkpoints (`@llm4ts/flow/Artifacts`), implementation reuses the task-level
plan persistence, and the human gates are markdown approval markers
(`@llm4ts/flow/Approval`): extraction requires an approved wave plan, seeding
an approved specification pack. Everything stack-specific — pack manifests,
scaffolds, pattern cards, and stack-only flows — comes from a kit (ADR 0014),
discovered in the project, global, and built-in tiers and shipped beside the
engine flows.

## Shell

`@llm4ts/shell` is the `llm4ts` CLI and interactive menu (ADR 0006). Its
package is the bin only: it exports no module (ADR 0050). It
discovers flows and kits across the three tiers and launches a flow as a
child `node` process with type stripping, resolving `@llm4ts/*` from its own
installation when the project pins none. It also owns the config files (ADR
0049): `Config.ts` layers `~/.config/llm4ts/config.env` and
`<repo>/.llm4ts/config.env` under the environment and the `run` flags, and
every launcher hands the child the `FlowEnvironment` it returns. The offline
readers of finished and running runs live here too:
`Costs`, `Profile`, `Watch`, `RunReaders` and `StoryReaders` back
`llm4ts costs`, `profile`, `watch` and the operator's run and story views.
They read traces and boards with `@llm4ts/flow` and present events with
`@llm4ts/runner/EventPresentation`. `llm4ts unit` (ADR 0066) launches the
built-in `unit` flow as `llm4ts run` does and exits with the unit's code;
it reads its own arguments so that no usage error exits 2, the code of a
question, and `--drop <id>` removes `.llm4ts/units/<id>/` in process.
`llm4ts setup <harness>` (`Setup.ts`) writes the MCP entry and copies the
skill shipped in `packages/shell/skills/`, recording a hash of what it
wrote so it never overwrites another's entry without `--force`. Where a
harness records the plugin as installed, it writes neither.
`llm4ts chat` (ADR 0052) is a loop in
the shell over the operator's run supervisor (ADR 0041): `ChatLoop` polls a
Google Chat space through `@llm4ts/flow/GoogleChatTool`, hands each request
to the bundled read-only `chief` flow for one typed `ChiefAction`, acts on
it through the supervisor, and keeps its state in `ChatState` under
`<repo>/.llm4ts/chat/`; `ChatNode` wires it to Node. The shell still calls
no model itself: the decision runs as a flow.

## JavaScript facade

`@llm4ts/js` is the only intentional Effect-to-Promise collapse. It validates
plain configuration, delegates to the same connector registry, converts typed
failures to `Llm4tsError`, and supports `AbortSignal`. It contains no provider or
workflow implementation.

## Temporal

`@llm4ts/temporal` runs a flow as a Temporal activity (ADR 0060). The
activity starts the installed `llm4ts` bin in its own process group, so the
run takes the writer lock and ends its own children as from a terminal. A
run's id is derived from the workflow, the activity and the attempt, which
lets a retry find the run an earlier attempt left: it returns a completed
one, waits for a live one, and resumes a cut-off one. `Policy` holds the
activity options, the failure types and their retry rule as pure data;
`Activities` are Effects over a `FlowHost`; `Workflows` is the one file
written against Temporal's promise API, because it runs in Temporal's
sandbox. The package is `private` until its npm entry exists.

## Security and resources

Secrets use Effect `Redacted` values and are only revealed when constructing a
provider header. Capabilities are explicit and audited before process or
repository operations. Scoped consumers and child processes finalize on
success, typed failure, and interruption.

## OCI decision

No OCI image is published. The release contains libraries and a Node CLI, not a
long-running server with an image-level deployment contract. Adding Docker
would increase maintenance without improving npm consumers; it can be revisited
if the MCP HTTP transport becomes a deployable product.
