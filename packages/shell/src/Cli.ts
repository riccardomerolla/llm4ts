import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as Console from "effect/Console"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import { FileSystem } from "effect/FileSystem"
import * as Schema from "effect/Schema"
import { Argument, Command, Flag } from "effect/cli"
import { makeCliProgram } from "@llm4ts/runner/Cli"
import { CostsResult, makeCostsProgram, renderCostsResult, type CostsOptions } from "./Costs.ts"
import { makeDoctorProgram } from "@llm4ts/runner/Doctor"
import { makeGeminiBridgeProgram, type GeminiBridgeOptions } from "@llm4ts/runner/GeminiBridgeServe"
import { nodeProcessExecutor } from "@llm4ts/runner/NodeProcessExecutor"
import { nodeTemporaryFiles } from "@llm4ts/runner/NodeTemporaryFiles"
import { geminiBridgePort } from "@llm4ts/runner/PiModels"
import {
  pauseExecutor,
  renderRosterReport,
  resumeExecutor,
  rosterReport
} from "@llm4ts/runner/ExecutorRoster"
import { nodePlainFileStore } from "@llm4ts/runner/NodePlainFileStore"
import {
  makeWatchProgram,
  nodeTraceSources,
  nodeWatchDependencies,
  type WatchOptions,
  nodeListEpics
} from "./Watch.ts"
import {
  epicFor,
  epicsOf,
  inboxListing,
  inboxOf,
  renderInboxListing,
  retryOf,
  skipOf
} from "./Inbox.ts"
import { nodeWebWatchDependencies, runWebWatch } from "./WebWatch.ts"
import { makeProfileProgram, type ProfileOptions } from "./Profile.ts"
import {
  makeGraphProgram,
  nodeGraphDependencies,
  type GraphCommand,
  type GraphFormat
} from "@llm4ts/runner/Graph"
import { idleAfterFrom } from "@llm4ts/runner/AgentTree"
import { describeExclusion } from "@llm4ts/flow/Roster"
import { builtinKitsDir, discoverKits, kitTierPaths, type DiscoveredKit } from "@llm4ts/runner/Kits"
import {
  defaultTierPaths,
  discoverFlows,
  type DiscoveredFlow,
  type FlowTierPaths
} from "./FlowCatalog.ts"
import {
  flowEnvironment,
  flowNameOf,
  loadConfig,
  prepareLaunch,
  resolvedEnvironment,
  type FlagAssignment
} from "./Config.ts"
import { settingValue } from "@llm4ts/flow/Settings"
import { configCommand, configView, parseAssignment, renderDoctorConfig } from "./ConfigCommand.ts"
import { setupCommand } from "./Setup.ts"
import { launchFlow } from "./FlowLaunch.ts"
import { chatOptionsFrom, nodeChatDeps, runChatUntilSignal } from "./ChatNode.ts"
import { mcpOptionsFrom } from "./OperatorConfig.ts"
import { nodeOperatorRuntime, nodeRead, runMcp } from "./OperatorNode.ts"
import { mainMenu } from "./Menu.ts"
import { ModDir, refineSession } from "./Refine.ts"
import { packageVersion } from "./Package.ts"
import { ShellUsageError } from "./ShellErrors.ts"
import { runToolRun, toolCommand } from "./ToolCommand.ts"
import { runUnitVerb, type UnitLaunch } from "./UnitCommand.ts"

export { ShellUsageError }

export class ShellActionError extends Schema.TaggedError<ShellActionError>()("ShellAction", {
  message: Schema.String
}) {}

export const builtinFlowsDir = (): string => fileURLToPath(new URL("../flows", import.meta.url))

export const shellTierPaths = (options?: {
  readonly cwd?: string
  readonly environment?: Readonly<Record<string, string | undefined>>
}): FlowTierPaths => {
  const cwd = options?.cwd ?? process.cwd()
  const environment = options?.environment ?? process.env
  const builtinKits = builtinKitsDir(builtinFlowsDir())
  return {
    ...defaultTierPaths({ cwd, homeDir: homedir(), environment, builtinDir: builtinFlowsDir() }),
    kits: kitTierPaths({
      cwd,
      homeDir: homedir(),
      environment,
      ...(builtinKits === undefined ? {} : { builtinDir: builtinKits })
    })
  }
}

const tierLabel = (flow: DiscoveredFlow): string => {
  const kit = flow.kit === undefined ? "" : ` kit:${flow.kit}`
  const shadows = flow.shadows.length === 0 ? "" : ` shadows ${flow.shadows.join(", ")}`
  return `[${flow.tier}${kit}${shadows}]`
}

export const renderKitList = (
  kits: ReadonlyArray<DiscoveredKit>,
  options?: { readonly json?: boolean }
): string => {
  if (options?.json === true) {
    return JSON.stringify(
      kits.map((kit) => ({
        name: kit.name,
        tier: kit.tier,
        path: kit.root,
        ...(kit.description === undefined ? {} : { description: kit.description }),
        packs: kit.packs,
        flows: kit.flows,
        shadows: kit.shadows
      })),
      undefined,
      2
    )
  }
  const nameWidth = kits.reduce((width, kit) => Math.max(width, kit.name.length), 0)
  return kits
    .flatMap((kit) => {
      const shadows = kit.shadows.length === 0 ? "" : ` shadows ${kit.shadows.join(", ")}`
      return [
        [
          kit.name.padEnd(nameWidth),
          `[${kit.tier}${shadows}]`,
          ...(kit.description === undefined ? [] : [kit.description])
        ].join("  "),
        ...(kit.packs.length === 0 ? [] : [`  packs: ${kit.packs.join(", ")}`]),
        ...(kit.flows.length === 0 ? [] : [`  flows: ${kit.flows.join(", ")}`])
      ]
    })
    .join("\n")
}

export const renderFlowList = (
  flows: ReadonlyArray<DiscoveredFlow>,
  options?: { readonly json?: boolean }
): string => {
  if (options?.json === true) {
    return JSON.stringify(
      flows.map((flow) => ({
        name: flow.name,
        tier: flow.tier,
        path: flow.path,
        ...(flow.kit === undefined ? {} : { kit: flow.kit }),
        ...(flow.description === undefined ? {} : { description: flow.description }),
        shadows: flow.shadows
      })),
      undefined,
      2
    )
  }
  const nameWidth = flows.reduce((width, flow) => Math.max(width, flow.name.length), 0)
  return flows
    .map((flow) =>
      [
        flow.name.padEnd(nameWidth),
        tierLabel(flow),
        ...(flow.description === undefined ? [] : [flow.description])
      ].join("  ")
    )
    .join("\n")
}

