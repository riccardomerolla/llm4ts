import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Stream from "effect/Stream"
import { CliContext } from "@llm4ts/core/Connector"
import { CliConnectorConfig } from "@llm4ts/core/ConnectorConfig"
import { ProviderError, type LlmError } from "@llm4ts/core/Errors"
import { ConnectorIds } from "@llm4ts/core/Models"
import {
  ProcessResult,
  makeFakeProcessExecutor,
  makeProcessExecutor,
  processCommandKey
} from "@llm4ts/core/ProcessExecutor"
import { collect } from "@llm4ts/core/Streaming"
import {
  makeOmpConnector,
  ompExtraArgs,
  ompReadOnlyFloor,
  ompReadOnlyProblem,
  ompReadOnlyTools,
  parseOmpStreamLine
} from "@llm4ts/core/providers/OmpConnector"

const context = CliContext.make({
  worktreePath: "/workspace",
  repoPath: "/repo"
})

const base = CliConnectorConfig.make({ connectorId: ConnectorIds.Omp })

// Lines as omp 19.8.4 printed them under `-p --mode json` (2026-12-20).
const sessionLine =
  '{"type":"session","version":3,"id":"s1","timestamp":"2026-12-19T23:34:32.307Z","cwd":"/ws"}'
const toolStart =
  '{"type":"tool_execution_start","toolCallId":"tc_1","toolName":"read","args":{"path":"package.json:1-3"}}'
const toolEnd =
  '{"type":"tool_execution_end","toolCallId":"tc_1","toolName":"read","result":{"content":[{"type":"text","text":"{\\"name\\":\\"llm4ts\\"}"}]},"isError":false}'
const firstMessageEnd =
  '{"type":"message_end","message":{"role":"assistant","content":[],"usage":{"input":100,"output":15,"cacheRead":20,"cacheWrite":0,"totalTokens":115},"stopReason":"toolUse"}}'
const deltaOne =
  '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hello "}}'
const deltaTwo =
  '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"world!"}}'
const finalMessageEnd =
  '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Hello world!"}],"usage":{"input":120,"output":5,"cacheRead":30,"cacheWrite":0,"totalTokens":125},"stopReason":"stop"}}'
const turnEnd =
  '{"type":"turn_end","message":{"role":"assistant","usage":{"input":120,"output":5}},"toolResults":[]}'
const agentEnd = '{"type":"agent_end","messages":[],"isTerminal":true,"yielded":true}'

const streaming = (lines: ReadonlyArray<string>, failure?: LlmError) =>
  makeProcessExecutor({
    run: () => Effect.succeed(ProcessResult.make({ stdout: ["omp/19.8.4"], exitCode: 0 })),
    runStreaming: () =>
      failure === undefined
        ? Stream.fromIterable(lines)
        : Stream.concat(Stream.fromIterable(lines), Stream.fail(failure))
  })

