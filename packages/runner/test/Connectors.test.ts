import { assert, describe, it } from "@effect/vitest"
import * as Duration from "effect/Duration"
import * as Redacted from "effect/Redacted"
import { ApiConnectorConfig, CliConnectorConfig } from "@llm4ts/core/ConnectorConfig"
import { ConnectorIds, coderNames } from "@llm4ts/core/Models"
import { readSetting } from "@llm4ts/flow/Settings"
import * as Result from "effect/Result"
import * as Effect from "effect/Effect"
import {
  anthropic,
  apiConnectorFromEnvironment,
  asReadOnly,
  asToolless,
  antigravity,
  claude,
  coderFor,
  coderFromEnvironment,
  coderIds,
  codex,
  cursor,
  enrichApiConnector,
  gemini,
  geminiApi,
  grok,
  lmStudio,
  mock,
  ollama,
  omp,
  openAI,
  opencode,
  pi,
  prepareConnector,
  readOnlySeatProblem,
  reasonerFromEnvironment,
  seatsFromEnvironment,
  withEnvironment,
  withModel,
  withTimeoutSeconds,
  withTurnLimit
} from "@llm4ts/runner/Connectors"

describe("runner connector presets", () => {
  it("targets edit-capable defaults", () => {
    assert.strictEqual(claude.connectorId.value, "claude-cli")
    assert.deepStrictEqual(claude.flags, {
      "permission-mode": "acceptEdits"
    })
    assert.deepStrictEqual(codex.flags, {
      sandbox: "workspace-write"
    })
    assert.strictEqual(gemini.connectorId.value, "gemini-cli")
    assert.strictEqual(pi.connectorId.value, "pi")
    assert.strictEqual(omp.connectorId.value, "omp")
    // No mode: `accept-edits` denies a headless agy its shell commands.
    assert.deepStrictEqual(antigravity.flags, {})
    assert.strictEqual(grok.connectorId.value, "grok")
    assert.strictEqual(cursor.connectorId.value, "cursor")
    assert.strictEqual(opencode.connectorId.value, "opencode")
  })

  it("provides a local LM Studio reasoning seat", () => {
    assert.strictEqual(lmStudio.connectorId.value, "lm-studio")
    assert.strictEqual(lmStudio.baseUrl, "http://localhost:1234/v1")
  })

  it("provides API presets for every live HTTP family", () => {
    assert.strictEqual(openAI.connectorId.value, "openai")
    assert.strictEqual(anthropic.connectorId.value, "anthropic")
    assert.strictEqual(geminiApi.connectorId.value, "gemini-api")
    assert.strictEqual(ollama.connectorId.value, "ollama")
    assert.strictEqual(mock.connectorId.value, "mock")
  })

  it("composes model and turn-limit transforms immutably", () => {
    const configured = withTurnLimit(withModel(gemini, "gemini-2.5-pro"), 40)

    assert.strictEqual(configured.model, "gemini-2.5-pro")
    assert.strictEqual(configured.turnLimit, 40)
    assert.strictEqual(gemini.model, undefined)
    assert.strictEqual(gemini.turnLimit, undefined)
    assert.strictEqual(withModel(openAI, "gpt-test").model, "gpt-test")
    assert.strictEqual(withTimeoutSeconds(openAI, 600).timeout.pipe(Duration.toSeconds), 600)
  })

  it("merges CLI environment and derives a read-only seat immutably", () => {
    const local = withEnvironment(claude, {
      ANTHROPIC_BASE_URL: "http://localhost:1234",
      ANTHROPIC_AUTH_TOKEN: "lmstudio"
    })

    assert.strictEqual(local.envVars.ANTHROPIC_BASE_URL, "http://localhost:1234")
    assert.isTrue(asReadOnly(local).readOnly)
    assert.deepStrictEqual(claude.envVars, {})
  })

  it("derives a toolless seat as read-only and toolless, immutably", () => {
    const toolless = asToolless(claude)

    assert.isTrue(toolless.readOnly)
    assert.isTrue(toolless.noTools)
    assert.isFalse(claude.readOnly)
    assert.isFalse(claude.noTools)
  })

  it("a read-only seat is a problem unless its harness enforces read-only", () => {
    assert.isUndefined(readOnlySeatProblem(asToolless(claude)))
    const problem = readOnlySeatProblem(asToolless(antigravity))
    assert.isDefined(problem)
    assert.include(problem ?? "", ConnectorIds.AntigravityCli.value)
    assert.include(problem ?? "", "advisory")
  })

  // readOnlySeatProblem resolves a connector with Effect.runSync, which holds
  // only while every connector factory is synchronous (review F13): a factory
  // that turns async fails here rather than in a run.
  it("every coder preset resolves synchronously for the read-only check", () => {
    for (const name of coderIds) {
      const preset = coderFor(name)
      assert.isDefined(preset, name)
      if (preset === undefined) continue
      const problem = readOnlySeatProblem(asReadOnly(preset))
      assert.notInclude(problem ?? "", "cannot be resolved", name)
    }
  })

  it("enriches API defaults and credentials without replacing explicit values", () => {
    const enriched = enrichApiConnector(openAI, {
      OPENAI_API_KEY: "secret"
    })
    const explicit = enrichApiConnector(
      ApiConnectorConfig.make({
        connectorId: ConnectorIds.OpenAI,
        baseUrl: "https://proxy.example/v1",
        apiKey: Redacted.make("explicit")
      }),
      { OPENAI_API_KEY: "ignored" }
    )

    assert.strictEqual(enriched.baseUrl, "https://api.openai.com/v1")
    assert.strictEqual(
      enriched.apiKey === undefined ? undefined : Redacted.value(enriched.apiKey),
      "secret"
    )
    assert.strictEqual(explicit.baseUrl, "https://proxy.example/v1")
    assert.strictEqual(
      explicit.apiKey === undefined ? undefined : Redacted.value(explicit.apiKey),
      "explicit"
    )
  })

  it("roots CLI configurations in the target repository", () => {
    const prepared = prepareConnector(codex, "/work/repo", {})
    assert.isTrue(prepared instanceof CliConnectorConfig)
    assert.strictEqual(
      prepared instanceof CliConnectorConfig ? prepared.workingDir : undefined,
      "/work/repo"
    )
  })

  it("denies every CLI seat the run state unless the seat or the run says otherwise", () => {
    const denied = (config: ReturnType<typeof prepareConnector>) =>
      config instanceof CliConnectorConfig ? config.deniedPaths : undefined
    assert.deepStrictEqual(denied(prepareConnector(codex, "/work/repo", {})), [".llm4ts/**"])
    assert.deepStrictEqual(
      denied(
        prepareConnector(
          CliConnectorConfig.make({ ...codex, deniedPaths: ["secrets/**"] }),
          "/work/repo",
          {}
        )
      ),
      ["secrets/**"]
    )
    assert.deepStrictEqual(denied(prepareConnector(codex, "/work/repo", {}, [])), [])
  })

  it("starts every CLI seat of a unit's run with LLM4TS_UNIT, beside the seat's own variables", () => {
    const variables = (config: ReturnType<typeof prepareConnector>) =>
      config instanceof CliConnectorConfig ? config.envVars : undefined
    const seat = withEnvironment(codex, { CODEX_HOME: "/h" })
    assert.deepStrictEqual(
      variables(prepareConnector(seat, "/work/repo", { LLM4TS_UNIT: "multiply" })),
      { CODEX_HOME: "/h", LLM4TS_UNIT: "multiply" }
    )
    assert.deepStrictEqual(variables(prepareConnector(seat, "/work/repo", {})), {
      CODEX_HOME: "/h"
    })
  })

  it.effect("selects from LLM4TS_CODER, ignores the legacy name, and defaults to Claude", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* coderFromEnvironment({}), claude)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "codex" }), codex)
      assert.strictEqual(
        yield* coderFromEnvironment({ LLM4TS_CODER: "pi", LLM4ZIO_CODER: "codex" }),
        pi
      )
      // 2.0: the llm4zio-era name is no longer read — the default wins.
      assert.strictEqual(yield* coderFromEnvironment({ LLM4ZIO_CODER: "codex" }), claude)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "gemini" }), gemini)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "omp" }), omp)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "agy" }), antigravity)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "grok" }), grok)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "cursor" }), cursor)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "opencode" }), opencode)
      assert.strictEqual(yield* coderFromEnvironment({}, pi), pi)
    })
  )

  it.effect("answers to a connector's own id, not only its short name", () =>
    Effect.gen(function* () {
      // `gemini-cli` is what llm4ts calls this connector everywhere it prints
      // one — events, traces, errors. Accepting only `gemini` meant an
      // operator who wrote the name they had seen got claude instead, with
      // nothing said about it.
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "gemini-cli" }), gemini)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "claude-cli" }), claude)
      assert.strictEqual(
        yield* coderFromEnvironment({ LLM4TS_CODER: "antigravity-cli" }),
        antigravity
      )
      // Whitespace and casing are an operator's, not an identity.
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: " Gemini-CLI " }), gemini)
      assert.include(coderIds, "gemini-cli")
      assert.include(coderIds, "gemini")
    })
  )

  it.effect("reads the reasoning seat alone, defaulting to Claude and refusing unknown names", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* reasonerFromEnvironment({}), claude)
      assert.strictEqual(yield* reasonerFromEnvironment({ LLM4TS_REASONER: "gemini" }), gemini)
      assert.strictEqual(yield* reasonerFromEnvironment({ LLM4TS_CODER: "codex" }), claude)
      const bad = yield* Effect.flip(reasonerFromEnvironment({ LLM4TS_REASONER: "nope" }))
      assert.include(bad.message, "unknown LLM4TS_REASONER")
    })
  )

  it.effect("refuses an unknown coder instead of running a different one", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* coderFromEnvironment({}), claude)
      assert.strictEqual(yield* coderFromEnvironment({ LLM4TS_CODER: "gemini-cli" }), gemini)

      const usage = yield* Effect.flip(coderFromEnvironment({ LLM4TS_CODER: "gemni" }))

      assert.include(usage.message, "gemni")
      // The message names what would have worked.
      assert.include(usage.message, "gemini-cli")
    })
  )

  it.effect("reads both seats through every name and alias the connector table holds", () =>
    Effect.gen(function* () {
      for (const name of coderNames) {
        const seats = yield* seatsFromEnvironment({}, { LLM4TS_CODER: name, LLM4TS_REASONER: name })
        assert.strictEqual(seats.coder, coderFor(name), name)
        assert.strictEqual(seats.reasoning, coderFor(name), name)
      }
      const mixed = yield* seatsFromEnvironment(
        {},
        { LLM4TS_CODER: " Gemini-CLI ", LLM4TS_REASONER: "\tCODEX\n" }
      )
      assert.strictEqual(mixed.coder, gemini)
      assert.strictEqual(mixed.reasoning, codex)
    })
  )

  it.effect("falls back to the flow's defaults for an unset or blank seat", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* seatsFromEnvironment({}, {}), {
        coder: claude,
        reasoning: claude
      })
      assert.deepStrictEqual(yield* seatsFromEnvironment({ coder: pi }, {}), {
        coder: pi,
        reasoning: pi
      })
      assert.deepStrictEqual(yield* seatsFromEnvironment({ reasoner: gemini }, {}), {
        coder: claude,
        reasoning: gemini
      })
      assert.deepStrictEqual(
        yield* seatsFromEnvironment(
          { coder: pi, reasoner: claude },
          { LLM4TS_CODER: "  ", LLM4TS_REASONER: "" }
        ),
        { coder: pi, reasoning: claude }
      )
      // Unnamed, the reasoner follows the coder asked for; named, it does not.
      assert.strictEqual(
        (yield* seatsFromEnvironment({}, { LLM4TS_CODER: "codex" })).reasoning,
        codex
      )
      assert.strictEqual(
        (yield* seatsFromEnvironment({ reasoner: claude }, { LLM4TS_CODER: "codex" })).reasoning,
        claude
      )
      assert.deepStrictEqual(
        yield* seatsFromEnvironment({ coder: pi }, { LLM4TS_REASONER: "grok" }),
        { coder: pi, reasoning: grok }
      )
    })
  )

  it.effect("refuses an unknown name for either seat, with the names it reads", () =>
    Effect.gen(function* () {
      const expected =
        "agy|antigravity|antigravity-cli|claude|claude-cli|codex|cursor|gemini|gemini-cli|grok|omp|opencode|pi"
      for (const variable of ["LLM4TS_CODER", "LLM4TS_REASONER"]) {
        const usage = yield* Effect.flip(
          seatsFromEnvironment({ coder: pi, reasoner: claude }, { [variable]: " Codx " })
        )
        assert.strictEqual(usage._tag, "ScriptUsage")
        assert.strictEqual(usage.message, `unknown ${variable} 'Codx'; expected ${expected}`)
      }
    })
  )

  it("the registry reads exactly the names the seat reader does", () => {
    const written = [...coderNames, " Claude ", "GEMINI-CLI", "codx", "mock", "claude code"]
    for (const setting of ["LLM4TS_CODER", "LLM4TS_REASONER"] as const) {
      for (const name of written) {
        assert.strictEqual(
          Result.isSuccess(readSetting(setting, name)),
          coderFor(name) !== undefined,
          `${setting}=${name}`
        )
      }
      assert.isTrue(Result.isFailure(readSetting(setting, "nope")))
    }
  })

  it("keeps the coder list free of drift", () => {
    // The ids come from the presets themselves, so a connector renamed in
    // Models.ts cannot leave a stale alias behind here.
    assert.strictEqual(coderFor("codex")?.connectorId.value, "codex")
    assert.strictEqual(coderFor("opencode")?.connectorId.value, "opencode")
  })
})