/**
 * Resolves a flow argument to a runnable script path: an explicit path (a
 * value containing a separator or ending in `.ts`/`.js`) is used as-is,
 * anything else is looked up by name in the discovery listing.
 */
export const resolveFlow = Effect.fn("@llm4ts/shell/Cli.resolveFlow")(function* (
  reference: string,
  tiers: FlowTierPaths
) {
  if (reference.includes("/") || reference.endsWith(".ts") || reference.endsWith(".js")) {
    const fs = yield* FileSystem
    const exists = yield* fs.exists(reference).pipe(Effect.orElseSucceed(() => false))
    if (!exists) {
      return yield* new ShellUsageError({ message: `flow script not found: ${reference}` })
    }
    return reference
  }
  const flows = yield* discoverFlows(tiers)
  const found = flows.find((flow) => flow.name === reference)
  if (found === undefined) {
    const known = flows.map((flow) => flow.name).join(", ")
    return yield* new ShellUsageError({
      message:
        known.length === 0
          ? `unknown flow '${reference}' (no flows discovered)`
          : `unknown flow '${reference}' (known flows: ${known})`
    })
  }
  return found.path
})

export interface RunFlags {
  readonly verbose: boolean
  readonly roster: Option.Option<string>
  readonly executors: Option.Option<string>
  readonly pack: Option.Option<string>
  readonly coder: Option.Option<string>
  readonly ui: "classic" | "tree"
  readonly transcript: boolean
  readonly otel: boolean
  readonly otelContent: Option.Option<"off" | "on" | "full">
  readonly set: ReadonlyArray<string>
}

/**
 * The `run` flags as the config's flag layer: each named flag is its
 * setting, each `--set` its `NAME=value`. Fails on a `--set` that is no
 * assignment; whether a name or a value is acceptable is the resolver's call.
 */
export const runFlagAssignments = (
  flags: RunFlags
): Result.Result<ReadonlyArray<FlagAssignment>, string> => {
  const named: ReadonlyArray<FlagAssignment> = [
    ...(flags.verbose ? [{ name: "LLM4TS_VERBOSITY", value: "verbose", flag: "--verbose" }] : []),
    ...(Option.isSome(flags.roster)
      ? [{ name: "LLM4TS_ROSTER", value: flags.roster.value, flag: "--roster" }]
      : []),
    ...(Option.isSome(flags.executors)
      ? [{ name: "LLM4TS_EXECUTORS", value: flags.executors.value, flag: "--executors" }]
      : []),
    ...(Option.isSome(flags.pack)
      ? [{ name: "LLM4TS_PACK", value: flags.pack.value, flag: "--pack" }]
      : []),
    ...(Option.isSome(flags.coder)
      ? [{ name: "LLM4TS_CODER", value: flags.coder.value, flag: "--coder" }]
      : []),
    ...(flags.ui === "tree" ? [{ name: "LLM4TS_UI", value: "tree", flag: "--ui" }] : []),
    ...(flags.transcript ? [{ name: "LLM4TS_TRANSCRIPT", value: "on", flag: "--transcript" }] : []),
    ...(flags.otel ? [{ name: "LLM4TS_OTEL", value: "on", flag: "--otel" }] : []),
    ...(Option.isSome(flags.otelContent)
      ? [{ name: "LLM4TS_OTEL_CONTENT", value: flags.otelContent.value, flag: "--otel-content" }]
      : [])
  ]
  const sets: Array<FlagAssignment> = []
  for (const text of flags.set) {
    const parsed = parseAssignment(text)
    if (Result.isFailure(parsed)) {
      return Result.fail(`--set: ${parsed.failure}`)
    }
    sets.push({ ...parsed.success, flag: "--set" })
  }
  return Result.succeed([...named, ...sets])
}

const launchDeps = { files: nodePlainFileStore }

/**
 * What an in-process verb reads its settings from: the process environment
 * plus the config files' values for `repo`. A file problem is printed and
 * the value it concerns left out, and so is a project file that is not
 * trusted; neither stops a read-only verb.
 */
const verbEnvironment = Effect.fn("@llm4ts/shell/Cli.verbEnvironment")(function* (repo: string) {
  const { resolution } = yield* loadConfig({
    repo,
    environment: process.env,
    flags: [],
    ...launchDeps
  }).pipe(Effect.mapError((error) => new ShellUsageError({ message: error.message })))
  const said = resolution.problems.filter(
    (problem) => problem.severity === "error" || problem.kind === "untrusted"
  )
  for (const problem of said) {
    yield* Console.error(`llm4ts config: ${problem.message}`)
  }
  return resolvedEnvironment(resolution, process.env)
})

const repoOr = (repo: Option.Option<string>): string =>
  resolve(Option.getOrElse(repo, () => process.cwd()))

