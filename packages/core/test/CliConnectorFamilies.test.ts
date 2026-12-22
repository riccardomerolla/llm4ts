import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Stream from "effect/Stream"
import { CliContext } from "@llm4ts/core/Connector"
import { CliConnectorConfig } from "@llm4ts/core/ConnectorConfig"
import { ConnectorIds } from "@llm4ts/core/Models"
import { collect } from "@llm4ts/core/Streaming"
import {
  ProcessResult,
  makeFakeProcessExecutor,
  makeProcessExecutor,
  processCommandKey,
  type ProcessExecutorShape
} from "@llm4ts/core/ProcessExecutor"
import {
  cursorAuthProbe,
  cursorExtraArgs,
  makeCursorConnector,
  parseCursorStreamLine
} from "@llm4ts/core/providers/CursorConnector"
import {
  grokCliExtraArgs,
  makeGrokCliConnector,
  parseGrokCliStreamLine
} from "@llm4ts/core/providers/GrokCliConnector"
import {
  makeOpenCodeCliConnector,
  openCodeCliExtraArgs,
  parseOpenCodeCliStreamLine
} from "@llm4ts/core/providers/OpenCodeCliConnector"
import {
  makePiConnector,
  parsePiStreamLine,
  piAuthProbe,
  piExtraArgs,
  piReadOnlyFloor,
  piReadOnlyProblem
} from "@llm4ts/core/providers/PiConnector"

const context = CliContext.make({
  worktreePath: "/workspace",
  repoPath: "/repo"
})

const executorWithStream = (lines: ReadonlyArray<string>): ProcessExecutorShape =>
  makeProcessExecutor({
    run: () => Effect.succeed(ProcessResult.make({ stdout: ["captured"], exitCode: 0 })),
    runStreaming: () => Stream.fromIterable(lines)
  })

