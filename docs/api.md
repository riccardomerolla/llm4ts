# API Guide

The packages expose explicit subpaths, derived from the sources (ADR 0050).
Every module under `packages/<pkg>/src` is a public subpath unless its first
line is `// @internal: <reason>`; `pnpm unused` fails when a manifest's
`exports` map drifts from that, when anything outside a package imports one
of its internal modules, or when a module uses `export *`;
`pnpm exports:write` rewrites the maps. `@llm4ts/shell` is the `llm4ts` bin and
exports no module. The following modules are the main entry points.

## Core

- `@llm4ts/core/Models`: messages, chunks, responses, usage, configuration,
  health, and connector identity. `connectorTable` has one row per connector
  (id, kind, provider, default base URL, credential variables, the names an
  operator may write, the executable of a CLI connector); `ConnectorIds`, the
  id lists, `coderNames`, `apiProviderNames` and the lookups
  (`connectorRow`, `coderConnector`, `apiProviderConnector`) are read from it.
- `@llm4ts/core/LlmService`: backend-neutral LLM service.
- `@llm4ts/core/ConnectorConfig` and `ConnectorRegistry`: connector selection.
- `@llm4ts/core/providers/*`: API and CLI connector implementations.
- `@llm4ts/core/Streaming`: collection, progress, and timeout helpers.
- `@llm4ts/flow/tools/*` (ADR 0048): `Tool` holds `defineTool`, `ToolReport`,
  `ToolSpec`, `parseToolArgs` and `capReport`; `Builtin` lists the shipped
  tools (`JsonValidate`, `Diff`); `JsonSchemaCheck` and `TreeDiff` are the
  pure validators behind them. `@llm4ts/runner/Tools` assembles the catalog
  (built-in, every kit's `tools/`, pack presets), resolves presets, finds a
  worktree's project through git and writes the brief paragraph;
  `@llm4ts/runner/ToolMain` is the main of a kit tool file. The CLI is
  `llm4ts tool list | describe <name> | run <name> [--flag value]`.
  `HttpCall` (3.2) GETs a path of a named endpoint; `ToolContext` gives a
  tool its project root and environment.
- `@llm4ts/flow/endpoint/*` (3.2, ADR 0048; promoted from the soap-ace kit,
  ADR 0024): `Auth` is the endpoint profile — `auth.json` or
  `auth.<env>.json` with `environment`, `endpoint`, `call`/`fetch` sides
  (auth, tls, proxy), WS-Security and STS for SOAP, `mutating` — with
  `env:NAME` / `file:path` secret references resolved to `Redacted` values;
  `Transport` is the `SoapTransport` service (`send`, `peerChain`) with the
  Node implementation (`node:https`, HTTP CONNECT proxies, CA material added
  to the system roots) and a fake; `Endpoints` loads a named endpoint from
  `<project>/.llm4ts/endpoints/<name>/`.
- `@llm4ts/core/eval/*`: checks, judges, evaluators, and suites.
  `judgeWithJudgment(judgment, dimensions)` is the rubric judge over the
  Judgment service: one Score question per dimension.
- `@llm4ts/core/judgment/*` (ADR 0017): typed judgments. `Schemas` holds
  `State`, the `choice` / `score` / `truth` question constructors, the
  answers (probabilities, `confidence`, `support`, `origin`), `JudgmentRequest` and
  `JudgmentResult`; `Judgment` the service, its errors, and the typed
  accessors `choiceOf` / `scoreOf` / `truthOf`; `LlmJudgment` the layer over
  any `LlmServiceShape` (per-question label scoring, `concurrency`,
  `permutations`, `batching` (`independent` or `shared-prefix`: the state
  once with every question, each position read as its own label, a
  position the batch could not read falling back to its own call),
  verbalized fallback, usage and fallback hooks);
  `TypeSafeJudgment` the hosted Jev layer (`TYPESAFE_API_KEY`, native
  batching, `truth` ↔ `noul`, calibration `claimed`); `FakeJudgment` the
  deterministic test double.
- `@llm4ts/core/LabelScoring`: `scoreLabels`, the classification primitive
  every connector offers (a probability per offered label), with the
  verbalized default derivation, `normalizeLabelProbabilities`, and
  `unsupportedScoreLabels` for fakes. The optional `scoreLabelSequence`
  primitive answers several label questions in one call over a shared
  prompt prefix; `verbalizedScoreLabelSequence` derives it from structured
  output when a backend has no native read. `mlx-lm` answers it from token
  log-probabilities in one forward pass.
- `@llm4ts/core/observability/*`: `Redaction` and `StreamRecorder`. Runs
  export OpenTelemetry through the runner, which `runNode` wires (ADR 0026);
  the `Tracing`, `Metrics`, `MeteredLlmService` and `StructuredLogger`
  modules it replaced were removed in 3.0.0.

## Flow

- `@llm4ts/flow/Flow`: the flow spine — `implementPlanFlow` recovers or creates
  a plan, checks out the epic branch, and runs the per-task coder + review +
  commit loop; `completeAndPublish` streams one prompt and publishes the
  response as an assistant message. See the
  [flow authoring guide](flow-authoring.md) for the rung-by-rung walkthrough.
  `ImplementPlanOptions.chatPerTask` opts into per-task chat isolation:
  - What it does: when `true`, each task gets a fresh `Chat` seeded with the
    system prompt plus the plan's current render (showing prior tasks'
    completion status), instead of one `Chat` shared across the whole plan.
  - Review-fix rounds: a task's review-fix rounds always share that task's
    `Chat` — isolation is between tasks, not within a task's fix loop.
  - Default: `false`/omitted, which preserves the original single-shared-
    `Chat` behavior.
  - When to use: long-running, dogfood-style plans where an ever-growing
    shared transcript would otherwise degrade context quality across many
    tasks.
    `ImplementPlanOptions.commit: false` leaves each task's changes
    uncommitted once its gates pass, for a caller that commits once itself
    (a unit, ADR 0066); the default commits every task.