const runCommand = Command.make(
  "run",
  {
    flow: Argument.String("flow").pipe(
      Argument.withDescription("Flow name from `llm4ts list`, or a path to a flow script")
    ),
    task: Argument.String("task").pipe(
      Argument.variadic(),
      Argument.withDescription("Task text passed to the flow")
    ),
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription(
        "Repository to run against, forwarded to the flow as --repo (defaults to the current directory)"
      )
    ),
    pack: Flag.String("pack").pipe(
      Flag.optional,
      Flag.withDescription(
        "Pack for the modernization flows, forwarded as LLM4TS_PACK: a kit pack name from `llm4ts kits`, kit/pack, or a directory holding pack.md"
      )
    ),
    coder: Flag.String("coder").pipe(
      Flag.optional,
      Flag.withDescription(
        "Coding agent for this run (claude, codex, gemini, pi, omp, …), forwarded as LLM4TS_CODER"
      )
    ),
    set: Flag.String("set").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "NAME=value: any LLM4TS_* setting for this run only, repeatable; wins over the environment and the config files (llm4ts config show lists them)"
      )
    ),
    verbose: Flag.Boolean("verbose").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Stream verbose flow output")
    ),
    roster: Flag.String("roster").pipe(
      Flag.optional,
      Flag.withDescription(
        "Executor roster for this run, forwarded as LLM4TS_ROSTER: a roster file, or `none` for one executor per seat"
      )
    ),
    executors: Flag.String("executors").pipe(
      Flag.optional,
      Flag.withDescription(
        "Only these roster executors (comma-separated ids), forwarded as LLM4TS_EXECUTORS"
      )
    ),
    transcript: Flag.Boolean("transcript").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Record what each seat is told and answers under .llm4ts/transcripts/ (owner-only, secrets redacted), for llm4ts watch --tail; forwarded as LLM4TS_TRANSCRIPT. epic-stories records them by default; LLM4TS_TRANSCRIPT=off turns that off"
      )
    ),
    ui: Flag.Literals("ui", ["classic", "tree"]).pipe(
      Flag.withDefault("classic"),
      Flag.withDescription(
        "`tree` draws the agent tree full-screen (ADR 0022; `q` returns to the classic view), forwarded as LLM4TS_UI"
      )
    ),
    otel: Flag.Boolean("otel").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Export spans to a local Arize Phoenix (http://localhost:6006) unless OTEL_EXPORTER_OTLP_ENDPOINT points elsewhere; forwarded as LLM4TS_OTEL (ADR 0026)"
      )
    ),
    otelContent: Flag.Literals("otel-content", ["off", "on", "full"]).pipe(
      Flag.optional,
      Flag.withDescription(
        "What exported spans carry besides usage: `on` adds prompts, replies and tool I/O (redacted, capped), `full` the system prompt too; forwarded as LLM4TS_OTEL_CONTENT (off by default, ADR 0026)"
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const tiers = shellTierPaths()
      const flowPath = yield* resolveFlow(config.flow, tiers)
      const flags = runFlagAssignments(config)
      if (Result.isFailure(flags)) {
        return yield* new ShellUsageError({ message: flags.failure })
      }
      const plan = yield* prepareLaunch({
        repo: repoOr(config.repo),
        flow: flowNameOf(flowPath),
        base: process.env,
        flags: flags.success,
        ...launchDeps
      })
      yield* Effect.forEach(plan.notices, (notice) => Console.error(notice), { discard: true })
      const exitCode = yield* launchFlow({
        flowPath,
        taskArgs: [
          ...(config.repo._tag === "Some" ? ["--repo", config.repo.value] : []),
          ...config.task
        ],
        environment: plan.environment
      })
      yield* Effect.sync(() => {
        process.exitCode = exitCode
      })
    })
).pipe(Command.withDescription("Run a discovered flow as a child process"))

const listCommand = Command.make(
  "list",
  {
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Emit the listing as JSON")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const flows = yield* discoverFlows(shellTierPaths())
      if (flows.length === 0 && !config.json) {
        yield* Console.error("no flows discovered")
        return
      }
      yield* Console.log(renderFlowList(flows, { json: config.json }))
    })
).pipe(Command.withDescription("List flows across the project, global, and built-in tiers"))

const kitsCommand = Command.make(
  "kits",
  {
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Emit the listing as JSON")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const tiers = shellTierPaths()
      const kits = tiers.kits === undefined ? [] : discoverKits(tiers.kits)
      if (kits.length === 0 && !config.json) {
        yield* Console.error("no kits discovered — add kit directories under .llm4ts/kits/")
        return
      }
      yield* Console.log(renderKitList(kits, { json: config.json }))
    })
).pipe(
  Command.withDescription(
    "List kits — packs, scaffolds, pattern cards, and flows — across the project, global, and built-in tiers"
  )
)

const viewCommand = Command.make(
  "view",
  {
    flow: Argument.String("flow").pipe(
      Argument.withDescription("Flow name from `llm4ts list`, or a path to a flow script")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const flowPath = yield* resolveFlow(config.flow, shellTierPaths())
      const fs = yield* FileSystem
      const source = yield* fs
        .readFileString(flowPath)
        .pipe(Effect.mapError(() => new ShellActionError({ message: `cannot read ${flowPath}` })))
      yield* Console.log(source.trimEnd())
    })
).pipe(Command.withDescription("Print a flow's source"))

const askCommand = Command.make(
  "ask",
  {
    prompt: Argument.String("prompt").pipe(
      Argument.variadic(),
      Argument.withDescription("Prompt streamed once to the selected coding agent")
    ),
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription("Repository to run against (defaults to the current directory)")
    )
  },
  (config) =>
    Effect.gen(function* () {
      if (config.prompt.length === 0) {
        return yield* new ShellUsageError({ message: "ask needs a prompt" })
      }
      const argv = [
        config.prompt.join(" "),
        ...(config.repo._tag === "Some" ? ["--repo", config.repo.value] : [])
      ]
      yield* makeCliProgram(argv).pipe(
        Effect.mapError((error) =>
          error._tag === "ScriptUsage"
            ? new ShellUsageError({ message: error.message })
            : new ShellActionError({ message: error.message })
        )
      )
    })
).pipe(Command.withDescription("Stream a one-shot prompt to the selected coding agent"))

const refineCommand = Command.make(
  "refine",
  {
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription(
        "The LEGACY repository holding the extracted spec pack (defaults to the current directory)"
      )
    ),
    pack: Flag.String("pack").pipe(
      Flag.optional,
      Flag.withDescription("Pack forwarded as LLM4TS_PACK, as for `llm4ts run`")
    ),
    target: Flag.String("target").pipe(
      Flag.optional,
      Flag.withDescription(
        "The target repository, mounted read-only so the proposal can claim what it already provides (LLM4TS_TARGET_REPO)"
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        return yield* new ShellUsageError({
          message:
            "refine is interactive; off a terminal edit docs/modernization/decisions.md and run `llm4ts run modernize-refine`"
        })
      }
      const repo = resolve(config.repo._tag === "Some" ? config.repo.value : process.cwd())
      const flowPath = yield* resolveFlow("modernize-refine", shellTierPaths())
      const flow = flowNameOf(flowPath)
      const plan = yield* prepareLaunch({
        repo,
        flow,
        base: process.env,
        flags: [
          ...(config.pack._tag === "Some"
            ? [{ name: "LLM4TS_PACK", value: config.pack.value, flag: "--pack" }]
            : []),
          ...(config.target._tag === "Some"
            ? [
                {
                  name: "LLM4TS_TARGET_REPO",
                  value: resolve(config.target.value),
                  flag: "--target"
                }
              ]
            : [])
        ],
        ...launchDeps
      })
      yield* Effect.forEach(plan.notices, (notice) => Console.error(notice), { discard: true })
      yield* refineSession({
        modDir: join(repo, ModDir),
        environment: plan.environment,
        launch: (extra) =>
          launchFlow({
            flowPath,
            taskArgs: ["--repo", repo],
            environment: flowEnvironment(plan.resolution, process.env, {
              ...extra,
              LLM4TS_FLOW: flow
            })
          }).pipe(Effect.catch((error) => Console.error(error.message).pipe(Effect.as(1))))
      })
    })
).pipe(
  Command.withDescription(
    "Interactively mark, deepen, and consolidate an extracted spec pack, then run modernize-refine on it (ADR 0015)"
  )
)