describe("OmpConnector", () => {
  it("builds model, effort, isolation, and sorted passthrough arguments", () => {
    const config = CliConnectorConfig.make({
      connectorId: ConnectorIds.Omp,
      model: "openai/gpt-5.2",
      effort: "max",
      isolated: true,
      flags: {
        zebra: "2",
        alpha: "1",
        "no-session": ""
      }
    })

    assert.deepStrictEqual(ompExtraArgs(config), [
      "--model",
      "openai/gpt-5.2",
      "--thinking",
      "max",
      "--no-extensions",
      "--no-skills",
      "--no-rules",
      "--no-context-files",
      "--alpha",
      "1",
      "--no-session",
      "--zebra",
      "2"
    ])

    const connector = makeOmpConnector(config, streaming([]))
    assert.deepStrictEqual(connector.buildArgv("-dash-prompt", context), [
      "omp",
      "-p",
      ...ompExtraArgs(config),
      "--",
      "-dash-prompt"
    ])
    assert.deepStrictEqual(connector.buildInteractiveArgv(context), [
      "omp",
      ...ompExtraArgs(config)
    ])
    assert.strictEqual(connector.capabilities.readOnlyEnforcement, "enforced")
    assert.strictEqual(connector.capabilities.effort, "mapped")
    assert.strictEqual(connector.capabilities.isolatedHeadless, "partial")
    assert.isTrue(connector.capabilities.interactiveSessions)
  })

  it("enforces readOnly with --no-tools --tools read,grep,glob and keeps noTools toolless", () => {
    const readOnly = CliConnectorConfig.make({
      connectorId: ConnectorIds.Omp,
      readOnly: true
    })
    assert.deepStrictEqual(ompExtraArgs(readOnly), ["--no-tools", "--tools", ompReadOnlyTools])

    const customTools = CliConnectorConfig.make({
      connectorId: ConnectorIds.Omp,
      readOnly: true,
      flags: { tools: "read" }
    })
    assert.deepStrictEqual(ompExtraArgs(customTools), ["--no-tools", "--tools", "read"])

    // noTools takes precedence over readOnly and drops any `tools` flag so zero tools are exposed.
    const toolless = CliConnectorConfig.make({
      connectorId: ConnectorIds.Omp,
      readOnly: true,
      noTools: true,
      flags: { tools: "read", "no-session": "" }
    })
    assert.deepStrictEqual(ompExtraArgs(toolless), ["--no-tools", "--no-session"])
  })

  it.effect("sends prompt over stdin for both complete and completeStream", () =>
    Effect.gen(function* () {
      const seenArgv = yield* Ref.make<ReadonlyArray<string>>([])
      const seenStdin = yield* Ref.make<string | undefined>(undefined)
      const executor = makeProcessExecutor({
        run: () => Effect.succeed(ProcessResult.make({ stdout: ["wrong"], exitCode: 0 })),
        runWithStdin: (argv, _cwd, _env, stdin) =>
          Effect.gen(function* () {
            yield* Ref.set(seenArgv, argv)
            yield* Ref.set(seenStdin, stdin)
            return ProcessResult.make({ stdout: ["Hello world!"], exitCode: 0 })
          }),
        runStreaming: () => Stream.empty,
        runStreamingWithStdin: (argv, _cwd, _env, stdin) =>
          Stream.fromEffect(
            Effect.gen(function* () {
              yield* Ref.set(seenArgv, argv)
              yield* Ref.set(seenStdin, stdin)
              return deltaOne
            })
          )
      })

      const connector = makeOmpConnector(base, executor)
      assert.strictEqual(yield* connector.complete("Say hi"), "Hello world!")
      assert.deepStrictEqual(yield* Ref.get(seenArgv), ["omp", "-p"])
      assert.strictEqual(yield* Ref.get(seenStdin), "Say hi")

      const streamed = yield* collect(connector.completeStream("Say hi json"))
      assert.strictEqual(streamed.content, "Hello ")
      assert.deepStrictEqual(yield* Ref.get(seenArgv), ["omp", "-p", "--mode", "json"])
      assert.strictEqual(yield* Ref.get(seenStdin), "Say hi json")
    })
  )

  it.effect("parses text, tool calls, tool results, and cumulative usage from JSONL stream", () =>
    Effect.gen(function* () {
      const connector = makeOmpConnector(
        base,
        streaming([
          sessionLine,
          toolStart,
          toolEnd,
          firstMessageEnd,
          deltaOne,
          deltaTwo,
          finalMessageEnd,
          turnEnd,
          agentEnd
        ])
      )
      const chunks = yield* Stream.runCollect(connector.completeStream("Read package.json"))
      const response = yield* collect(Stream.fromIterable(chunks))

      assert.strictEqual(response.content, "Hello world!")
      assert.strictEqual(response.usage?.prompt, 220)
      assert.strictEqual(response.usage?.completion, 20)
      assert.strictEqual(response.usage?.total, 240)
      assert.strictEqual(response.usage?.cached, 50)

      const toolUse = chunks.find((chunk) => chunk.metadata.event === "tool_use")
      const toolResult = chunks.find((chunk) => chunk.metadata.event === "tool_result")
      assert.strictEqual(toolUse?.metadata.tool_name, "read")
      assert.strictEqual(toolUse?.metadata.tool_id, "tc_1")
      assert.strictEqual(toolResult?.metadata.tool_id, "tc_1")
      assert.include(toolResult?.metadata.tool_content ?? "", "llm4ts")
    })
  )

  it("ignores non-JSON lines and parses retry, compaction, abort, and extension errors", () => {
    assert.deepStrictEqual(parseOmpStreamLine("not json"), [])
    assert.deepStrictEqual(
      parseOmpStreamLine('{"type":"auto_retry_start","errorMessage":"529"}')[0]?.metadata,
      { event: "status", harness: "omp", status: "retrying", phase: "start", status_detail: "529" }
    )
    assert.deepStrictEqual(parseOmpStreamLine('{"type":"compaction_end"}')[0]?.metadata, {
      event: "status",
      harness: "omp",
      status: "compacting",
      phase: "end"
    })
    assert.strictEqual(
      parseOmpStreamLine('{"type":"message_end","message":{"stopReason":"aborted"}}')[0]?.metadata
        .ompError,
      "omp aborted the turn"
    )
    assert.strictEqual(
      parseOmpStreamLine('{"type":"extension_error","error":"boom"}')[0]?.metadata.ompError,
      "boom"
    )
  })

  it.effect("classifies relayed quota errors on complete, stream events, and stderr failures", () =>
    Effect.gen(function* () {
      const streamQuota = yield* Effect.flip(
        Stream.runCollect(
          makeOmpConnector(
            base,
            streaming([
              '{"type":"message_end","message":{"stopReason":"error","errorMessage":"anthropic: You\'re out of extra usage"}}'
            ])
          ).completeStream("go")
        )
      )
      assert.strictEqual(streamQuota._tag, "UsageLimitError")

      const stderrQuota = yield* Effect.flip(
        Stream.runCollect(
          makeOmpConnector(
            base,
            streaming([], ProviderError.make({ message: "Your credit balance is too low" }))
          ).completeStream("go")
        )
      )
      assert.strictEqual(stderrQuota._tag, "UsageLimitError")

      const nonQuota = yield* Effect.flip(
        Stream.runCollect(
          makeOmpConnector(
            base,
            streaming([], ProviderError.make({ message: "400 Bad Request" }))
          ).completeStream("go")
        )
      )
      assert.strictEqual(nonQuota._tag, "ProviderError")
      assert.strictEqual(nonQuota.message, "400 Bad Request")

      const completeFailure = yield* Effect.flip(
        makeOmpConnector(
          base,
          makeProcessExecutor({
            run: () => Effect.succeed(ProcessResult.make({ stdout: [], exitCode: 0 })),
            runWithStdin: () =>
              Effect.succeed(
                ProcessResult.make({
                  stdout: [],
                  stderr: ["Codex error: The usage limit has been reached"],
                  exitCode: 1
                })
              ),
            runStreaming: () => Stream.empty
          })
        ).complete("go")
      )
      assert.strictEqual(completeFailure._tag, "UsageLimitError")
    })
  )

  it.effect("healthCheck probes omp --version and reports Unknown auth without an auth probe", () =>
    Effect.gen(function* () {
      const installed = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["omp", "--version"]),
            ProcessResult.make({ stdout: ["omp/19.8.4"], exitCode: 0 })
          ]
        ])
      })
      const broken = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["omp", "--version"]),
            ProcessResult.make({ stdout: [], stderr: ["not found"], exitCode: 127 })
          ]
        ])
      })

      const healthy = yield* makeOmpConnector(base, installed.executor).healthCheck
      const unhealthy = yield* makeOmpConnector(base, broken.executor).healthCheck
      assert.strictEqual(healthy.availability, "Healthy")
      assert.strictEqual(healthy.authStatus, "Unknown")
      assert.strictEqual(unhealthy.availability, "Unhealthy")
      assert.strictEqual(unhealthy.authStatus, "Unknown")
    })
  )

  it("names why an omp version cannot hold a read-only seat", () => {
    assert.isUndefined(ompReadOnlyProblem(`omp/${ompReadOnlyFloor}`))
    assert.isUndefined(ompReadOnlyProblem("omp/19.8.4"))
    assert.match(ompReadOnlyProblem("omp/19.1.1") ?? "", /omp 19\.1\.1 cannot enforce/)
    assert.match(ompReadOnlyProblem("dev build") ?? "", /could not read the omp version/)
  })

  it.effect("refuses read-only and toolless seats on an omp below the floor, before a turn", () =>
    Effect.gen(function* () {
      const versions = yield* Ref.make(0)
      const turns = yield* Ref.make(0)
      const executor = (version: string) =>
        makeProcessExecutor({
          run: () =>
            Ref.update(versions, (n) => n + 1).pipe(
              Effect.as(ProcessResult.make({ stdout: [version], exitCode: 0 }))
            ),
          runWithStdin: () =>
            Ref.update(turns, (n) => n + 1).pipe(
              Effect.as(ProcessResult.make({ stdout: ["ok"], exitCode: 0 }))
            ),
          runStreaming: () => Stream.empty,
          runStreamingWithStdin: () =>
            Stream.fromEffect(Ref.update(turns, (n) => n + 1).pipe(Effect.as(deltaOne)))
        })
      for (const seat of [{ readOnly: true }, { noTools: true }]) {
        const config = CliConnectorConfig.make({ connectorId: ConnectorIds.Omp, ...seat })
        const old = makeOmpConnector(config, executor("omp/19.1.1"))
        assert.strictEqual((yield* Effect.flip(old.complete("go")))._tag, "InvalidRequestError")
        assert.strictEqual(
          (yield* Effect.flip(Stream.runDrain(old.completeStream("go"))))._tag,
          "InvalidRequestError"
        )
        assert.strictEqual(yield* Ref.get(turns), 0)

        // A pass is remembered: one version probe for two turns.
        yield* Ref.set(versions, 0)
        const current = makeOmpConnector(config, executor("omp/19.8.4"))
        assert.strictEqual(yield* current.complete("go"), "ok")
        assert.strictEqual((yield* collect(current.completeStream("go"))).content, "Hello ")
        assert.strictEqual(yield* Ref.get(versions), 1)
        yield* Ref.set(turns, 0)
      }

      // A writing seat asks no version.
      yield* Ref.set(versions, 0)
      yield* makeOmpConnector(base, executor("omp/19.1.1")).complete("go")
      assert.strictEqual(yield* Ref.get(versions), 0)
    })
  )
})
