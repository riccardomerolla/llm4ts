import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { makeCliConnector, type CliConnectorShape } from "../Connector.ts"
import type { CliConnectorConfig } from "../ConnectorConfig.ts"
import { ProviderError } from "../Errors.ts"
import { ConnectorCapabilities, ConnectorIds, type LlmChunk, cliExecutable } from "../Models.ts"
import type { ProcessExecutorShape } from "../ProcessExecutor.ts"
import {
  cumulativeUsage,
  effortWord,
  failClassifiedCliError,
  optionalModelArgs,
  sortedFlagArgs
} from "./CliSupport.ts"
import { parsePiAgentStreamLine } from "./PiConnector.ts"

const executable = cliExecutable("Omp")

/**
 * Built-in read-only allowlist for `omp --no-tools --tools ...` (checked on
 * omp 19.8.4): `--no-tools` drops MCP, LSP, extensions, custom tools, memory,
 * and every built-in tool not listed in `--tools`, leaving only these three in
 * the model's advertised tool list (ADR 0010).
 */
export const ompReadOnlyTools = "read,grep,glob"

const withoutToolsFlag = (
  flags: Readonly<Record<string, string>>
): Readonly<Record<string, string>> => {
  const { tools: _dropped, ...rest } = flags
  return rest
}

export const ompExtraArgs = (config: CliConnectorConfig): ReadonlyArray<string> => {
  // In omp, `--no-tools` alone exposes zero tools and loads no MCP, LSP,
  // extensions, custom tools, or memory; combined with `--tools`, it exposes
  // only the named built-in tools. Drop any `tools` flag under `noTools` so
  // toolless reasoning/structured seats stay strictly toolless.
  const effectiveFlags = config.noTools ? withoutToolsFlag(config.flags) : config.flags
  const toolArgs = config.noTools
    ? ["--no-tools"]
    : config.readOnly
      ? ["--no-tools", ...(effectiveFlags.tools === undefined ? ["--tools", ompReadOnlyTools] : [])]
      : []

  return [
    ...optionalModelArgs(config.model),
    ...toolArgs,
    // `--thinking` accepts off, minimal, low, medium, high, xhigh, max, persistent, auto.
    ...(config.effort === undefined ? [] : ["--thinking", effortWord(config.effort)]),
    // Partial isolation (ADR 0029): drops project/user extensions, skills,
    // rules, and context files (AGENTS.md, CLAUDE.md); user settings and MCP
    // config may still load on writing seats.
    ...(config.isolated
      ? ["--no-extensions", "--no-skills", "--no-rules", "--no-context-files"]
      : []),
    ...sortedFlagArgs(effectiveFlags)
  ]
}

export const parseOmpStreamLine = (line: string): ReadonlyArray<LlmChunk> =>
  parsePiAgentStreamLine(line, "omp", "ompError")

export const makeOmpConnector = (
  config: CliConnectorConfig,
  executor: ProcessExecutorShape
): CliConnectorShape => {
  const cwd = config.workingDir ?? "."
  const extraArgs = ompExtraArgs(config)

  const complete = Effect.fn("@llm4ts/core/providers/OmpConnector.complete")(function* (
    prompt: string
  ) {
    const result = yield* executor.runWithStdin(
      [executable, "-p", ...extraArgs],
      cwd,
      config.envVars,
      prompt
    )
    if (result.exitCode !== 0) {
      const detail = [...result.stdout, ...result.stderr].join("\n").trim()
      if (detail.length === 0) {
        return yield* ProviderError.make({ message: `omp exited with code ${result.exitCode}` })
      }
      return yield* failClassifiedCliError("omp", `omp exited with code ${result.exitCode}`, detail)
    }
    return result.stdout.join("\n")
  })

  const completeStream = (prompt: string) =>
    executor
      .runStreamingWithStdin(
        [executable, "-p", "--mode", "json", ...extraArgs],
        cwd,
        config.envVars,
        prompt
      )
      .pipe(
        // A turn that fails before emitting a `message_end` error (refused
        // flag, missing credentials, startup failure) puts the reason on
        // stderr; classify relayed quota errors there just like on the stream.
        Stream.catch((error) =>
          Stream.fromEffect(
            failClassifiedCliError("omp", "omp failed", error.message).pipe(
              Effect.catchTag("ProviderError", () => Effect.fail(error))
            )
          )
        ),
        Stream.flatMap((line) => Stream.fromIterable(parseOmpStreamLine(line))),
        // omp reports usage per assistant message; a turn is all of them.
        cumulativeUsage,
        Stream.mapEffect((chunk) => {
          const message = chunk.metadata.ompError
          return message === undefined
            ? Effect.succeed(chunk)
            : failClassifiedCliError("omp", "omp error", message)
        })
      )

  return makeCliConnector({
    id: ConnectorIds.Omp,
    interactionSupport: "InteractiveStdin",
    // Verified on omp 19.8.4 (RPC `dumpTools` and wire HTTP `tools`):
    // `--no-tools --tools read,grep,glob` removes every write/shell/eval/MCP/
    // extension tool from the advertised tool list, and `--no-tools` leaves `[]`.
    capabilities: ConnectorCapabilities.make({
      interactiveSessions: true,
      readOnlyEnforcement: "enforced",
      effort: "mapped",
      isolatedHeadless: "partial"
    }),
    // `--` ends options (verified on omp 19.8.4): a prompt starting with `-`
    // is a prompt, not a flag. Stdin paths need no separator.
    buildArgv: (prompt, _context) => [executable, "-p", ...extraArgs, "--", prompt],
    buildInteractiveArgv: (_context) => [executable, ...extraArgs],
    complete,
    completeStream,
    versionProbe: {
      executor,
      binary: executable,
      cwd
    }
  })
}