export interface CostsFlags {
  readonly repo: ReadonlyArray<string>
  readonly since: Option.Option<string>
  readonly tz: Option.Option<string>
  readonly runsPerDay: Option.Option<number>
}

/** Turns the `costs` flags into program options; every rejection is a usage error. */
export const costsOptionsFrom = (
  flags: CostsFlags,
  cwd: string = process.cwd()
): Effect.Effect<CostsOptions, ShellUsageError> =>
  Effect.gen(function* () {
    const repos = flags.repo.length === 0 ? [cwd] : flags.repo.map((repo) => resolve(cwd, repo))
    const since = Option.isNone(flags.since) ? undefined : Date.parse(flags.since.value)
    if (since !== undefined && Number.isNaN(since)) {
      return yield* new ShellUsageError({
        message: `--since needs an ISO date such as 2026-09-01 or 2026-09-01T00:00:00Z, got ${flags.since._tag === "Some" ? flags.since.value : ""}`
      })
    }
    const timeZone = Option.isNone(flags.tz)
      ? undefined
      : Option.getOrUndefined(DateTime.zoneMakeNamed(flags.tz.value))
    if (Option.isSome(flags.tz) && timeZone === undefined) {
      return yield* new ShellUsageError({
        message: `--tz needs an IANA zone such as Europe/Rome or UTC, got ${flags.tz.value}`
      })
    }
    const runsPerDay = Option.getOrUndefined(flags.runsPerDay)
    if (runsPerDay !== undefined && runsPerDay <= 0) {
      return yield* new ShellUsageError({ message: "--runs-per-day must be positive" })
    }
    return {
      repos,
      ...(since === undefined ? {} : { since }),
      ...(timeZone === undefined ? {} : { timeZone }),
      ...(runsPerDay === undefined ? {} : { runsPerDay })
    }
  })

const costsCommand = Command.make(
  "costs",
  {
    repo: Flag.String("repo").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "Repository whose .llm4ts/ traces to read; repeatable (defaults to the current directory)"
      )
    ),
    since: Flag.String("since").pipe(
      Flag.optional,
      Flag.withDescription("Only count token reports at or after this ISO date")
    ),
    tz: Flag.String("tz").pipe(
      Flag.optional,
      Flag.withDescription("IANA time zone for the day and hour buckets (default UTC)")
    ),
    runsPerDay: Flag.Int("runs-per-day").pipe(
      Flag.optional,
      Flag.withDescription("Assumed daily run count for a projected daily budget")
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Emit the report as JSON")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const options = yield* costsOptionsFrom(config)
      const result = yield* makeCostsProgram(options)
      yield* Console.log(
        config.json
          ? Schema.encodeSync(Schema.fromJsonString(CostsResult))(result)
          : renderCostsResult(result)
      )
    })
).pipe(
  Command.withDescription(
    "Token and cost usage across past runs, bucketed per day and hour for budgeting"
  )
)

export interface WebBindFlags {
  readonly web: boolean
  readonly port: Option.Option<number>
  readonly host: Option.Option<string>
}

/** `--port` and `--host` for `watch --web`; both need `--web`, a port fits 0–65535 (0: a free one). */
export const webBindFrom = (
  flags: WebBindFlags
): Effect.Effect<{ readonly port?: number; readonly host?: string }, ShellUsageError> =>
  Effect.gen(function* () {
    const port = Option.getOrUndefined(flags.port)
    const host = Option.getOrUndefined(flags.host)?.trim()
    if (!flags.web && (port !== undefined || host !== undefined)) {
      return yield* new ShellUsageError({ message: "--port and --host need --web" })
    }
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65_535)) {
      return yield* new ShellUsageError({ message: "--port must be between 0 and 65535" })
    }
    if (host !== undefined && (host === "" || /[\s/]/.test(host))) {
      return yield* new ShellUsageError({
        message: "--host must be an address or a host name, such as 127.0.0.1 or 0.0.0.0"
      })
    }
    return {
      ...(port === undefined ? {} : { port }),
      ...(host === undefined ? {} : { host })
    }
  })

export interface WatchFlags {
  readonly trace: Option.Option<string>
  readonly repo: Option.Option<string>
  readonly epic: Option.Option<string>
  readonly replay: boolean
  readonly speed: Option.Option<number>
  readonly tail: Option.Option<string>
}

/** Turns the `watch` flags into program options; every rejection is a usage error. */
export const watchOptionsFrom = (
  flags: WatchFlags,
  cwd: string = process.cwd()
): Effect.Effect<WatchOptions, ShellUsageError> =>
  Effect.gen(function* () {
    if (Option.isSome(flags.trace) && Option.isSome(flags.epic)) {
      return yield* new ShellUsageError({
        message: "watch takes either a trace or --epic, not both"
      })
    }
    const speed = Option.getOrUndefined(flags.speed)
    if (speed !== undefined && speed <= 0) {
      return yield* new ShellUsageError({ message: "--speed must be positive" })
    }
    return {
      repo: resolve(
        cwd,
        Option.getOrElse(flags.repo, () => ".")
      ),
      ...(Option.isSome(flags.trace) ? { trace: resolve(cwd, flags.trace.value) } : {}),
      ...(Option.isSome(flags.epic) ? { epic: flags.epic.value } : {}),
      ...(flags.replay ? { replay: true } : {}),
      ...(speed === undefined ? {} : { speed }),
      ...(Option.isSome(flags.tail) ? { tail: flags.tail.value } : {})
    }
  })