describe("PiConnector", () => {
  it("builds model, read-only tool, and deterministic flag arguments", () => {
    const config = CliConnectorConfig.make({
      connectorId: ConnectorIds.Pi,
      model: "lmstudio/foo",
      readOnly: true,
      flags: {
        zeta: "",
        alpha: "one"
      }
    })

    assert.deepStrictEqual(piExtraArgs(config), [
      "--model",
      "lmstudio/foo",
      "--tools",
      "read",
      "--no-mcp",
      "--alpha",
      "one",
      "--zeta"
    ])
  })

  it("maps effort to --thinking and isolation to --no-extensions --no-skills (ADR 0029)", () => {
    const config = CliConnectorConfig.make({
      connectorId: ConnectorIds.Pi,
      effort: "max",
      isolated: true
    })
    assert.deepStrictEqual(piExtraArgs(config), [
      "--thinking",
      "xhigh",
      "--no-extensions",
      "--no-skills"
    ])
  })

  it("disables every tool with --no-tools when noTools is set, even over readOnly", () => {
    const config = CliConnectorConfig.make({
      connectorId: ConnectorIds.Pi,
      readOnly: true,
      noTools: true
    })

    assert.deepStrictEqual(piExtraArgs(config), ["--no-tools"])
  })

  it("maps aborted turns, tool durations, nested calls, retries and compaction (ADR 0033)", () => {
    assert.strictEqual(
      parsePiStreamLine(
        '{"type":"message_end","message":{"role":"assistant","stopReason":"aborted"}}'
      )[0]?.metadata.piError,
      "pi aborted the turn"
    )
    const ended = parsePiStreamLine(
      '{"type":"tool_execution_end","toolCallId":"t1","durationMs":1234,"result":{"content":[{"type":"text","text":"ok"}]}}'
    )[0]?.metadata
    assert.strictEqual(ended?.tool_duration_ms, "1234")
    const nested = parsePiStreamLine(
      '{"type":"tool_execution_start","toolCallId":"t2","parentToolCallId":"t1","toolName":"read","args":{}}'
    )[0]?.metadata
    assert.strictEqual(nested?.parent, "t1")
    assert.deepStrictEqual(
      parsePiStreamLine(
        '{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"errorMessage":"529"}'
      )[0]?.metadata,
      { event: "status", harness: "pi", status: "retrying", phase: "start", status_detail: "529" }
    )
    assert.strictEqual(
      parsePiStreamLine('{"type":"auto_retry_end","success":true}')[0]?.metadata.phase,
      "end"
    )
    assert.strictEqual(
      parsePiStreamLine('{"type":"compaction_start"}')[0]?.metadata.status,
      "compacting"
    )
    assert.strictEqual(parsePiStreamLine('{"type":"compaction_end"}')[0]?.metadata.phase, "end")
  })

  it("keeps the built-in llama.cpp provider when isolation would drop it (pi >= 0.99.0)", () => {
    const local = CliConnectorConfig.make({
      connectorId: ConnectorIds.Pi,
      model: "llama.cpp/qwen3-8b",
      isolated: true
    })
    assert.deepStrictEqual(piExtraArgs(local), [
      "--model",
      "llama.cpp/qwen3-8b",
      "--no-extensions",
      "--no-skills",
      "-e",
      "builtin:llama.cpp"
    ])
    const remote = CliConnectorConfig.make({
      connectorId: ConnectorIds.Pi,
      model: "openai-codex/gpt-5.3-codex",
      isolated: true
    })
    assert.deepStrictEqual(piExtraArgs(remote).slice(-2), ["--no-extensions", "--no-skills"])
  })

  it("ends the options before a positional prompt, so a dash-prefixed prompt is not a flag", () => {
    const connector = makePiConnector(
      CliConnectorConfig.make({ connectorId: ConnectorIds.Pi }),
      executorWithStream([])
    )
    assert.deepStrictEqual(connector.buildArgv("--help me", context), [
      "pi",
      "-p",
      "--",
      "--help me"
    ])
  })

  it("grades a read-only seat enforced only from the first pi whose --tools can drop MCP tools", () => {
    assert.strictEqual(piReadOnlyFloor, "1.0.4")
    assert.isUndefined(piReadOnlyProblem("1.1.0\n"))
    assert.isUndefined(piReadOnlyProblem("1.0.4"))
    assert.include(piReadOnlyProblem("1.0.3") ?? "", "1.0.3")
    assert.include(piReadOnlyProblem("1.0.3") ?? "", "1.0.4")
    assert.include(piReadOnlyProblem("0.73.1") ?? "", "1.0.4")
    assert.include(piReadOnlyProblem("pi: command not found") ?? "", "could not read")
  })

  it.effect("refuses a read-only seat on a pi older than the floor, before any turn", () =>
    Effect.gen(function* () {
      const turns = yield* Ref.make(0)
      const versionAsked = yield* Ref.make(0)
      const piAt = (version: string): ProcessExecutorShape =>
        makeProcessExecutor({
          run: (argv) =>
            argv[1] === "--version"
              ? Ref.update(versionAsked, (n) => n + 1).pipe(
                  Effect.as(ProcessResult.make({ stdout: [version], exitCode: 0 }))
                )
              : Effect.succeed(ProcessResult.make({ stdout: ["captured"], exitCode: 0 })),
          runStreaming: () => Stream.empty,
          runWithStdin: () =>
            Ref.update(turns, (n) => n + 1).pipe(
              Effect.as(ProcessResult.make({ stdout: ["ok"], exitCode: 0 }))
            ),
          runStreamingWithStdin: () =>
            Stream.fromEffect(Ref.update(turns, (n) => n + 1)).pipe(
              Stream.drain,
              Stream.concat(
                Stream.make(
                  '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}'
                )
              )
            )
        })
      const readOnly = CliConnectorConfig.make({ connectorId: ConnectorIds.Pi, readOnly: true })

      const old = makePiConnector(readOnly, piAt("1.0.3"))
      const streamed = yield* Effect.flip(Stream.runCollect(old.completeStream("judge this")))
      assert.strictEqual(streamed._tag, "InvalidRequestError")
      assert.include(streamed.message, "1.0.3")
      const completed = yield* Effect.flip(old.complete("judge this"))
      assert.strictEqual(completed._tag, "InvalidRequestError")
      assert.strictEqual(yield* Ref.get(turns), 0)

      // The same old pi still serves a seat that asked for nothing.
      const writing = makePiConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Pi }),
        piAt("1.0.3")
      )
      assert.strictEqual(yield* writing.complete("code this"), "ok")
      assert.strictEqual(yield* Ref.get(turns), 1)

      // A pi on the floor is asked its version once, then serves every turn.
      yield* Ref.set(versionAsked, 0)
      const current = makePiConnector(readOnly, piAt("1.1.0"))
      yield* Stream.runCollect(current.completeStream("judge this"))
      assert.strictEqual(yield* current.complete("judge this"), "ok")
      assert.strictEqual(yield* Ref.get(versionAsked), 1)
      assert.strictEqual(yield* Ref.get(turns), 3)
    })
  )

  it.effect("feeds streaming prompts through stdin and parses text, tools, and usage", () =>
    Effect.gen(function* () {
      const seenArgv = yield* Ref.make<ReadonlyArray<string>>([])
      const seenStdin = yield* Ref.make("")
      const lines = [
        '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Adding multiply."}}',
        '{"type":"tool_execution_start","toolName":"bash","args":{"command":"cargo build"}}',
        '{"type":"message_end","message":{"usage":{"input":900,"output":100}}}'
      ]
      const executor = makeProcessExecutor({
        run: () => Effect.succeed(ProcessResult.make({ stdout: ["captured"], exitCode: 0 })),
        runStreaming: () => Stream.empty,
        runStreamingWithStdin: (argv, _cwd, _envVars, stdin) =>
          Stream.concat(
            Stream.fromEffect(
              Ref.set(seenArgv, argv).pipe(Effect.andThen(Ref.set(seenStdin, stdin)))
            ).pipe(Stream.drain),
            Stream.fromIterable(lines)
          )
      })
      const connector = makePiConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Pi }),
        executor
      )
      const chunks = yield* Stream.runCollect(connector.completeStream("THE-PROMPT"))

      assert.deepStrictEqual(yield* Ref.get(seenArgv), ["pi", "-p", "--mode", "json"])
      assert.strictEqual(yield* Ref.get(seenStdin), "THE-PROMPT")
      assert.strictEqual(chunks[0]?.delta, "Adding multiply.")
      assert.strictEqual(chunks[1]?.metadata.tool_name, "bash")
      assert.strictEqual(chunks[2]?.usage?.total, 1000)
    })
  )

  it.effect("turns retry and extension error events into typed stream failures", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        parsePiStreamLine('{"type":"extension_error","error":"extension exploded"}')[0]?.metadata
          .piError,
        "extension exploded"
      )
      // A provider refusal arrives as an assistant message that stopped with
      // an error, on a process that exits 0.
      assert.strictEqual(
        parsePiStreamLine(
          '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"Codex error: The usage limit has been reached"}}'
        )[0]?.metadata.piError,
        "Codex error: The usage limit has been reached"
      )
      const connector = makePiConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Pi }),
        makeProcessExecutor({
          run: () => Effect.succeed(ProcessResult.make({ stdout: [], exitCode: 0 })),
          runStreaming: () => Stream.empty,
          runStreamingWithStdin: () =>
            Stream.make('{"type":"auto_retry_end","success":false,"finalError":"rate limited"}')
        })
      )
      const error = yield* Effect.flip(Stream.runCollect(connector.completeStream("go")))

      assert.strictEqual(error._tag, "ProviderError")
      assert.match(error.message, /rate limited/)
    })
  )
})