- `@llm4ts/flow/FlowContext` and `FlowEvents`: workflow dependencies and event
  protocol.
- `@llm4ts/flow/Chat`: atomic, serialized conversation history for coding
  agents.
- `@llm4ts/flow/Plan`, `Planner`, `PlanExecution`, and `Persistence`: structured
  planning and resumable work.
  A plan store keeps a cut-off journal beside the plan
  (`makeTaskAttempts`, ADR 0056): a task whose process died is run again
  with `TaskAttempt.cutOff` above zero, and not at all after
  `cutOffLimit` cut-offs.
- `@llm4ts/flow/Workspace`: contained filesystem access.
- `@llm4ts/flow/GitTool`, `GitHubTool`, and `AzureDevOpsTool`: audited repository
  and forge boundaries. `GitTool.diffVsBaseScoped(base, paths)` is the
  path-scoped diff primitive: empty paths yield `""` (never the whole diff),
  and the capability guard runs either way. `GitHubTool` drives `gh` and
  `AzureDevOpsTool` drives `az` (ADR 0011); each CLI owns its own
  credential, so neither tool accepts or stores a token.
- `@llm4ts/flow/GoogleChatTool`: Google Chat messages through the `gws` CLI
  (ADR 0052). `makeGoogleChatTool(executor, workDir, events)` gives
  `probe` (refuses a `gws` outside `gwsVersionRange`), `listMessages(space,
after)` (every page, oldest first) and `createMessage(space, text,
threadName?)`; a lapsed login is `GwsLoginRequired`. `gws` holds the
  login; the tool passes and reads no credential.
- `@llm4ts/flow/ChiefAction`: the Chief of Staff's typed decision for one
  chat request (`Answer`, `StartRun`, `StopRun`, `Decline`, `Failed`), its
  `ChiefContext`, the prompt, and `validateChiefProposal`, which the
  bundled `chief` flow applies before it writes the action.
