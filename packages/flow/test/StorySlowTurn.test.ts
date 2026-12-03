import { assert, describe, it } from "@effect/vitest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Ref from "effect/Ref"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { InvalidRequestError } from "@llm4ts/core/Errors"
import { unsupportedScoreLabels } from "@llm4ts/core/LabelScoring"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { LlmChunk, Message } from "@llm4ts/core/Models"
import { collectAny } from "@llm4ts/core/Streaming"
import { FlowAborted } from "@llm4ts/flow/FlowError"
import { makeCollectingFlowEvents } from "@llm4ts/flow/FlowEvents"
import { Story } from "@llm4ts/flow/StoryPlan"
import {
  nextSteps,
  slowTurnSteps,
  superviseSlowTurns,
  supervisedSlowTurns,
  type SlowTurn
} from "../src/StorySlowTurn.ts"
import { slowTurnAdvicePerStory, slowTurnChecksPerStory } from "../src/StorySupervisor.ts"

const unused = InvalidRequestError.make({ message: "not used" })

const toolCall = (name: string, input: string): LlmChunk =>
  LlmChunk.make({ delta: "", metadata: { event: "tool_use", tool_name: name, tool_input: input } })

/** A seat whose first `stuck` turns call a tool and never end; the next answers `done`. */
const seat = (stuck: number, seen: Ref.Ref<ReadonlyArray<string>>): LlmServiceShape => {
  const answer = (prompt: string) =>
    Stream.unwrap(
      Effect.map(
        Ref.updateAndGet(seen, (before) => [...before, prompt]),
        (prompts) =>
          prompts.length <= stuck
            ? Stream.concat(Stream.make(toolCall("bash", "mvn test")), Stream.never)
            : Stream.make(LlmChunk.make({ delta: "done", finishReason: "stop" }))
      )
    )
  return {
    executeStream: answer,
    executeStreamWithHistory: (messages) => answer(messages.at(-1)?.content ?? ""),
    executeStructured: (_prompt, _schema, _jsonSchema) => Effect.fail(unused),
    executeStructuredWithUsage: (_prompt, _schema, _jsonSchema) => Effect.fail(unused),
    scoreLabels: unsupportedScoreLabels,
    isAvailable: Effect.succeed(true)
  }
}

const after = Duration.minutes(15)

/** Lets time pass, a watch interval at a time, until the turn is over. */
const pass = Effect.repeat(TestClock.adjust(after), { times: 8 })

const story = Story.make({
  id: "a",
  title: "Story a",
  description: "do a",
  owned: ["src/a/**"],
  provides: [],
  dependsOn: [],
  acceptance: []
})

describe("a coder turn that runs long", () => {
  it.effect("is restarted with the advice it is given, and the prompt it had", () =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      const shown: Array<SlowTurn> = []
      const watchedSeat = superviseSlowTurns(seat(1, seen), {
        after,
        onSlow: (turn) =>
          Effect.sync(() => {
            shown.push(turn)
            return "Stop running the whole suite: run OrderTest alone."
          })
      })
      const fiber = yield* Effect.forkChild(
        collectAny(
          watchedSeat.executeStreamWithHistory([
            Message.make({ role: "System", content: "rules" }),
            Message.make({ role: "User", content: "implement the task" })
          ])
        )
      )
      yield* pass
      const response = yield* Fiber.join(fiber)
      assert.strictEqual(response.content, "done")
      assert.strictEqual(shown.length, 1)
      assert.strictEqual(shown[0]?.toolCalls, 1)
      assert.include(shown[0]?.activity ?? "", "$ bash mvn test")
      const prompts = yield* Ref.get(seen)
      assert.strictEqual(prompts.length, 2)
      assert.include(prompts[1] ?? "", "implement the task")
      assert.include(prompts[1] ?? "", "run OrderTest alone")
      assert.include(prompts[1] ?? "", "do not start over")
    })
  )

  it.effect("runs on when nobody advises it, and is shown again", () =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      const shown = yield* Ref.make(0)
      const watchedSeat = superviseSlowTurns(seat(1, seen), {
        after,
        onSlow: () =>
          Effect.map(
            Ref.updateAndGet(shown, (count) => count + 1),
            (count) => (count < 3 ? undefined : "try the other way")
          )
      })
      const fiber = yield* Effect.forkChild(collectAny(watchedSeat.executeStream("go")))
      yield* pass
      yield* Fiber.join(fiber)
      assert.strictEqual(yield* Ref.get(shown), 3)
      assert.strictEqual((yield* Ref.get(seen)).length, 2)
    })
  )

  it.effect("a turn that ends in time is never shown", () =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      let shown = 0
      const watchedSeat = superviseSlowTurns(seat(0, seen), {
        after,
        onSlow: () =>
          Effect.sync(() => {
            shown += 1
            return "advice"
          })
      })
      const response = yield* collectAny(watchedSeat.executeStream("go"))
      yield* pass
      assert.strictEqual(response.content, "done")
      assert.strictEqual(shown, 0)
    })
  )

  it("keeps the last steps: a tool call per line, the agent's words joined", () => {
    const text = (delta: string) => LlmChunk.make({ delta })
    let steps: ReadonlyArray<string> = []
    for (const chunk of [
      text("I will "),
      text("run the tests"),
      toolCall("bash", "pnpm test"),
      LlmChunk.make({ delta: "", metadata: { event: "tool_result", tool_failed: "true" } }),
      text("it failed")
    ]) {
      steps = nextSteps(steps, chunk)
    }
    assert.deepStrictEqual(steps, [
      "> I will run the tests",
      "$ bash pnpm test",
      "  (that call failed)",
      "> it failed"
    ])
    for (let index = 0; index < 100; index += 1) {
      steps = nextSteps(steps, toolCall("read", `file-${index}`))
    }
    assert.strictEqual(steps.length, slowTurnSteps)
    assert.include(steps.at(-1) ?? "", "file-99")
  })
})