describe("PiConnector usage", () => {
  it.effect("counts a turn's usage across all its assistant messages", () =>
    Effect.gen(function* () {
      const connector = makePiConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Pi }),
        makeProcessExecutor({
          run: () => Effect.succeed(ProcessResult.make({ stdout: [], exitCode: 0 })),
          runStreaming: () => Stream.empty,
          runStreamingWithStdin: () =>
            Stream.make(
              '{"type":"message_end","message":{"role":"user","content":"go"}}',
              '{"type":"message_end","message":{"role":"assistant","usage":{"input":51,"output":12000,"cacheRead":59000}}}',
              '{"type":"tool_execution_start","toolName":"bash","args":{"command":"pnpm test"}}',
              '{"type":"message_end","message":{"role":"assistant","usage":{"input":40,"output":413,"cacheRead":60000}}}',
              '{"type":"agent_end","messages":[],"willRetry":false}'
            )
        })
      )
      const response = yield* collect(connector.completeStream("go"))
      // Two model calls, not the last one alone (the rehearsal of 2026-09-24
      // counted a 39-minute turn as 51 in / 413 out).
      assert.deepStrictEqual(
        [response.usage?.prompt, response.usage?.completion, response.usage?.cached],
        [91, 12413, 119000]
      )
    })
  )
})