describe("api connector from environment", () => {
  it.effect("defaults to the mock connector with zero configuration", () =>
    Effect.gen(function* () {
      const config = yield* apiConnectorFromEnvironment({})
      assert.strictEqual(config.connectorId.value, "mock")
    })
  )

  it.effect("selects the provider and applies the model", () =>
    Effect.gen(function* () {
      const config = yield* apiConnectorFromEnvironment({
        LLM4TS_PROVIDER: "anthropic",
        LLM4TS_MODEL: "claude-sonnet-4-5"
      })
      assert.strictEqual(config.connectorId.value, "anthropic")
      assert.strictEqual(config.model, "claude-sonnet-4-5")
    })
  )

  it.effect("fails with guidance for unknown providers and missing models", () =>
    Effect.gen(function* () {
      const unknown = yield* Effect.flip(apiConnectorFromEnvironment({ LLM4TS_PROVIDER: "nope" }))
      assert.strictEqual(unknown._tag, "ScriptUsage")
      assert.include(unknown.message, "mock|openai|anthropic|gemini|lm-studio|ollama")
      const missingModel = yield* Effect.flip(
        apiConnectorFromEnvironment({ LLM4TS_PROVIDER: "openai" })
      )
      assert.strictEqual(missingModel._tag, "ScriptUsage")
      assert.include(missingModel.message, "LLM4TS_MODEL is required")
    })
  )
})
