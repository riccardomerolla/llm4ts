import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { ApiConnectorConfig, CliConnectorConfig } from "@llm4ts/core/ConnectorConfig"
import { makeHttpClient } from "@llm4ts/core/HttpClient"
import { ConnectorId, ConnectorIds } from "@llm4ts/core/Models"
import { ProcessResult, makeProcessExecutor } from "@llm4ts/core/ProcessExecutor"
import { makeFakeTemporaryFiles } from "@llm4ts/core/TemporaryFiles"
import { createConnectorRegistry } from "@llm4ts/core/providers/ConnectorFactories"
import type { GeminiCliExecutorShape } from "@llm4ts/core/providers/GeminiCliProvider"

const geminiCli: GeminiCliExecutorShape = {
  checkGeminiInstalled: Effect.succeed("0.47.0"),
  runGeminiProcess: () => Effect.succeed('{"response":"ok"}'),
  runGeminiProcessStream: () => Stream.empty
}

describe("ConnectorFactories", () => {
  it.effect("registers every source connector and keeps opencode bound to CLI", () =>
    Effect.gen(function* () {
      const temporary = yield* makeFakeTemporaryFiles()
      const registry = createConnectorRegistry({
        http: makeHttpClient({
          postJson: () => Effect.succeed("{}")
        }),
        process: makeProcessExecutor({
          run: () => Effect.succeed(ProcessResult.make({ stdout: ["ok"], exitCode: 0 })),
          runStreaming: () => Stream.empty
        }),
        temporaryFiles: temporary.temporaryFiles,
        geminiCli
      })

      const ids = yield* registry.available
      const opencode = yield* registry.resolveCli(
        CliConnectorConfig.make({
          connectorId: ConnectorIds.OpenCode
        })
      )
      const mock = yield* registry.resolveApi(
        ApiConnectorConfig.make({
          connectorId: ConnectorIds.Mock,
          model: "mock"
        })
      )

      assert.strictEqual(ids.length, 16)
      assert.deepStrictEqual(
        new Set(ids.map((id) => id.value)),
        new Set([
          "openai",
          "anthropic",
          "gemini-api",
          "lm-studio",
          "ollama",
          "mlx-lm",
          "claude-cli",
          "opencode",
          "gemini-cli",
          "codex",
          "pi",
          "omp",
          "antigravity-cli",
          "grok",
          "cursor",
          "mock"
        ])
      )
      assert.strictEqual(opencode.kind, "Cli")
      assert.strictEqual(mock.kind, "Api")
      const removed = yield* Effect.flip(
        registry.resolveCli(
          CliConnectorConfig.make({ connectorId: new ConnectorId({ value: "copilot" }) })
        )
      )
      assert.strictEqual(removed.message, "Unknown connector: copilot")
    })
  )

  it.effect("declares the source capability matrix", () =>
    Effect.gen(function* () {
      const temporary = yield* makeFakeTemporaryFiles()
      const process = makeProcessExecutor({
        run: () => Effect.succeed(ProcessResult.make({ stdout: [], exitCode: 0 })),
        runStreaming: () => Stream.empty
      })
      const registry = createConnectorRegistry({
        http: makeHttpClient({
          postJson: () => Effect.succeed("{}")
        }),
        process,
        temporaryFiles: temporary.temporaryFiles,
        geminiCli
      })
      const claude = yield* registry.resolveCli(
        CliConnectorConfig.make({ connectorId: ConnectorIds.ClaudeCli })
      )
      const gemini = yield* registry.resolveCli(
        CliConnectorConfig.make({ connectorId: ConnectorIds.GeminiCli })
      )
      const omp = yield* registry.resolveCli(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Omp })
      )
      const antigravity = yield* registry.resolveCli(
        CliConnectorConfig.make({
          connectorId: ConnectorIds.AntigravityCli
        })
      )
      const mock = yield* registry.resolveApi(
        ApiConnectorConfig.make({
          connectorId: ConnectorIds.Mock,
          model: "mock"
        })
      )

      assert.isTrue(claude.capabilities.interactiveSessions)
      assert.isTrue(claude.capabilities.askUser)
      assert.isTrue(claude.capabilities.approval)
      assert.isTrue(claude.capabilities.resumableSessions)
      assert.isTrue(gemini.capabilities.interactiveSessions)
      assert.isFalse(gemini.capabilities.askUser)
      assert.isTrue(antigravity.capabilities.interactiveSessions)
      assert.isFalse(antigravity.capabilities.approval)
      assert.isTrue(mock.capabilities.streaming)
      assert.isTrue(mock.capabilities.structuredOutput)
      assert.isTrue(mock.capabilities.usageReporting)

      // Read-only enforcement grades (ADR 0010): claude's --tools allowlist
      // is a real removal; antigravity's deny rules were seen to hold on two
      // tools, not on all of them; API providers execute no tools at all.
      assert.strictEqual(claude.capabilities.readOnlyEnforcement, "enforced")
      // Plan mode is a policy-engine deny from gemini 0.37.0; older CLIs refuse the seat.
      assert.strictEqual(gemini.capabilities.readOnlyEnforcement, "enforced")
      assert.isTrue(omp.capabilities.interactiveSessions)
      assert.strictEqual(omp.capabilities.readOnlyEnforcement, "enforced")
      assert.strictEqual(omp.capabilities.effort, "mapped")
      assert.strictEqual(omp.capabilities.isolatedHeadless, "partial")
      assert.strictEqual(antigravity.capabilities.readOnlyEnforcement, "advisory")
      assert.strictEqual(mock.capabilities.readOnlyEnforcement, "enforced")
    })
  )
})