describe("OpenCodeCliConnector", () => {
  it("maps edit and read-only modes while keeping the prompt positional", () => {
    const edit = CliConnectorConfig.make({
      connectorId: ConnectorIds.OpenCode,
      model: "anthropic/claude-sonnet-5"
    })
    const readOnly = CliConnectorConfig.make({
      connectorId: ConnectorIds.OpenCode,
      readOnly: true
    })

    assert.deepStrictEqual(openCodeCliExtraArgs(edit), [
      "--model",
      "anthropic/claude-sonnet-5",
      "--auto"
    ])
    assert.deepStrictEqual(openCodeCliExtraArgs(readOnly), ["--agent", "plan"])
    const connector = makeOpenCodeCliConnector(edit, executorWithStream([]))
    assert.deepStrictEqual(connector.buildArgv("fix it", context).slice(-1), ["fix it"])
    assert.deepStrictEqual(connector.buildInteractiveArgv(context), ["opencode"])
  })

  it.effect("parses text, tools, and per-step cached usage", () =>
    Effect.gen(function* () {
      const lines = [
        '{"type":"tool_use","part":{"tool":"bash","state":{"input":{"command":"cargo build"}}}}',
        '{"type":"text","part":{"text":"Adding multiply."}}',
        '{"type":"step_finish","part":{"tokens":{"total":10208,"input":8401,"output":4,"cache":{"read":1792}}}}'
      ]
      const connector = makeOpenCodeCliConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.OpenCode }),
        executorWithStream(lines)
      )
      const chunks = yield* Stream.runCollect(connector.completeStream("go"))

      assert.strictEqual(chunks[0]?.metadata.tool_name, "bash")
      assert.strictEqual(chunks[1]?.delta, "Adding multiply.")
      assert.strictEqual(chunks[2]?.usage?.prompt, 8401)
      assert.strictEqual(chunks[2]?.usage?.cached, 1792)
    })
  )

  it.effect("counts a turn's usage across all its steps", () =>
    Effect.gen(function* () {
      const connector = makeOpenCodeCliConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.OpenCode }),
        executorWithStream([
          '{"type":"step_finish","part":{"tokens":{"total":1100,"input":1000,"output":100,"cache":{"read":500}}}}',
          '{"type":"tool_use","part":{"tool":"bash","state":{"input":{"command":"pnpm test"}}}}',
          '{"type":"step_finish","part":{"tokens":{"total":2300,"input":2000,"output":300,"cache":{"read":1500}}}}'
        ])
      )
      const response = yield* collect(connector.completeStream("go"))
      assert.deepStrictEqual(
        [
          response.usage?.prompt,
          response.usage?.completion,
          response.usage?.total,
          response.usage?.cached
        ],
        [3000, 400, 3400, 2000]
      )
    })
  )

  it.effect("classifies quota events as usage limits", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        parseOpenCodeCliStreamLine('{"type":"error","error":"quota exhausted"}')[0]?.metadata
          .opencodeError,
        "quota exhausted"
      )
      // opencode's JSON events nest structured errors; the message must
      // survive instead of collapsing to the literal "opencode error"
      // (a local-model deployment failed with that twice-useless string).
      assert.strictEqual(
        parseOpenCodeCliStreamLine(
          '{"type":"error","error":{"name":"UnknownError","data":{"message":"model not found: Qwen3.8"}}}'
        )[0]?.metadata.opencodeError,
        "model not found: Qwen3.8"
      )
      assert.strictEqual(
        parseOpenCodeCliStreamLine(
          '{"type":"error","error":{"message":"provider not configured"}}'
        )[0]?.metadata.opencodeError,
        "provider not configured"
      )
      const fallback = parseOpenCodeCliStreamLine('{"type":"error","error":{"code":42}}')[0]
        ?.metadata.opencodeError
      assert.isString(fallback)
      assert.include(fallback, "42")
      const connector = makeOpenCodeCliConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.OpenCode }),
        executorWithStream(['{"type":"error","error":"quota exhausted"}'])
      )
      const error = yield* Effect.flip(Stream.runCollect(connector.completeStream("go")))

      assert.strictEqual(error._tag, "UsageLimitError")
    })
  )
})

