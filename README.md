# llm4ts

Effect-native, agent-agnostic engineering workflows with explicit review and modernization artifacts. Effect-TS: typed connectors for API
providers and CLI coding agents, streaming, structured output, plans
and review loops, repository automation, trace replay, and a Node runner.
`llm4ts` began as the TypeScript implementation of
[`llm4zio`](https://github.com/riccardomerolla/llm4zio) and has since gone
its own way.

The whole library climbs one ladder, and so does this README: each step
below is the first screen of a chapter in the
[getting started guide](docs/guide/README.md).

```mermaid
flowchart LR
  A["1. try it<br/>mock provider"] --> B["2. do real work<br/>your coding agent"]
  B --> C["3. write a flow<br/>.llm4ts/flows/"]
  C --> D["4. fork a built-in<br/>plan, code, review, commit"]
  D --> E["5. kits<br/>packs, scaffolds, patterns"]
  A -.-> F["6. embed it<br/>@llm4ts/js"]
```

## Try it in one minute

Node 22.6 or newer on macOS or Linux, nothing to install, no credentials: the
built-in `hello` flow talks to the mock provider. Windows is not supported.

```bash
npx -y @llm4ts/shell run hello "What is llm4ts?"
```

`npx -y @llm4ts/shell doctor` shows which coding agents and providers your
machine has; `npm i -g @llm4ts/shell` makes the command `llm4ts`. More:
[chapter 1](docs/guide/01-install.md).

## Do real work

The `implement` flow plans a task, then implements, reviews, and commits it
one task at a time, and resumes where it stopped. Point it at a throwaway
repository and the coding agent you have installed:

```bash
llm4ts run implement --coder codex "Add a multiply function next to add, with tests"
```

`--coder` is `claude` (default), `codex`, `gemini`, `pi`, `omp`, `agy`, `grok`,
`cursor`, or `opencode`; the CLI must be installed and logged in.
`llm4ts config set LLM4TS_CODER=codex` makes it the default for every run.
Every task is a commit on the flow's branch, the plan lives under
`.llm4ts/` in that repository, and re-running the same command resumes it.
`llm4ts list` shows the other built-ins: `sdd`, `issue-pr`, `epic-stories`,
the `modernize-*` phases. More: [chapter 2](docs/guide/02-run-a-flow.md).

## Watch a run

Every run writes a trace, and `llm4ts watch` draws any trace, live or
finished, as the **agent tree**: the agents in flight, the judge's
verdicts, the session log, and the epic and story boards. `--replay` plays
a finished one back; `--web` draws it in your browser:

```bash
llm4ts watch --web --repo ~/work/portal            # the newest trace, live
llm4ts watch --web --replay .llm4ts/trace-….jsonl  # a finished run, with step and scrub
```

![llm4ts watch --web: the flow graph of an epic with one story running on a pi executor, the judge seat, the roster, the selected story's detail and the event log](docs/images/watch-web-graph.png)

![llm4ts watch --web, boards view: the epic's stories in planned, running, waiting, done and failed columns, and the running story's task board](docs/images/watch-web-boards.png)

More: [chapter 2](docs/guide/02-run-a-flow.md#watching-a-run-the-agent-tree)
and [ADR 0051](docs/adr/0051-web-watch.md).

## Measure and operate

- `llm4ts costs`: tokens and cost per day, run and model, from every past
  trace.
- `llm4ts profile --epic <id>`: where a run's time went, biggest sinks
  first, with no code or prompts in it. `--otel` sends the run to Phoenix
  or any OpenTelemetry backend: [observability](docs/observability.md).
- `llm4ts tool`: checks a coder runs inside a task instead of improvising
  a script (`json-validate`, `diff`, `http-call`; the soap-ace kit adds
  `xml-validate` and `soap-call`): [ADR 0048](docs/adr/0048-tool-catalog.md).
- `llm4ts mcp`: the same runs for an MCP client such as Claude Code or
  Grok Bot, over stdio or `--http`: [ADR 0041](docs/adr/0041-mcp-operator-server.md).
- `llm4ts inbox`: steer a live epic without stopping it. `inbox retry
<story>` runs a failed story again, `inbox skip <story> --reason …`
  leaves one out; an MCP client does the same with `story_retry` and
  `story_skip`: [ADR 0057](docs/adr/0057-control-inbox.md).
- `llm4ts unit --brief brief.json`: one small verified run for a coding
  harness that plans its own work (Claude Code, agy, pi). A `code` or `fix`
  unit gets red tests, code, gates, review and judge in the checkout it is
  given, then one commit or none; a unit that needs a decision exits 2 with
  its question and resumes from `--answer`. A `review` unit reads commits
  and exits 0 on pass, 1 on fail; an `explore` unit answers with file and
  line anchors. Over `llm4ts mcp --allow-run` the same runs start with
  `start_unit`/`start_units`, one per git worktree, and `units_wait` returns
  each result: [ADR 0066](docs/adr/0066-units-for-an-outer-harness.md).
- `llm4ts setup <harness>` (claude, codex, agy, pi, opencode, gemini): adds
  the llm4ts MCP server to the harness and copies the
  [swarming-with-llm4ts](skills/swarming-with-llm4ts/SKILL.md) skill, which
  teaches it to split work into waves of units. `--print` shows what it
  would write.
- `llm4ts chat --space <space>`: a Chief of Staff in a Google Chat space
  answers `/bot` questions about the repository's runs, starts flows and
  posts their progress, through the `gws` CLI and your own login:
  [Google Chat](docs/google-chat.md), [ADR 0052](docs/adr/0052-google-chat-chief.md).

## Write a flow

A flow is one TypeScript file in `.llm4ts/flows/` of the directory you
launch from. Copy the built-in and it is yours:

```bash
mkdir -p .llm4ts/flows && llm4ts view hello > .llm4ts/flows/hello.ts
```

<!-- prettier-ignore -->
```ts
// Hello: send one prompt to the configured provider and print the answer.
import * as Effect from "effect/Effect"
import {
  apiConnectorFromEnvironment,
  completeAndPublish,
  resolveFlowInput,
  runFlowMain,
  runNode
} from "@llm4ts/runner"

const program = Effect.gen(function* () {
  const input = yield* resolveFlowInput("Say hello and name one thing you can do.")
  const coder = yield* apiConnectorFromEnvironment()
  yield* runNode(
    {
      workDir: input.workDir,
      workspace: input.workspace,
      userPrompt: input.prompt,
      coder,
      environment: process.env
    },
    (context) => completeAndPublish(context.coder, context.events, input.prompt)
  )
})

runFlowMain(program)
```

No `npm install`: the shell resolves `@llm4ts/runner` and `effect` from its
own installation. `runNode` wires HTTP, processes, temp files, persistence,
and connectors, so you never assemble Effect layers; swap
`apiConnectorFromEnvironment()` for `coderFromEnvironment()` and the same
prompt goes to your coding agent. More:
[chapter 3](docs/guide/03-your-first-flow.md).

## Fork a built-in

```bash
llm4ts view implement > .llm4ts/flows/my-implement.ts
```

Change the system prompt, add review lenses, a lint gate, a formatter, or
the number of review rounds: they are fields of one options object passed to
`implementPlanFlow`. The
[flow authoring guide](docs/flow-authoring.md) goes deeper, down to custom
task loops. More: [chapter 4](docs/guide/04-fork-a-built-in.md).

## Kits

The `modernize-*` flows rewrite a legacy code base in six phases and know
nothing about any technology. Everything stack-specific comes from a
**kit**: pack manifests with prompts and review lenses, the scaffolds they
seed a target from, translation pattern cards, and stack-only flows. Two
ship built in, `mainframe-java` (COBOL/JCL and ACE to Spring Boot and Kafka
Streams) and `j2ee-nextjs` (JSP to Next.js); yours go under `.llm4ts/kits/`.

```bash
llm4ts kits
llm4ts run modernize-pack-check --pack cobol-springboot --repo /path/to/legacy-estate
```

The check loads a pack and matches its rules against the estate without a
model call. More: [chapter 5](docs/guide/05-your-first-pack.md) and
[kits/](kits/README.md).

## Embed it

To call an LLM from your own program, `@llm4ts/js` is a Promise client
over the same connectors:

```js
import { createClient } from "@llm4ts/js"

const client = createClient({ provider: "mock", model: "mock" })
const response = await client.complete("Hello")
console.log(response.content)
```

Swap `provider` for `openai`, `anthropic`, `gemini`, `lm-studio`, or
`ollama`; API keys are read from the standard environment variables and
never appear in argv, logs, traces, or error messages. Effect programs use
`runNode` directly; the [examples](examples/README.md) show both.

## Your coding agent can use llm4ts too

Five skills teach Claude Code, Pi, OpenCode, and Codex to work with
llm4ts: [using-llm4ts](skills/using-llm4ts/README.md) hands a task to
`llm4ts run`, [swarming-with-llm4ts](skills/swarming-with-llm4ts/README.md)
splits work into waves of units (a plugin for each harness, or
`llm4ts setup <harness>`, installs it with the MCP server),
[authoring-llm4ts-flows](skills/authoring-llm4ts-flows/README.md) writes
and forks flows,
[authoring-llm4ts-packs](skills/authoring-llm4ts-packs/README.md) writes
packs and checks them, and
[configuring-soap-flows](skills/configuring-soap-flows/README.md) gets the
soap-ace flows through a bank's proxies, private CAs and STS tokens. Install from this repository's plugin marketplace or
by copying a skill directory.

## Packages

| Package            | Purpose                                                                          |
| ------------------ | -------------------------------------------------------------------------------- |
| `@llm4ts/shell`    | The `llm4ts` command: run, watch, costs, profile, mcp, chat, config, unit, setup |
| `@llm4ts/runner`   | Node runner; its root export is the flow author's barrel                         |
| `@llm4ts/flow`     | Plans, events, persistence, repositories, review, packs                          |
| `@llm4ts/core`     | Models, connectors, providers, eval, judgments, redaction                        |
| `@llm4ts/js`       | Promise-based client for calling an LLM from any JS program                      |
| `@llm4ts/temporal` | Runs flows as Temporal activities (ADR 0060); not on npm yet                     |

## Configuration

Every setting is an `LLM4TS_*` name; nothing is required for the mock
provider. A setting comes from, highest first: a `run` flag or
`--set NAME=value`, the environment, `<repo>/.llm4ts/config.env`, then
`~/.config/llm4ts/config.env`.

```bash
llm4ts config set LLM4TS_CODER=pi   # each name goes to the file it belongs in
llm4ts config show                  # effective values and where each comes from
llm4ts config edit                  # guided on a terminal
```

| Setting                            | Effect                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| `LLM4TS_CODER`                     | Coding agent, also `llm4ts run --coder`: `claude` (default), `codex`, `gemini`, `pi`, … |
| `LLM4TS_CODER_MODEL`               | The coder's model on every flow; read-only seats on the same agent follow it            |
| `LLM4TS_PROVIDER` / `LLM4TS_MODEL` | API provider and model for provider-driven flows such as `hello`                        |
| `LLM4TS_PACK`                      | Pack for the modernization flows, also `llm4ts run --pack`                              |

Provider credentials stay in the environment and never go in a file. The
[configuration guide](docs/configuration.md) covers project-file trust and
every setting.

## Working on this repository

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm format:check && pnpm unused && pnpm test
pnpm build
node scripts/pack-smoke.mjs   # verifies the published artifacts
```

`pnpm llm4ts <args>` runs the checked-out CLI rather than whatever version is
installed globally — the way to exercise a change before it ships:

```sh
pnpm build && pnpm llm4ts doctor
```

It runs the build output, so a stale `dist/` serves stale code; build first
whenever you have edited a package.

Layout: `packages/` (the library), `flows/` (the engine flows the shell
ships), `kits/` (the built-in kits), `examples/` (embedding scripts and
starters), `docs/`, `skills/`, `specs/` (the work queue), `tools/` (the
autonomous loop). Releases are tag-driven: bump every package to `X.Y.Z`,
tag `vX.Y.Z`, push, and the release workflow verifies, builds, smoke-tests
the packed tarballs, and publishes with provenance.

## Documentation

- [Agentic Flows in Motion](https://riccardomerolla.github.io/llm4ts/) — the presentation, published from [docs/presentation/agentic-flows-in-motion.html](docs/presentation/agentic-flows-in-motion.html)
- [Getting started guide](docs/guide/README.md)
- [Flow authoring guide](docs/flow-authoring.md)
- [API guide](docs/api.md)
- [Architecture](docs/architecture.md)
- [Configuration](docs/configuration.md)
- [Provider capability matrix](docs/provider-capabilities.md)
- [Migration from llm4zio](docs/migration-from-llm4zio.md)
- [Kits](kits/README.md), [flows](flows/README.md), [examples](examples/README.md)

Internal engineering reference:
[architecture decision records](docs/adr/). Historical, frozen at 2.54.1:
[source parity ledger](docs/parity.md),
[Clean Specification Pack](docs/csp/00-overview.md), [plan](plan.md).

## Status

4.x since 2026-11-13. [CHANGELOG.md](CHANGELOG.md) lists every removal
with what replaces it; a module marked `// @internal` has no subpath
(ADR 0050), and importing package-private files is unsupported. Effect 4
(4.2.1, pinned exactly).

Licensed under MIT.