- `@llm4ts/flow/Context`: context budgeting for LLM prompts, in characters
  (deterministic, no tokenizer). `cap(text, limit)` never returns more than
  `limit` chars (marker included; head ¾, tail ¼); `capped(label, text, limit)`
  additionally publishes a `FlowEvent` and records the truncation;
  `withShrink(label, f)` runs `f` at the budget and retries prompt-too-large
  failures at ½ then ¼ before failing with a message naming
  `LLM4TS_CONTEXT_BUDGET` (default 400_000). `truncations` reads back what this run shortened —
  flows append it to `provenance.json` — and `isolateTruncations` scopes a
  private log.
- `@llm4ts/flow/ProgramJudge`: per-program spec-compliance judging. Each
  verdict carries a `VerdictStatus` (ADR 0039) and the files it covers;
  `lookupVerdict` reads it back and checks it against the current files.
- `@llm4ts/flow/RuleUniverse`: the `rules.txt` format shared by the
  modernize flows.
  `groupFiles` partitions changed files by the pack's per-program regex;
  `judgeAllPrograms` judges each program against only its slice of the diff
  (cached per program, resumable), judges the unassigned remainder once, and
  reports every spec'd program with no matching changed file as a Critical
  finding. `judgment: { judgment, mode? }` compares typed Score answers with
  the generative scores in observe mode by default. `withJudgment` exposes
  the same wrapper for an `Evaluator<Sample>`; act returns judgment scores.
  Verdict caches include mode and checkpoint identity when configured;
  cache hits emit no new observations.
- `@llm4ts/flow/Reviewer`, `Pack`, `Review`, `SpecChecks`, and `Survey`:
  file-scoped review lenses, bounded review/fix loops, and discovery.
  `ReviewPrescreen.mode` defaults to observe: `prescreenReviewers` returns
  selected reviewers plus answers/decisions, and `reviewAndFixLoop` publishes
  their outcomes after the lenses run. Only act skips confident negative lenses.
  `Pack.programFiles`/`filesFor(program)` locate a program's implementation
  files; `Survey.closureFor(graph, program, maxFiles)` resolves the bounded
  breadth-first include closure extract hands its analysts.