describe("GrokCliConnector", () => {
  it("maps model and permission modes", () => {
    const edit = CliConnectorConfig.make({
      connectorId: ConnectorIds.Grok
    })
    const readOnly = CliConnectorConfig.make({
      connectorId: ConnectorIds.Grok,
      model: "grok-4.5",
      readOnly: true
    })

    assert.deepStrictEqual(grokCliExtraArgs(edit), ["--always-approve"])
    assert.deepStrictEqual(grokCliExtraArgs(readOnly), [
      "--model",
      "grok-4.5",
      "--permission-mode",
      "plan"
    ])
  })

  it.effect("skips thoughts and emits text plus terminal model usage", () =>
    Effect.gen(function* () {
      const lines = [
        '{"type":"thought","data":"Thinking"}',
        '{"type":"text","data":"Adding "}',
        '{"type":"text","data":"multiply."}',
        '{"type":"end","usage":{"input_tokens":298,"cache_read_input_tokens":32256,"output_tokens":101,"total_tokens":32655},"modelUsage":{"grok-4.5":{}}}'
      ]
      const connector = makeGrokCliConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Grok }),
        executorWithStream(lines)
      )
      const chunks = yield* Stream.runCollect(connector.completeStream("go"))

      assert.deepStrictEqual(chunks.map((chunk) => chunk.delta).join(""), "Adding multiply.")
      assert.strictEqual(chunks[2]?.usage?.cached, 32256)
      assert.strictEqual(chunks[2]?.metadata.model, "grok-4.5")
      assert.deepStrictEqual(parseGrokCliStreamLine('{"type":"thought","data":"pondering"}'), [])
    })
  )

  it.effect("classifies quota stream events and leaves other errors as provider failures", () =>
    Effect.gen(function* () {
      const quota = makeGrokCliConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Grok }),
        executorWithStream([
          '{"type":"error","data":"429 Too Many Requests — rate limit exceeded"}'
        ])
      )
      const quotaError = yield* Effect.flip(Stream.runCollect(quota.completeStream("go")))
      assert.strictEqual(quotaError._tag, "UsageLimitError")

      const generic = makeGrokCliConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Grok }),
        executorWithStream(['{"type":"error","data":"boom"}'])
      )
      const genericError = yield* Effect.flip(Stream.runCollect(generic.completeStream("go")))
      assert.strictEqual(genericError._tag, "ProviderError")
    })
  )
})

describe("CursorConnector", () => {
  it("maps edit mode to --force and omits it for read-only work", () => {
    const edit = CliConnectorConfig.make({
      connectorId: ConnectorIds.Cursor
    })
    const readOnly = CliConnectorConfig.make({
      connectorId: ConnectorIds.Cursor,
      model: "composer-1",
      readOnly: true
    })

    assert.deepStrictEqual(cursorExtraArgs(edit), ["--force"])
    assert.deepStrictEqual(cursorExtraArgs(readOnly), ["--model", "composer-1"])
  })

  it.effect("parses assistant segments, started tools, and terminal success", () =>
    Effect.gen(function* () {
      const lines = [
        '{"type":"system","subtype":"init"}',
        '{"type":"assistant","message":{"content":[{"type":"text","text":"Adding "},{"type":"text","text":"multiply."}]}}',
        '{"type":"tool_call","subtype":"started","tool_call":{"shellToolCall":{"args":{"command":"cargo build"}}}}',
        '{"type":"result","is_error":false,"result":"done"}'
      ]
      const connector = makeCursorConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Cursor }),
        executorWithStream(lines)
      )
      const chunks = yield* Stream.runCollect(connector.completeStream("go"))

      assert.strictEqual(chunks[0]?.delta, "Adding multiply.")
      assert.strictEqual(chunks[1]?.metadata.tool_name, "shellToolCall")
      assert.strictEqual(chunks[2]?.finishReason, "stop")
      assert.deepStrictEqual(parseCursorStreamLine(lines[0] ?? ""), [])
    })
  )

  it.effect("classifies usage-limit result errors", () =>
    Effect.gen(function* () {
      const connector = makeCursorConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Cursor }),
        executorWithStream([
          '{"type":"result","is_error":true,"result":"You have hit your usage limit."}'
        ])
      )
      const error = yield* Effect.flip(Stream.runCollect(connector.completeStream("go")))

      assert.strictEqual(error._tag, "UsageLimitError")
    })
  )
})