const watchCommand = Command.make(
  "watch",
  {
    trace: Argument.String("trace").pipe(
      Argument.optional,
      Argument.withDescription("A trace file (default: the newest in the repository's .llm4ts/)")
    ),
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription("Repository whose .llm4ts/ to read (defaults to the current directory)")
    ),
    epic: Flag.String("epic").pipe(
      Flag.optional,
      Flag.withDescription("Open this epic's latest run (epics/<id>/runs.jsonl)")
    ),
    replay: Flag.Boolean("replay").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Replay the run on its own timestamps")
    ),
    speed: Flag.Int("speed").pipe(
      Flag.optional,
      Flag.withDescription("Replay speed-up (default 10)")
    ),
    tail: Flag.String("tail").pipe(
      Flag.optional,
      Flag.withDescription(
        "Print a story's or an executor's transcript as it grows, like tail -f (needs a run started with --transcript)"
      )
    ),
    web: Flag.Boolean("web").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Watch in a browser instead: serve the tree on a local URL until Ctrl-C (ADR 0051)"
      )
    ),
    port: Flag.Int("port").pipe(
      Flag.optional,
      Flag.withDescription("With --web: the port to listen on (default: a free one)")
    ),
    host: Flag.String("host").pipe(
      Flag.optional,
      Flag.withDescription(
        "With --web: the address to listen on (default 127.0.0.1; 0.0.0.0 shows the run to the network)"
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const options = yield* watchOptionsFrom(config)
      const bind = yield* webBindFrom(config)
      const idleAfterMs = idleAfterFrom(yield* verbEnvironment(options.repo))
      if (config.web) {
        if (options.tail !== undefined) {
          return yield* new ShellUsageError({ message: "watch --web does not take --tail" })
        }
        return yield* runWebWatch(
          { ...options, ...bind, idleAfterMs },
          nodeWebWatchDependencies(nodeTraceSources)
        )
      }
      yield* makeWatchProgram({ ...options, idleAfterMs }, nodeWatchDependencies())
    })
).pipe(
  Command.withDescription(
    "The agent tree of a running or finished flow: lanes on the roster, the judge, the log (ADR 0022)"
  )
)

export interface ProfileFlags {
  readonly trace: Option.Option<string>
  readonly repo: Option.Option<string>
  readonly epic: Option.Option<string>
  readonly json: boolean
  readonly against: Option.Option<string>
}

/** Turns the `profile` flags into program options; every rejection is a usage error. */
export const profileOptionsFrom = (
  flags: ProfileFlags,
  cwd: string = process.cwd()
): Effect.Effect<ProfileOptions, ShellUsageError> =>
  Effect.gen(function* () {
    if (Option.isSome(flags.trace) && Option.isSome(flags.epic)) {
      return yield* new ShellUsageError({
        message: "profile takes either a trace or --epic, not both"
      })
    }
    return {
      repo: resolve(
        cwd,
        Option.getOrElse(flags.repo, () => ".")
      ),
      ...(Option.isSome(flags.trace) ? { trace: resolve(cwd, flags.trace.value) } : {}),
      ...(Option.isSome(flags.epic) ? { epic: flags.epic.value } : {}),
      ...(flags.json ? { json: true } : {}),
      ...(Option.isSome(flags.against) ? { against: resolve(cwd, flags.against.value) } : {})
    }
  })

const profileCommand = Command.make(
  "profile",
  {
    trace: Argument.String("trace").pipe(
      Argument.optional,
      Argument.withDescription("A trace file (default: the newest in the repository's .llm4ts/)")
    ),
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription("Repository whose .llm4ts/ to read (defaults to the current directory)")
    ),
    epic: Flag.String("epic").pipe(
      Flag.optional,
      Flag.withDescription("Profile this epic's latest run (epics/<id>/runs.jsonl)")
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Emit the report as JSON, to compare runs")
    ),
    against: Flag.String("against").pipe(
      Flag.optional,
      Flag.withDescription(
        "An earlier run (a trace, or a report saved with --json) to compare this one against: the harness-evals delta"
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const options = yield* profileOptionsFrom(config)
      yield* Console.log(yield* makeProfileProgram(options, nodeTraceSources))
    })
).pipe(
  Command.withDescription(
    "Where a run's time went: model, tools, gates, merges and waits per story, the biggest sinks first (content-free)"
  )
)

const rosterSource = (repo: Option.Option<string>) =>
  Effect.map(verbEnvironment(repoOr(repo)), (environment) => ({
    files: nodePlainFileStore,
    environment,
    workDir: repoOr(repo)
  }))

const rosterRepo = Flag.String("repo").pipe(
  Flag.optional,
  Flag.withDescription("Repository whose .llm4ts/roster.json overrides the user roster")
)

const rosterPauseCommand = Command.make(
  "pause",
  {
    id: Argument.String("executor").pipe(Argument.withDescription("Executor id")),
    for: Flag.String("for").pipe(
      Flag.optional,
      Flag.withDescription('How long ("2h", "30 minutes"); until resumed when omitted')
    ),
    repo: rosterRepo
  },
  (config) =>
    Effect.gen(function* () {
      const exclusion = yield* pauseExecutor(
        yield* rosterSource(config.repo),
        config.id,
        Option.getOrUndefined(config.for)
      )
      yield* Console.log(`${config.id} out ${describeExclusion(exclusion)}`)
    })
).pipe(Command.withDescription("Take an executor out of every run's pick-up round"))

const rosterResumeCommand = Command.make(
  "resume",
  {
    id: Argument.String("executor").pipe(Argument.withDescription("Executor id")),
    repo: rosterRepo
  },
  (config) =>
    Effect.gen(function* () {
      yield* resumeExecutor(yield* rosterSource(config.repo), config.id)
      yield* Console.log(`${config.id} back in the round`)
    })
).pipe(Command.withDescription("Put an executor back in the pick-up round"))

const rosterCommand = Command.make("roster", { repo: rosterRepo }, (config) =>
  Effect.gen(function* () {
    const report = yield* rosterReport(yield* rosterSource(config.repo))
    yield* Console.log(renderRosterReport(report))
  })
).pipe(
  Command.withDescription(
    "The executor roster (ADR 0019): executors, their roles and slots, and who is out of the round"
  ),
  Command.withSubcommands([rosterPauseCommand, rosterResumeCommand])
)

// ---- inbox (ADR 0057) -------------------------------------------------------

const inboxRepo = Flag.String("repo").pipe(
  Flag.optional,
  Flag.withDescription("Repository whose epic to steer (defaults to the current directory)")
)
const inboxEpic = Flag.String("epic").pipe(
  Flag.optional,
  Flag.withDescription("The epic, when the repository has more than one")
)

/** The checkout's inbox and the epic a command line means. */
const inboxTarget = (flags: {
  readonly repo: Option.Option<string>
  readonly epic: Option.Option<string>
}) =>
  Effect.gen(function* () {
    const repoPath = resolve(Option.getOrElse(flags.repo, () => process.cwd()))
    const epic = yield* epicFor(epicsOf(nodeListEpics, repoPath), Option.getOrUndefined(flags.epic))
    return { epic, inbox: inboxOf(nodePlainFileStore, process.env, repoPath) }
  })

const written = (what: string, epic: string, id: string): string =>
  `${what} written to epic ${epic} (${id}). A live run applies it within two seconds; \`llm4ts inbox\` shows the outcome. With no run live, the next run expires it.`