describe("the supervisor over a story's slow turns", () => {
  const turn: SlowTurn = { minutes: 15, toolCalls: 4, activity: "$ bash mvn test" }

  it.effect("is asked with the story and its findings, and its advice is said and recorded", () =>
    Effect.gen(function* () {
      const lane = yield* makeCollectingFlowEvents
      const recorded: Array<string> = []
      const asked: Array<number> = []
      const options = yield* supervisedSlowTurns({
        story,
        supervisor: {
          onFailure: () => Effect.succeed(undefined),
          onStalledReview: () => Effect.succeed(undefined),
          onSlowTurn: (slow) =>
            Effect.sync(() => {
              asked.push(slow.asked)
              assert.strictEqual(slow.story.id, "a")
              assert.strictEqual(slow.findings, "round 1: red")
              return "Run OrderTest alone."
            })
        },
        after,
        lane,
        findings: Effect.succeed("round 1: red"),
        record: (note) => Effect.sync(() => void recorded.push(note))
      })
      assert.isDefined(options)
      const answers: Array<string | undefined> = []
      for (let index = 0; index < slowTurnChecksPerStory + 2; index += 1) {
        answers.push(yield* options!.onSlow(turn))
      }
      // It restarts a story's turns only so many times, then is not asked again.
      assert.deepStrictEqual(
        answers.filter((answer) => answer !== undefined).length,
        slowTurnAdvicePerStory
      )
      assert.deepStrictEqual(asked, [0, 1])
      assert.strictEqual(recorded.length, slowTurnAdvicePerStory)
      assert.include(recorded[0] ?? "", "Run OrderTest alone.")
      const said = (yield* lane.recorded).filter((event) => event._tag === "SupervisorActed")
      assert.strictEqual(said.length, slowTurnAdvicePerStory)
      assert.strictEqual(said[0]?.action, "advised")
      assert.include(said[0]?.note ?? "", "turn restarted after 15m")
    })
  )

  it.effect("lets the turn run when it has nothing to say or cannot answer", () =>
    Effect.gen(function* () {
      const lane = yield* makeCollectingFlowEvents
      let calls = 0
      const options = yield* supervisedSlowTurns({
        story,
        supervisor: {
          onFailure: () => Effect.succeed(undefined),
          onStalledReview: () => Effect.succeed(undefined),
          onSlowTurn: () => {
            calls += 1
            return calls === 1
              ? Effect.succeed("  ")
              : Effect.fail(FlowAborted.make({ message: "the seat is down" }))
          }
        },
        after,
        lane,
        findings: Effect.succeed(""),
        record: () => Effect.void
      })
      for (let index = 0; index < slowTurnChecksPerStory + 2; index += 1) {
        assert.isUndefined(yield* options!.onSlow(turn))
      }
      assert.strictEqual(calls, slowTurnChecksPerStory)
    })
  )

  it.effect("watches nothing without a supervisor that reads slow turns, or without a time", () =>
    Effect.gen(function* () {
      const lane = yield* makeCollectingFlowEvents
      const base = { story, lane, findings: Effect.succeed(""), record: () => Effect.void }
      const silent = {
        onFailure: () => Effect.succeed(undefined),
        onStalledReview: () => Effect.succeed(undefined)
      }
      assert.isUndefined(yield* supervisedSlowTurns({ ...base, supervisor: undefined, after }))
      assert.isUndefined(yield* supervisedSlowTurns({ ...base, supervisor: silent, after }))
      assert.isUndefined(
        yield* supervisedSlowTurns({
          ...base,
          supervisor: { ...silent, onSlowTurn: () => Effect.succeed("x") },
          after: undefined
        })
      )
    })
  )
})