describe("CLI auth probes", () => {
  it("pi: `pi auth check` for the configured model, without refreshing a token", () => {
    const probe = piAuthProbe("anthropic/claude-sonnet-4-6")
    assert.deepStrictEqual(probe.args, [
      "auth",
      "check",
      "--model",
      "anthropic/claude-sonnet-4-6",
      "--no-refresh",
      "--json"
    ])
    assert.strictEqual(
      probe.interpret(
        ProcessResult.make({
          stdout: ['{"status":"ready","provider":"anthropic","authType":"oauth"}'],
          exitCode: 0
        })
      ),
      "Valid"
    )
    assert.strictEqual(
      probe.interpret(
        ProcessResult.make({
          stdout: [
            '{"status":"not_ready","provider":"openai","reason":"credentials_not_configured"}'
          ],
          exitCode: 1
        })
      ),
      "Missing"
    )
    assert.strictEqual(
      probe.interpret(
        ProcessResult.make({
          stdout: ['{"status":"not_ready","provider":"openai-codex","reason":"oauth_expired"}'],
          exitCode: 1
        })
      ),
      "Invalid"
    )
    assert.strictEqual(
      probe.interpret(
        ProcessResult.make({ stdout: [], stderr: ["Unknown auth command"], exitCode: 1 })
      ),
      "Unknown"
    )
  })

  it.effect("pi: with no model configured there is nothing to ask, so auth stays Unknown", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["pi", "--version"]),
            ProcessResult.make({ stdout: ["1.1.0"], exitCode: 0 })
          ]
        ])
      })
      const connector = makePiConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Pi }),
        fake.executor
      )
      const health = yield* connector.healthCheck
      const recorded = yield* fake.recorded
      assert.strictEqual(health.availability, "Healthy")
      assert.strictEqual(health.authStatus, "Unknown")
      assert.strictEqual(recorded.length, 1)
    })
  )

  it.effect("pi: with a model, the health check asks pi about that model's provider", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["pi", "--version"]),
            ProcessResult.make({ stdout: ["1.1.0"], exitCode: 0 })
          ],
          [
            processCommandKey([
              "pi",
              "auth",
              "check",
              "--model",
              "openai/gpt-5",
              "--no-refresh",
              "--json"
            ]),
            ProcessResult.make({
              stdout: [
                '{"status":"not_ready","provider":"openai","reason":"credentials_not_configured"}'
              ],
              exitCode: 1
            })
          ]
        ])
      })
      const connector = makePiConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Pi, model: "openai/gpt-5" }),
        fake.executor
      )
      const health = yield* connector.healthCheck
      assert.strictEqual(health.availability, "Healthy")
      assert.strictEqual(health.authStatus, "Missing")
    })
  )

  it("cursor: `cursor-agent status --format json` answers isAuthenticated", () => {
    assert.deepStrictEqual(cursorAuthProbe.args, ["status", "--format", "json"])
    assert.strictEqual(
      cursorAuthProbe.interpret(
        ProcessResult.make({
          stdout: ['{"status":"authenticated","isAuthenticated":true,"hasAccessToken":true}'],
          exitCode: 0
        })
      ),
      "Valid"
    )
    assert.strictEqual(
      cursorAuthProbe.interpret(
        ProcessResult.make({
          stdout: ['{"status":"not_authenticated","isAuthenticated":false}'],
          exitCode: 1
        })
      ),
      "Invalid"
    )
    assert.strictEqual(
      cursorAuthProbe.interpret(ProcessResult.make({ stdout: ["Logged in"], exitCode: 0 })),
      "Unknown"
    )
  })

  it.effect("opencode and grok offer no offline login check, so their auth stays Unknown", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["opencode", "--version"]),
            ProcessResult.make({ stdout: ["1.0.0"], exitCode: 0 })
          ],
          [
            processCommandKey(["grok", "--version"]),
            ProcessResult.make({ stdout: ["1.0.0"], exitCode: 0 })
          ]
        ])
      })
      const opencode = yield* makeOpenCodeCliConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.OpenCode }),
        fake.executor
      ).healthCheck
      const grok = yield* makeGrokCliConnector(
        CliConnectorConfig.make({ connectorId: ConnectorIds.Grok }),
        fake.executor
      ).healthCheck
      assert.strictEqual(opencode.availability, "Healthy")
      assert.strictEqual(opencode.authStatus, "Unknown")
      assert.strictEqual(grok.availability, "Healthy")
      assert.strictEqual(grok.authStatus, "Unknown")
      assert.strictEqual((yield* fake.recorded).length, 2)
    })
  )
})