const inboxRetryCommand = Command.make(
  "retry",
  {
    story: Argument.String("story").pipe(Argument.withDescription("Story id")),
    repo: inboxRepo,
    epic: inboxEpic
  },
  (config) =>
    Effect.gen(function* () {
      const { epic, inbox } = yield* inboxTarget(config)
      const command = yield* inbox.submit(epic, { by: "cli", command: retryOf(config.story) })
      yield* Console.log(written(`retry of story ${config.story}`, epic, command.id))
    })
).pipe(
  Command.withDescription(
    "Run a story that failed in the live run again; stories held behind it are freed"
  )
)

const inboxSkipCommand = Command.make(
  "skip",
  {
    story: Argument.String("story").pipe(Argument.withDescription("Story id")),
    reason: Flag.String("reason").pipe(
      Flag.withDescription("Why the story is left out; recorded on the board and the report")
    ),
    repo: inboxRepo,
    epic: inboxEpic
  },
  (config) =>
    Effect.gen(function* () {
      const { epic, inbox } = yield* inboxTarget(config)
      const command = yield* inbox.submit(epic, {
        by: "cli",
        command: skipOf(config.story, config.reason)
      })
      yield* Console.log(written(`skip of story ${config.story}`, epic, command.id))
    })
).pipe(
  Command.withDescription(
    "Leave a story out of the live run: not launched, or interrupted if it runs; its dependents wait"
  )
)

const inboxCommand = Command.make("inbox", { repo: inboxRepo, epic: inboxEpic }, (config) =>
  Effect.gen(function* () {
    const { epic, inbox } = yield* inboxTarget(config)
    yield* Console.log(renderInboxListing(yield* inboxListing(inbox, epic)))
  })
).pipe(
  Command.withDescription(
    "The control inbox of a running epic (ADR 0057): pending and answered commands; retry or skip a story"
  ),
  Command.withSubcommands([inboxRetryCommand, inboxSkipCommand])
)

// ---- graph (ADR 0030) -------------------------------------------------------

const graphFormats: ReadonlyArray<GraphFormat> = ["text", "json", "mermaid", "dot"]

type GraphSubcommand = "build" | "query" | "path" | "closure" | "stats" | "probe"

interface GraphFlags {
  readonly repo: Option.Option<string>
  readonly pack: Option.Option<string>
  readonly format: string
  readonly kind: Option.Option<string>
  readonly hops: string
  readonly max: string
  readonly all: boolean
  readonly force: boolean
  readonly text?: string
  readonly from?: string
  readonly to?: string
  readonly program?: string
}

const positiveInt = (name: string, raw: string): Effect.Effect<number, ShellUsageError> => {
  const value = Number.parseInt(raw, 10)
  return Number.isInteger(value) && value > 0
    ? Effect.succeed(value)
    : Effect.fail(
        new ShellUsageError({ message: `${name} must be a positive integer, got '${raw}'` })
      )
}

export const graphCommandFrom = (
  sub: GraphSubcommand,
  flags: GraphFlags,
  cwd: string = process.cwd()
): Effect.Effect<GraphCommand, ShellUsageError> =>
  Effect.gen(function* () {
    const repo = resolve(
      cwd,
      Option.getOrElse(flags.repo, () => ".")
    )
    const pack = Option.isSome(flags.pack) ? { pack: flags.pack.value } : {}
    const format = graphFormats.find((candidate) => candidate === flags.format)
    if (format === undefined) {
      return yield* new ShellUsageError({
        message: `format must be one of ${graphFormats.join(", ")}, got '${flags.format}'`
      })
    }
    switch (sub) {
      case "build":
        return { _tag: "build", repo, ...pack }
      case "stats":
        return { _tag: "stats", repo, ...pack, format }
      case "probe":
        return { _tag: "probe", repo, ...pack, format }
      case "query":
        return {
          _tag: "query",
          repo,
          ...pack,
          text: flags.text ?? "",
          ...(Option.isSome(flags.kind) ? { kind: flags.kind.value } : {}),
          hops: yield* positiveInt("hops", flags.hops),
          format,
          all: flags.all,
          force: flags.force
        }
      case "path":
        return {
          _tag: "path",
          repo,
          ...pack,
          from: flags.from ?? "",
          to: flags.to ?? "",
          max: yield* positiveInt("max", flags.max),
          format,
          force: flags.force
        }
      case "closure":
        return {
          _tag: "closure",
          repo,
          ...pack,
          program: flags.program ?? "",
          max: yield* positiveInt("max", flags.max),
          format,
          force: flags.force
        }
    }
  })

const graphFlags = {
  repo: Flag.String("repo").pipe(
    Flag.optional,
    Flag.withDescription("The legacy repository (defaults to the current directory)")
  ),
  pack: Flag.String("pack").pipe(
    Flag.optional,
    Flag.withDescription("Pack name or directory (defaults to LLM4TS_PACK, then cobol-springboot)")
  ),
  format: Flag.String("format").pipe(
    Flag.withDefault("text"),
    Flag.withDescription("text | json | mermaid | dot")
  ),
  kind: Flag.String("kind").pipe(
    Flag.optional,
    Flag.withDescription("Only nodes of this kind (query)")
  ),
  hops: Flag.String("hops").pipe(
    Flag.withDefault("1"),
    Flag.withDescription("Neighbourhood radius (query)")
  ),
  max: Flag.String("max").pipe(
    Flag.withDefault("12"),
    Flag.withDescription("Max hops (path) or files (closure)")
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Render the whole estate instead of the neighbourhood")
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Render mermaid above the 150-node cap")
  )
}

const runGraph = (sub: GraphSubcommand, flags: GraphFlags) =>
  Effect.gen(function* () {
    const command = yield* graphCommandFrom(sub, flags)
    yield* Console.log(
      yield* makeGraphProgram(
        command,
        nodeGraphDependencies(yield* verbEnvironment(command.repo), shellTierPaths())
      )
    )
  })

const graphBuildCommand = Command.make("build", graphFlags, (flags) =>
  runGraph("build", flags)
).pipe(
  Command.withDescription(
    "Scan the estate with the pack's rules and write .llm4ts/graph/<pack>.json"
  )
)
const graphQueryCommand = Command.make(
  "query",
  { text: Argument.String("text"), ...graphFlags },
  (flags) => runGraph("query", flags)
).pipe(Command.withDescription("Nodes matching a text and their neighbourhood"))
const graphPathCommand = Command.make(
  "path",
  { from: Argument.String("from"), to: Argument.String("to"), ...graphFlags },
  (flags) => runGraph("path", flags)
).pipe(Command.withDescription("Shortest path between two node references, either direction"))
const graphClosureCommand = Command.make(
  "closure",
  { program: Argument.String("program"), ...graphFlags },
  (flags) => runGraph("closure", flags)
).pipe(Command.withDescription("A program's dependency closure as the analyst sees it"))
const graphStatsCommand = Command.make("stats", graphFlags, (flags) =>
  runGraph("stats", flags)
).pipe(Command.withDescription("Nodes, edges, mechanisms, origins and unresolved items by kind"))
const graphProbeCommand = Command.make("probe", graphFlags, (flags) =>
  runGraph("probe", flags)
).pipe(Command.withDescription("Evaluate the pack's '## Probe:' flows"))