- `@llm4ts/flow/StoryPlan`, `Perimeter`, and `Stories`: the parallel story
  executor (ADR 0013). `StoryPlan` is the epic-level plan — stories with
  `dependsOn`, `owned`, `sharedReadOnly`, and `provides` — embedded as a
  ` ```json storyplan ` block in the markdown the operator edits;
  `validateStoryPlan` reports every violation (cycles, unknown targets,
  overlapping ownership) at once, and `topologicalWaves`/`readyStories` are
  the pure scheduling helpers. `Perimeter.enforcePerimeter` fails a story
  whose branch changed paths outside its `owned` set. `implementStoriesFlow`
  runs stories in per-story worktrees under a concurrency cap, each through
  the unchanged `implementPlanFlow`, judges and perimeter-checks the branch,
  merges it into the epic branch one at a time, re-gates the epic head, and
  writes the board and the `EpicReport` (usage figures estimated). Seats come
  from the `contextFor` option; the `BLOCKED_ON:` sentinel ends a story as a
  typed `MissingDependency`. `Stories` is the facade and one story's
  sequence; its steps are internal modules (ADR 0062): the review, judge and
  rescue, the scheduler, a worktree's gates, the merge. A failed story's
  `StoryFailed.reason` is a tagged error (`StoryGatesRed`,
  `StoryJudgeNotCleared`, `StoryRescueFailed`, …) to recover by with
  `Effect.catchReason`; `StoryOutcome.failure` records it in the report as
  `setup`, `red-phase`, `gates`, `judge`, `rescue` or `merge`.
  `StoryGateRunner`, `StoryTestGate`, `StoryWorktreeSetup` and
  `StoryJudge` are services the executor reads for what its options leave
  unset (`StoryGateRunnerLive(run)`, …).
  `storiesOptions` builds the options from their grouped form, and
  `StoryTuning` is a `Context.Reference` for the values a run rarely
  changes.
- `@llm4ts/runner/EpicStories`, `EpicStoriesDebt` and
  `EpicStoriesRedPhase` (ADR 0062): the epic-stories program
  (`runEpicStories`, its `EpicStoriesOptions`, the planner, the judge, the
  gates, the flags), its debt and hardening policy, and the red phase. A
  flow built on it passes its own folder as `flowDir`. A policy sees one
  round of the run as `EpicRound` (the epic's plan or one refine round;
  `EpicUnitContext` until ADR 0066). The red phase reads a `RedPhaseSubject`
  (id, title, acceptance criteria) and a `TestBench` (files, app folder,
  test gate), so a unit calls it as a story does. `Perimeter` takes
  `PerimeterBounds` and names what to restore from; `Gates.changeGates`
  composes the target's gates, the perimeter, the oracle guard, owned paths
  and frozen tests from effects, and `gateRunsIn` answers each gate's own
  result.
- `@llm4ts/flow/Unit` and `UnitRun` (ADR 0066): units, one small verified
  run an outer harness launches on a typed brief.
  - `UnitBrief` is a union by `kind`: `code` (goal, acceptance, owned,
    readFirst), `fix` (findings and/or a failing command, owned), `review`
    (commits) and `explore` (a question). Every brief carries `id`, and may
    carry `coder`, `pack`, `gates`, `test`, `limits` (`fixRounds`,
    `minutes`, `questions`), `handBack` (`commit` or `dirty`) and `swarm`.
    `decodeBrief` reads one; `briefHash` covers kind, goal or findings,
    acceptance, owned paths, gates, test and pack.
  - `UnitResult` is a union of `kind` × `verdict`. Every result carries
    the run id, base commit, findings (with `file` and `line` when a lens
    names them), rounds and cost. The writing kinds end `accepted`,
    `question` or `failed`, with gates, judge dimensions, frozen tests and
    changed paths; `accepted` adds `commit` unless `handBack: dirty`, and
    `question` carries a `UnitQuestion` (cause, asked, options, evidence).
    A `review` ends `pass` or `fail` with the judge's dimensions and the
    `ReviewedRange` it read (from, to, files), or `failed` with a reason.
    An `explore` ends `answered` with a `UnitAnswer` (the answer and its
    `UnitAnchor`s: path, line, optional endLine, note), or `failed`.
    `unitExitCode` maps a verdict to 0 (accepted, pass, answered), 1 (fail),
    2 (question) or 3 (failed); a unit that never reached one exits
    `unitRefusedExitCode` (4).
  - `UnitState` is saved at `.llm4ts/units/<id>/state.json` after every
    phase. `UnitPhase` is one tagged union (`Red`, `Code`, `Judge`,
    `Commit`, `Review`, `Explore`, `Asked`, `Accepted`, `Reviewed`,
    `Explored`, `Failed`) and `advance(state, event, limits)` is the whole
    state machine.
  - The refusals are tagged errors: `UnitBriefInvalid`, `UnitBriefChanged`,
    `UnitNested`, `UnitGatesMissing`, `UnitSeatNotReadOnly` and
    `UnitCheckoutDirty`. `encodeBrief` writes a brief as `--brief` reads it.
  - `UnitRun.runWritingUnit` runs a `code` or `fix` unit from its state:
    red tests frozen by hash, coding passes through `implementPlanFlow`
    with `commit: false`, the gates with perimeter, oracle guard and frozen
    tests, the judge on the pack's dimensions or `unitDimensions`, and one
    commit or none. The red phase, the gate commands and the cost reader
    are given to it.
  - `UnitRun.runReadingUnit` runs a `review` or `explore` unit on the same
    lifecycle and writes nothing to the checkout. A review reads the commits
    (`readCommits`: a commit against its parent, `from..to` from their merge
    base) with the review lenses on the coder seat and the judge on
    `reviewDimensions`; any Critical finding is a `fail`. An explore asks the
    coder for a typed answer and asks again, within `fixRounds`, while an
    anchor names no file or a line past its end.
- `@llm4ts/runner/Unit`: `runUnit`, the `unit` flow's wiring. It refuses
  before any agent starts, opens the brief's pack, seats the agents with
  `LLM4TS_UNIT` set, and charges the unit with every seat the run's cost
  tracker saw. A writing unit holds the writer lock (ADR 0058); a reading
  unit takes none, runs with no roster, and seats its agents read-only,
  refused with `UnitSeatNotReadOnly` on a harness that does not enforce it.
  `parseUnitFlags` reads `--brief`, `--answer`, `--json` and `--repo`.
- `@llm4ts/flow/OperatorSchemas` (ADR 0041, 0066): an `OperatorRun` started
  by `start_unit` names its `checkout` (a worktree of the repository) and
  its `unit` (`OperatorUnit`: id, kind, swarm). `UnitOutcome` is where one
  unit run stands for the harness (its `UnitResult`, or the stderr tail of a
  run that ended without one), `UnitsWaitResult` the first to settle and
  the runs still pending, and `UnknownCheckout` refuses a path
  `git worktree list` does not name.
- `@llm4ts/flow/PrSummary`: structured pull-request titles and bodies.
- `@llm4ts/flow/Judgment` (ADR 0017): what a flow does with a judgment.
  `JudgmentMode` is `observe | advise | act`, defaulting to observe whenever
  a consumer enables a judgment. Observe preserves the full path's result;
  advise also renders its decision and outcome through an `Info` event.
  `JudgmentPolicy` (bands keyed by calibration evidence, then by extraction
  method, verbalized held highest, plus `minSupport`), `decide` (act /
  caution / hold), `judgeOrEscalate` (held or failed answers re-asked of the
  reasoning seat, origin `reasoning` with `escalated`), `cachedJudgment`
  (fingerprinted on state, questions and the judgment identity), and
  `judgmentOf(context)`.
  `Review.prescreenReviewers` and the `prescreen` option of
  `reviewAndFixLoop` ask one Truth question per selected lens over the diff;
  the pre-screen is disabled unless configured. In `Flow`,
  `ImplementPlanOptions.satisfiedProbe: { mode?: JudgmentMode }` enables a
  judgment alongside the literal empty-diff confirmation. Omitted or
  `"literal"` makes no judgment call. `"judgment"` remains a legacy alias
  for `{ mode: "act" }`, with literal fallback on doubt or failure.
  `FlowEvents.JudgmentObserved` carries consumer, question key, policy
  decision, certainty, support, origin, mode, state, question, answer,
  judgment identity, and a `JudgmentOutcome` tagged
  union: `ReviewPrescreen { lens, issues: { Critical, Warning, Info } }`,
  `SatisfiedProbe { literalMatch }`, or `ProgramJudge { score }`. Events
  are published in observe/advise for answered questions with a full-path
  outcome; failed questions/backend calls never fabricate an answer or
  change that outcome. Act retains the existing automated behavior.

  `@llm4ts/flow/JudgmentLog` exports `JudgmentObservation`, `judgmentLogPath`,
  and `makeJudgmentLog({ files, root, runId })`: a scoped hub subscriber
  (`consume`, `awaitDrained`) that validates and appends one JSON line per
  observation through `PlainFileStoreShape`. Enable it with
  `FlowRunnerOptions.judgmentLog: true` (off by default, no environment
  variable); files accumulate across runs at
  `<workDir>/.llm4ts/judgments/<consumer>.jsonl`, with `at` in epoch
  milliseconds as in `FlowRecorder`. State is written as its JSON form, so a
  value's own `toJSON` decides what lands in the file. Writes degrade permanently on a persistence or
  encoding failure, as with the recorder, without changing the flow result.
  The engine never stages or commits these observations; this repository
  already ignores `.llm4ts/`.

- `@llm4ts/flow/Replay`, `Equiv`, and `EquivReport`: offline replay and
  behavioral proof.
- `@llm4ts/flow/CostReport`: the cross-run budgeting view. `usageSamplesFromTrace`
  lifts a trace's `TokensUsed` lines into timestamped samples,
  `buildCostReport` buckets them per day and hour in a chosen zone with
  measured and `estimated:<model>` usage kept apart, averages per active
  day, calendar day, active hour, and run, and an optional projection for an
  assumed run rate; `renderCostReport` prints it. `CostLedger` is the
  run-level companion: the runner appends one `CostRecord` per run to
  `.llm4ts/costs.jsonl`.
- `@llm4ts/flow/EstimatedUsage`: the meter that makes a seat account for its
  tokens when the backend reports none. `makeEstimatedUsageMeter` decorates an
  `LlmServiceShape` so streams, structured calls, and label scoring all carry
  usage back — measured where the backend gave it, otherwise counted from
  characters and labelled `estimated:<model>` — and exposes the running
  `totals` for per-run reports. `estimatedUsageOptionsFromEnv` reads
  `LLM4TS_ESTIMATE_MODEL` and `LLM4TS_ESTIMATE_CHARS_PER_TOKEN`. The runner
  applies it to every seat it resolves, so flows inherit it;
  `FlowRunnerOptions.estimateUsage: false` or `LLM4TS_ESTIMATE_USAGE=0` opts
  out. Wrapping an already-metered seat is safe — an estimate is only ever
  filled in where no usage was reported — so a flow that needs its own
  `totals` still wraps.
- `@llm4ts/flow/Artifacts`: resumable per-program extraction and vector
  generation; `@llm4ts/flow/Approval`: the draft marker and human gate the
  modernization phases pause on (both moved here from the retired
  `@llm4ts/modernize` package in 0.18.0).
- `@llm4ts/flow/Settings`: the registry of every `LLM4TS_*` setting.
  `SettingName` is the union of the names; `settingFacts` gives a setting's
  group, scope, value grammar, default and doc; `readSetting` and
  `settingValue` decode a raw value or an environment with the setting's
  grammar; `settingGiven` tells unset, read and unreadable apart with no
  default applied, and `settingText` spells a setting for a reader that
  refuses a value by name; `unreadableEnvironment` lists the values an
  environment holds that their grammar does not read, the refusal
  `llm4ts run`, `runFlowMain` and `runNode` make before a flow starts;
  `closestSettingName` names the setting a misspelled name meant.

## Runner

- `@llm4ts/runner` (root): the flow author's barrel — `runNode`,
  `runFlowMain`, `resolveFlowInput`, `coderFromEnvironment`, `reasonerFromEnvironment`, `seatsFromEnvironment`,
  `apiConnectorFromEnvironment`, `openPack`, and the flow verbs a script
  calls (`completeAndPublish`, `implementPlanFlow`, `stage`,
  `implementTaskLoop`, `reviewAndFixLoop`, `lintCommand`, `makePlanStore`,
  `planFrom`, `defaultPlanPath`, events, errors). Re-exports only; the
  subpaths below remain the contract.
- `@llm4ts/runner/FlowRunner`: `runEmbedded`, `runNode`, and Node dependency
  presets. The flow context carries `contextFor(workDir)`: the same seats
  rebound to another directory (a story worktree), sharing the run's events
  and cost tracker — what `implementStoriesFlow` needs and the runner's only
  part in parallel story execution.
- `@llm4ts/runner/Connectors`: API presets (including `mlxLm`),
  source-compatible environment enrichment, immutable configuration
  transforms, edit-capable CLI presets, and `judgmentConnectorFromEnvironment`
  (`LLM4TS_JUDGMENT_PROVIDER` / `LLM4TS_JUDGMENT_MODEL`).
- The flow context carries `judgment`: `FlowRunnerOptions.judgment` names
  the seat (default: the reasoning seat), `judgmentBackend` or
  `LLM4TS_JUDGMENT_BACKEND=typesafe` selects the hosted model. Its usage is
  metered as agent `judgment`.
- `@llm4ts/runner/Kits` and `Packs`: kit discovery across the project,
  global, and built-in tiers, pack name resolution, `openPack`, and the
  kit's pattern deck (ADR 0014).
- `@llm4ts/runner/Cli`: command-line composition.
- Every run through `runNode` writes `.llm4ts/trace-<timestamp>.jsonl` and
  appends to `.llm4ts/costs.jsonl` under `workDir` unless
  `FlowRunnerOptions.tracePath` / `costLedgerPath` name other files or
  `persistRun: false` turns both off.
- The offline readers behind `llm4ts costs`, `profile`, `watch` and the
  operator's run and story views (`Costs`, `Profile`, `Watch`, `RunReaders`,
  `StoryReaders`) live in `@llm4ts/shell` as internal modules of the CLI.
  They have no library subpath; `@llm4ts/flow/CostReport`,
  `@llm4ts/flow/Replay` and `@llm4ts/runner/EventPresentation` are the
  public pieces they read with.
- `@llm4ts/runner/EventPresentation`: `eventPresentation`, one entry per
  event: the verbosity it prints at, its kind in a profile gap, its digest line.
- `@llm4ts/runner/RunFold`: `makeRunFold`, the pure reducer from a run's
  events to the state every view starts from (clock, open stages, lanes).
  The terminal, the agent tree and `llm4ts profile` extend it, and each
  states where it reads the events differently as `RunRules`.
- `@llm4ts/runner/RunSummary`: `summarizeTree`, one sentence for a
  story-shaped run, and `plainProgressLine`, the progress sentence of a run
  with tasks and no stories ("plan written, 4 tasks", "task 2 of 4 done",
  the ending line with branch and commits) that `llm4ts chat` posts.
- `@llm4ts/runner/Format`: `formatCount`, `clock`, `elapsed` and `dollars`,
  the text the terminal tree and the `watch --web` page print. Pure, with no
  Node import (`@llm4ts/runner/Terminal` still re-exports `formatCount`).

## JavaScript

`@llm4ts/js` and `@llm4ts/js/Client` export:

- `createClient(config)` and `mockClient()`;
- `LlmClient.complete(prompt, { signal? })`;
- `LlmClient.health({ signal? })`;
- stable completion, usage, health, and error values;
- `Llm4tsError.category` for exception-based branching.

The Effect packages preserve typed error channels. The JavaScript facade rejects
Promises with `Llm4tsError` because exceptions are its explicit compatibility
contract.

## Temporal

`@llm4ts/temporal` (ADR 0060, not published yet) exports:

- `flowWorkerOptions(settings?)` from the root and `@llm4ts/temporal/Worker`:
  the workflow file, the activities and the heartbeat throttle, to spread
  into `Worker.create`;
- `@llm4ts/temporal/Workflows`: the `flowRun` workflow, the `retryStory` and
  `skipStory` signals and the `flowRunState` query;
- `@llm4ts/temporal/Activities`: `makeFlowActivities(host, options?)`, and
  the programs behind them, `runFlowProgram` and `steerProgram`;
- `@llm4ts/temporal/Policy`: `flowActivityOptions`, `steerActivityOptions`,
  `workerDefaults`, `classifyEnding`, `finalFailures`, `runIdFor`;
- `@llm4ts/temporal/Contract`: the `FlowRunInput`, `FlowRunResult`,
  `SteerInput` and `SteerResult` schemas and the `FailureType` literals;
- `@llm4ts/temporal/FlowHost` and `@llm4ts/temporal/NodeFlowHost`: what the
  activities need from the machine, and `makeNodeFlowHost`.
