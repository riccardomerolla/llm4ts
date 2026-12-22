import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
  ConnectorId,
  ConnectorIds,
  Effort,
  LlmConfig,
  connectorProvider,
  type CliConnectorName,
  type ConnectorName,
  type LlmProvider
} from "./Models.ts"

export class DockerSandbox extends Schema.TaggedClass<DockerSandbox>()("Docker", {
  image: Schema.String,
  mount: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(true))),
  network: Schema.optionalKey(Schema.String)
}) {}

export class PodmanSandbox extends Schema.TaggedClass<PodmanSandbox>()("Podman", {}) {}
export class SeatbeltMacOsSandbox extends Schema.TaggedClass<SeatbeltMacOsSandbox>()(
  "SeatbeltMacOS",
  {}
) {}
export class RunscSandbox extends Schema.TaggedClass<RunscSandbox>()("Runsc", {}) {}
export class LxcSandbox extends Schema.TaggedClass<LxcSandbox>()("Lxc", {}) {}

export const CliSandbox = Schema.Union([
  DockerSandbox,
  PodmanSandbox,
  SeatbeltMacOsSandbox,
  RunscSandbox,
  LxcSandbox
])
export type CliSandbox = typeof CliSandbox.Type

const emptyStringRecord: Readonly<Record<string, string>> = Object.freeze({})

export class ApiConnectorConfig extends Schema.TaggedClass<ApiConnectorConfig>()(
  "ApiConnectorConfig",
  {
    connectorId: ConnectorId,
    model: Schema.optionalKey(Schema.String),
    baseUrl: Schema.optionalKey(Schema.String),
    apiKey: Schema.optionalKey(
      Schema.Redacted(Schema.String, {
        disallowJsonEncode: true
      })
    ),
    timeout: Schema.Duration.pipe(
      Schema.withConstructorDefault(Effect.succeed(Duration.seconds(300)))
    ),
    maxRetries: Schema.Int.pipe(Schema.withConstructorDefault(Effect.succeed(3))),
    requestsPerMinute: Schema.Int.pipe(Schema.withConstructorDefault(Effect.succeed(60))),
    burstSize: Schema.Int.pipe(Schema.withConstructorDefault(Effect.succeed(10))),
    acquireTimeout: Schema.Duration.pipe(
      Schema.withConstructorDefault(Effect.succeed(Duration.seconds(30)))
    ),
    temperature: Schema.optionalKey(Schema.Number),
    maxTokens: Schema.optionalKey(Schema.Int),
    /** Reasoning effort to ask of the backend (ADR 0029); absent keeps its default. */
    effort: Schema.optionalKey(Effort),
    /** Prompt-cache markers where the provider has them (Anthropic); default on. */
    promptCache: Schema.optionalKey(Schema.Boolean)
  }
) {}

export class CliConnectorConfig extends Schema.TaggedClass<CliConnectorConfig>()(
  "CliConnectorConfig",
  {
    connectorId: ConnectorId,
    model: Schema.optionalKey(Schema.String),
    timeout: Schema.Duration.pipe(
      Schema.withConstructorDefault(Effect.succeed(Duration.seconds(300)))
    ),
    maxRetries: Schema.Int.pipe(Schema.withConstructorDefault(Effect.succeed(3))),
    flags: Schema.Record(Schema.String, Schema.String).pipe(
      Schema.withConstructorDefault(Effect.succeed(emptyStringRecord))
    ),
    sandbox: Schema.optionalKey(CliSandbox),
    turnLimit: Schema.optionalKey(Schema.Int),
    envVars: Schema.Record(Schema.String, Schema.String).pipe(
      Schema.withConstructorDefault(Effect.succeed(emptyStringRecord))
    ),
    workingDir: Schema.optionalKey(Schema.String),
    readOnly: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
    // Stronger than `readOnly` ("no writes, tools still allowed"): this
    // connector must never be offered any tool at all, not even a read
    // one — for a seat driven only through `complete()`/`completeStream()`
    // (structured/reasoning calls), which has no tool-loop continuation, so
    // a model that reaches for a tool mid-turn resolves with no text
    // instead of an error. Connector families that don't build a
    // `noTools`-aware argv (PiConnector and OmpConnector today) ignore this field
    // and fall back to their `readOnly` behavior.
    noTools: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
    /** Reasoning effort to ask of the harness (ADR 0029); absent keeps its default. */
    effort: Schema.optionalKey(Effort),
    /**
     * Run the harness without the target repository's own hooks, MCP
     * servers, settings, extensions and instruction files (ADR 0029). How
     * completely a connector honours it is `capabilities.isolatedHeadless`.
     */
    isolated: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
    /**
     * Globs, relative to the working directory, the harness must neither
     * read, modify nor delete (`.llm4ts/**` by default: the run's own
     * state). How a connector honours them is `capabilities.pathDeny`;
     * absent, the runner supplies its default, and an empty list denies
     * nothing.
     */
    deniedPaths: Schema.optionalKey(Schema.Array(Schema.String))
  }
) {}

export const ConnectorConfig = Schema.Union([ApiConnectorConfig, CliConnectorConfig])
export type ConnectorConfig = typeof ConnectorConfig.Type

/** The config class the connector named `K` takes, by its kind in `connectorTable`. */
export type ConnectorConfigOf<K extends ConnectorName> = K extends CliConnectorName
  ? CliConnectorConfig
  : ApiConnectorConfig

// The provider the connector's row serves. An id with none (one the table
// does not name, or a CLI row such as opencode) reads as OpenAI, the wire
// most servers speak; the registry never builds an API connector for a CLI id.
const providerForConnector = (connectorId: ConnectorId): LlmProvider =>
  connectorProvider(connectorId) ?? "OpenAI"

export const toLlmConfig = (config: ApiConnectorConfig): LlmConfig =>
  new LlmConfig({
    provider: providerForConnector(config.connectorId),
    model: config.model ?? "",
    timeout: config.timeout,
    maxRetries: config.maxRetries,
    requestsPerMinute: config.requestsPerMinute,
    burstSize: config.burstSize,
    acquireTimeout: config.acquireTimeout,
    ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
    ...(config.effort === undefined ? {} : { effort: config.effort }),
    ...(config.promptCache === undefined ? {} : { promptCache: config.promptCache })
  })

const emptyConnectors: ReadonlyArray<ConnectorConfig> = Object.freeze([])

export class FallbackChain extends Schema.Class<FallbackChain>("FallbackChain")({
  connectors: Schema.Array(ConnectorConfig).pipe(
    Schema.withConstructorDefault(Effect.succeed(emptyConnectors))
  )
}) {
  get isEmpty(): boolean {
    return this.connectors.length === 0
  }

  get nonEmpty(): boolean {
    return this.connectors.length > 0
  }
}

export const emptyFallbackChain = new FallbackChain()

export const defaultCliConnectorConfigs = Object.freeze({
  Claude: new CliConnectorConfig({ connectorId: ConnectorIds.ClaudeCli }),
  Codex: new CliConnectorConfig({ connectorId: ConnectorIds.Codex })
})

export const defaultReasoningConfig = (
  coder: ConnectorConfig,
  explicit?: ConnectorConfig
): ConnectorConfig => {
  if (explicit !== undefined) {
    return explicit
  }
  return coder instanceof CliConnectorConfig
    ? CliConnectorConfig.make({ ...coder, readOnly: true })
    : coder
}