const graphCommand = Command.make("graph", {}, () =>
  Console.log("llm4ts graph <build|query|path|closure|stats|probe> --repo <legacy> [--pack <name>]")
).pipe(
  Command.withDescription("The legacy estate's code graph (ADR 0030): build it, query it, draw it"),
  Command.withSubcommands([
    graphBuildCommand,
    graphQueryCommand,
    graphPathCommand,
    graphClosureCommand,
    graphStatsCommand,
    graphProbeCommand
  ])
)

export interface GeminiBridgeFlags {
  readonly port: Option.Option<number>
  readonly mode: Option.Option<string>
  readonly model: Option.Option<string>
  readonly token: Option.Option<string>
}

/** The `gemini-bridge` flags as program options; every rejection is a usage error. */
export const geminiBridgeOptionsFrom = (
  flags: GeminiBridgeFlags,
  environment: Readonly<Record<string, string | undefined>> = process.env
): Effect.Effect<GeminiBridgeOptions, ShellUsageError> =>
  Effect.gen(function* () {
    const port = Option.getOrElse(flags.port, () => Number(geminiBridgePort(environment)))
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return yield* new ShellUsageError({ message: "--port must be a port number (1-65535)" })
    }
    const mode = Option.getOrElse(flags.mode, () => "model")
      .trim()
      .toLowerCase()
    if (mode !== "model" && mode !== "acp") {
      return yield* new ShellUsageError({
        message: `--mode is "${mode}"; use model (OpenAI chat completions) or acp (Anthropic Messages)`
      })
    }
    const token =
      Option.getOrUndefined(flags.token) ?? settingValue("LLM4TS_GEMINI_BRIDGE_TOKEN", environment)
    return {
      port,
      mode,
      ...(Option.isSome(flags.model) ? { model: flags.model.value } : {}),
      ...(token === undefined || token.length === 0 ? {} : { token })
    }
  })

const geminiBridgeCommand = Command.make(
  "gemini-bridge",
  {
    port: Flag.Int("port").pipe(
      Flag.optional,
      Flag.withDescription("Port on 127.0.0.1 (default LLM4TS_GEMINI_BRIDGE_PORT, else 8731)")
    ),
    mode: Flag.String("mode").pipe(
      Flag.optional,
      Flag.withDescription(
        "model: OpenAI chat completions, Gemini as a plain model (default, ADR 0037); acp: Anthropic Messages over a Gemini agent (ADR 0016)"
      )
    ),
    model: Flag.String("model").pipe(
      Flag.optional,
      Flag.withDescription("Gemini model for every request (default: the one the client names)")
    ),
    token: Flag.String("token").pipe(
      Flag.optional,
      Flag.withDescription(
        "Token every request must carry, used as pi's apiKey (model mode; default LLM4TS_GEMINI_BRIDGE_TOKEN, else none)"
      )
    )
  },
  (flags) =>
    Effect.gen(function* () {
      const options = yield* geminiBridgeOptionsFrom(flags, yield* verbEnvironment(process.cwd()))
      yield* makeGeminiBridgeProgram(options, {
        executor: nodeProcessExecutor,
        temporaryFiles: nodeTemporaryFiles,
        log: (line) => Console.log(line),
        until: () => Effect.never
      })
    })
).pipe(
  Command.withDescription(
    "Serve the Gemini CLI subscription to pi on 127.0.0.1 until Ctrl-C (OpenAI-compatible by default)"
  )
)

const mcpCommand = Command.make(
  "mcp",
  {
    stdio: Flag.Boolean("stdio").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Speak MCP on stdin/stdout (the default transport)")
    ),
    http: Flag.Boolean("http").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Serve MCP over HTTP at /mcp; needs a bearer token from LLM4TS_MCP_TOKEN or --token-file"
      )
    ),
    host: Flag.String("host").pipe(
      Flag.optional,
      Flag.withDescription("HTTP host to bind (default 127.0.0.1)")
    ),
    port: Flag.Int("port").pipe(Flag.optional, Flag.withDescription("HTTP port (default 4321)")),
    tokenFile: Flag.String("token-file").pipe(
      Flag.optional,
      Flag.withDescription("File holding the HTTP bearer token (when LLM4TS_MCP_TOKEN is unset)")
    ),
    repo: Flag.String("repo").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "Repository to serve, repeatable (default: the repos in ~/.config/llm4ts/mcp.json)"
      )
    ),
    allowRun: Flag.Boolean("allow-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Offer the tools that start, stop and resume flows")
    ),
    allowApprove: Flag.Boolean("allow-approve").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Offer the approve tool, which ticks a retro report's approval marker")
    ),
    parallelRuns: Flag.Int("parallel-runs").pipe(
      Flag.optional,
      Flag.withDescription(
        "Flows that write a checkout and may run at once per repository (default 1)"
      )
    )
  },
  (flags) =>
    Effect.gen(function* () {
      const config = yield* mcpOptionsFrom(flags, process.env, process.cwd(), nodeRead)
      // SIGINT/SIGTERM interrupt the server; runMcp then stops the flows it started.
      yield* runMcp(
        config,
        nodeOperatorRuntime(config, (cwd) => shellTierPaths({ cwd })),
        process
      )
    })
).pipe(
  Command.withDescription(
    "Serve llm4ts to an MCP client (Grok Bot, Claude Code, Cursor): status, diagnosis and, when allowed, runs (ADR 0041)"
  )
)

const chatCommand = Command.make(
  "chat",
  {
    space: Flag.String("space").pipe(
      Flag.optional,
      Flag.withDescription("The Chat space, spaces/AAAA… or its id (default LLM4TS_CHAT_SPACE)")
    ),
    trigger: Flag.String("trigger").pipe(
      Flag.optional,
      Flag.withDescription(
        "The word a request starts with (default LLM4TS_CHAT_TRIGGER, else /bot)"
      )
    ),
    marker: Flag.String("marker").pipe(
      Flag.optional,
      Flag.withDescription("What every message the Chief posts starts with (default 🌙 chief:)")
    ),
    allow: Flag.String("allow").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "A user id (users/…) who may ask besides you, repeatable; --observe prints senders' ids"
      )
    ),
    flows: Flag.String("flows").pipe(
      Flag.optional,
      Flag.withDescription("Flows the Chief may start, comma-separated (default implement)")
    ),
    interval: Flag.Int("interval").pipe(
      Flag.optional,
      Flag.withDescription("Seconds between looks at the space (default 5)")
    ),
    observe: Flag.Boolean("observe").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Read and decide, but post nothing and start nothing; print instead")
    )
  },
  (flags) =>
    Effect.gen(function* () {
      const cwd = process.cwd()
      const settings = yield* verbEnvironment(cwd)
      const options = yield* chatOptionsFrom(flags, settings)
      // SIGINT/SIGTERM end the loop; closing its scope stops the runs it started.
      yield* runChatUntilSignal(
        nodeChatDeps(options, cwd, shellTierPaths({ cwd }), settings),
        process
      )
    })
).pipe(
  Command.withDescription(
    "Bind this repository to a Google Chat space: a Chief of Staff answers /bot, starts flows and posts progress"
  )
)

/** Starts the built-in `unit` flow in `repo`, as `llm4ts run unit` would, and answers its exit code. */
const launchUnit: UnitLaunch<FileSystem> = (repo, flowArgs) =>
  Effect.gen(function* () {
    const flowPath = yield* resolveFlow("unit", shellTierPaths())
    const plan = yield* prepareLaunch({
      repo,
      flow: flowNameOf(flowPath),
      base: process.env,
      flags: [],
      ...launchDeps
    })
    yield* Effect.forEach(plan.notices, (notice) => Console.error(notice), { discard: true })
    return yield* launchFlow({ flowPath, taskArgs: flowArgs, environment: plan.environment })
  })

/** `llm4ts unit …` with its own exit codes (ADR 0066); see `runShellCommand`. */
const unitVerb = (argv: ReadonlyArray<string>): Effect.Effect<void, never, FileSystem> =>
  runUnitVerb(argv, launchUnit, {
    error: (line) => Console.error(line),
    log: (line) => Console.log(line),
    exit: (code) =>
      Effect.sync(() => {
        process.exitCode = code
      }),
    environment: process.env,
    cwd: process.cwd()
  })

// Declared for `--help` and the command list; `runShellCommand` runs the verb
// on its raw arguments, so a malformed call exits 4, never the question's 2.
const unitCommand = Command.make(
  "unit",
  {
    brief: Flag.String("brief").pipe(
      Flag.optional,
      Flag.withDescription(
        "The unit's brief: a JSON file with kind (code, fix, review, explore), id and its kind's fields"
      )
    ),
    answer: Flag.String("answer").pipe(
      Flag.optional,
      Flag.withDescription("A file answering the question the unit asked; run with the same brief")
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print the result as JSON on stdout (progress goes to stderr)")
    ),
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription("The checkout to run in (defaults to the current directory)")
    ),
    drop: Flag.String("drop").pipe(
      Flag.optional,
      Flag.withDescription(
        "Forget the unit with this id: removes .llm4ts/units/<id>/ and nothing else"
      )
    )
  },
  (config) =>
    unitVerb([
      ...(config.brief._tag === "Some" ? ["--brief", config.brief.value] : []),
      ...(config.answer._tag === "Some" ? ["--answer", config.answer.value] : []),
      ...(config.json ? ["--json"] : []),
      ...(config.repo._tag === "Some" ? ["--repo", config.repo.value] : []),
      ...(config.drop._tag === "Some" ? ["--drop", config.drop.value] : [])
    ])
).pipe(
  Command.withDescription(
    "Run one unit for an outer harness on a typed brief (ADR 0066): exit 0 accepted, pass or answered, 1 a review's fail, 2 question, 3 failed, 4 no verdict"
  )
)

const doctorCommand = Command.make(
  "doctor",
  {
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription(
        "Repository whose .llm4ts/config.env applies (defaults to the current directory)"
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const view = yield* configView(
        {
          ...launchDeps,
          executor: nodeProcessExecutor,
          environment: process.env,
          cwd: process.cwd()
        },
        repoOr(config.repo)
      )
      const report = yield* makeDoctorProgram(
        undefined,
        resolvedEnvironment(view.loaded.resolution, process.env)
      )
      yield* Console.log(`${report.trimEnd()}\n\n${renderDoctorConfig(view)}`)
    })
).pipe(Command.withDescription("Report available connectors and credentials"))

export const shellCommand = Command.make("llm4ts", {}, () =>
  Effect.gen(function* () {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      return yield* new ShellUsageError({
        message: "no command given and no interactive terminal; try `llm4ts --help`"
      })
    }
    yield* mainMenu(shellTierPaths())
  })
).pipe(
  Command.withDescription(
    "Interactive shell and CLI for llm4ts flows: discover, inspect, and run them."
  ),
  Command.withSubcommands([
    runCommand,
    listCommand,
    kitsCommand,
    viewCommand,
    askCommand,
    refineCommand,
    costsCommand,
    watchCommand,
    profileCommand,
    graphCommand,
    rosterCommand,
    inboxCommand,
    geminiBridgeCommand,
    mcpCommand,
    chatCommand,
    toolCommand,
    configCommand,
    unitCommand,
    setupCommand,
    doctorCommand
  ])
)

const asksForHelp = (argv: ReadonlyArray<string>): boolean =>
  argv.includes("--help") || argv.includes("-h")

export const runShellCommand = (
  argv: ReadonlyArray<string>
): Effect.Effect<void, unknown, Command.Environment> =>
  // `unit` keeps its own exit codes (ADR 0066): parsed here, not by the
  // command parser, whose usage errors exit 2, the code of a question.
  argv[0] === "unit" && !asksForHelp(argv)
    ? unitVerb(argv.slice(1))
    : // `tool run <name> --flag value …` carries the tool's own options, which the
      // declared parser would reject; it is routed on the raw arguments (ADR 0048).
      argv[0] === "tool" && argv[1] === "run" && argv[2] !== undefined && !argv[2].startsWith("-")
      ? runToolRun(argv[2], argv.slice(3))
      : // `llm4ts tool <name> …` is `run` left out, the form the brief quotes.
        argv[0] === "tool" &&
          argv[1] !== undefined &&
          !argv[1].startsWith("-") &&
          !["list", "describe", "run"].includes(argv[1])
        ? runToolRun(argv[1], argv.slice(2))
        : Command.runWith(shellCommand, { version: packageVersion })(argv)
