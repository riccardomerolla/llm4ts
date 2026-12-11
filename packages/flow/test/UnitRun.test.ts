import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { InvalidRequestError } from "@llm4ts/core/Errors"
import { unsupportedScoreLabels } from "@llm4ts/core/LabelScoring"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { ConnectorCapabilities, LlmChunk, TokenUsage } from "@llm4ts/core/Models"
import { makeProcessExecutor, ProcessResult } from "@llm4ts/core/ProcessExecutor"
import type { FlowContextShape } from "@llm4ts/flow/FlowContext"
import { FlowAborted, StoryFailed, StoryRedPhaseFailed } from "@llm4ts/flow/FlowError"
import { makeCollectingFlowEvents, type FlowEvent } from "@llm4ts/flow/FlowEvents"
import type { GitHubToolShape } from "@llm4ts/flow/GitHubTool"
import {
  unitDir,
  unitExitCode,
  unitResultPath,
  UnitResult,
  type CodeBrief,
  type FixBrief,
  type UnitCost,
  type WritingBrief
} from "@llm4ts/flow/Unit"
import { runWritingUnit } from "@llm4ts/flow/UnitRun"
import { makeMemoryCheckout, type MemoryCheckout } from "./support/MemoryCheckout.ts"

const root = "/repo"
const unused = InvalidRequestError.make({ message: "unused in test" })
const idle = Effect.fail(FlowAborted.make({ message: "unused in test" }))
const hosting: GitHubToolShape = {
  createPr: () => idle,
  readIssue: () => idle,
  readIssueComments: () => idle,
  writeIssueComment: () => idle,
  editIssueComment: () => idle,
  writePrComment: () => idle,
  updatePr: () => idle,
  prChecks: () => idle,
  viewOpenPr: idle,
  mergePr: () => idle,
  listIssues: () => idle,
  createIssue: () => idle,
  editIssueLabels: () => idle,
  assignIssue: () => idle,
  closeIssue: () => idle
}

const brief: CodeBrief = {
  kind: "code",
  id: "multiply",
  goal: "Add a multiply function to calc.mjs",
  acceptance: ["multiply(3, 4) returns 12", "multiply(5, 0) returns 0"],
  owned: ["calc.mjs"],
  gates: [["node", "--test"]]
}

const initial = {
  "README.md": "# calc\n",
  "calc.mjs": "export const add = (a, b) => a + b\n"
}

const right = "export const add = (a, b) => a + b\nexport const multiply = (a, b) => a * b\n"
const wrong = "export const add = (a, b) => a + b\nexport const multiply = (a, b) => a + b\n"

/** A coder that writes what `answer` says for each prompt it is given. */
const coderWriting = (
  checkout: MemoryCheckout,
  answer: (prompt: string, turn: number) => string | undefined
) =>
  Effect.gen(function* () {
    const prompts = yield* Ref.make<ReadonlyArray<string>>([])
    const service: LlmServiceShape = {
      executeStream: () => Stream.empty,
      executeStreamWithHistory: (messages) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const prompt = messages.at(-1)?.content ?? ""
            const turn = (yield* Ref.updateAndGet(prompts, (all) => [...all, prompt])).length
            const text = answer(prompt, turn)
            if (text !== undefined) {
              yield* checkout.write("calc.mjs", text)
            }
            return Stream.make(LlmChunk.make({ delta: "done", finishReason: "stop" }))
          })
        ),
      executeStructured: () => Effect.fail(unused),
      executeStructuredWithUsage: () => Effect.fail(unused),
      scoreLabels: unsupportedScoreLabels,
      isAvailable: Effect.succeed(true)
    }
    return { service, prompts: Ref.get(prompts) }
  })

const structured = (reply: (prompt: string) => unknown, usage?: TokenUsage): LlmServiceShape => {
  const decode = <A, E, RD, RE>(prompt: string, schema: Schema.ConstraintCodec<A, E, RD, RE>) =>
    Schema.decodeUnknownEffect(schema)(reply(prompt)).pipe(Effect.orDie)
  return {
    executeStream: () => Stream.empty,
    executeStreamWithHistory: () => Stream.empty,
    executeStructured: (prompt, schema) => decode(prompt, schema),
    executeStructuredWithUsage: (prompt, schema) =>
      Effect.map(decode(prompt, schema), (value) => [value, usage, "judge-model"] as const),
    scoreLabels: unsupportedScoreLabels,
    isAvailable: Effect.succeed(true)
  }
}

const cleanReviewer = structured(() => ({ issues: [], summary: "clean" }))

/** A judge that gives `meets` the scores in order, then the last one forever. */
const judgeScoring = (meets: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0)
    const usage = TokenUsage.make({ prompt: 100, completion: 20, total: 120 })
    const service: LlmServiceShape = {
      ...structured(() => ({}), usage),
      executeStructuredWithUsage: (_prompt, schema) =>
        Effect.gen(function* () {
          const call = yield* Ref.getAndUpdate(calls, (count) => count + 1)
          const score = meets[Math.min(call, meets.length - 1)] ?? 2
          const value = yield* Schema.decodeUnknownEffect(schema)({
            scores: [
              { name: "meets", score, reasoning: score < 2 ? "multiply(5, 0) is wrong" : "met" },
              { name: "scope", score: 2, reasoning: "" },
              { name: "quality", score: 2, reasoning: "" }
            ]
          }).pipe(Effect.orDie)
          return [value, usage, "judge-model"] as const
        })
    }
    return { service, calls: Ref.get(calls) }
  })

/** `node --test` passes when calc.mjs multiplies. */
const gatesOn = (checkout: MemoryCheckout) =>
  makeProcessExecutor({
    run: () =>
      Effect.map(checkout.read("calc.mjs"), (text) =>
        (text ?? "").includes("a * b")
          ? ProcessResult.make({ stdout: ["# pass 2"], exitCode: 0 })
          : ProcessResult.make({ stdout: ["not ok 1 - multiply(3, 4) returns 12"], exitCode: 1 })
      ),
    runStreaming: () => Stream.empty
  })

const spentPerProcess: UnitCost = {
  prompt: 10,
  completion: 5,
  total: 15,
  byAgent: { coder: 15 },
  estimated: true
}

interface Harness {
  readonly checkout: MemoryCheckout
  readonly coder: LlmServiceShape
  readonly judge: LlmServiceShape
  readonly events: { readonly recorded: Effect.Effect<ReadonlyArray<FlowEvent>> }
  readonly redCalls: Effect.Effect<number>
  readonly run: (given: WritingBrief, answer?: string) => ReturnType<typeof runWritingUnit>
}

const harness = (
  checkout: MemoryCheckout,
  coder: LlmServiceShape,
  judge: LlmServiceShape,
  redPhase: "writes" | "fails" = "writes"
) =>
  Effect.gen(function* () {
    const events = yield* makeCollectingFlowEvents
    const redCalls = yield* Ref.make(0)
    const context: FlowContextShape = {
      reasoning: cleanReviewer,
      coder,
      judge,
      git: checkout.git,
      hosting,
      events,
      reviewers: [],
      coderCapabilities: ConnectorCapabilities.make({}),
      userPrompt: "",
      workDir: root,
      workspace: root
    }
    let process = 0
    const run = (given: WritingBrief, answer?: string) => {
      process += 1
      return runWritingUnit({
        brief: given,
        answer,
        context,
        files: checkout.files,
        processes: gatesOn(checkout),
        gates: given.gates ?? [],
        redPhase: () =>
          Effect.gen(function* () {
            yield* Ref.update(redCalls, (count) => count + 1)
            if (redPhase === "fails") {
              return yield* StoryFailed.make({
                story: given.id,
                reason: StoryRedPhaseFailed.make({ message: "red phase: no test was written" })
              })
            }
            yield* checkout.write("calc.test.mjs", "test('[multiply#1]', () => {})\n")
            return { frozen: ["calc.test.mjs"], parked: [] }
          }),
        runId: `run-${process}`,
        spent: Effect.succeed(spentPerProcess)
      })
    }
    const result: Harness = {
      checkout,
      coder,
      judge,
      events,
      redCalls: Ref.get(redCalls),
      run
    }
    return result
  })

const resultFile = (checkout: MemoryCheckout, id: string) =>
  Effect.flatMap(checkout.files.read(unitResultPath(unitDir(root, id))), (text) =>
    text === undefined
      ? Effect.succeed(undefined)
      : Schema.decodeUnknownEffect(Schema.fromJsonString(UnitResult))(text)
  )

describe("a code unit", () => {
  it.effect("is accepted with one commit on the checkout's branch, tests and code together", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => right)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service)

      const result = yield* unit.run(brief)

      assert.strictEqual(result.verdict, "accepted")
      assert.strictEqual(unitExitCode(result), 0)
      const commits = yield* checkout.commits
      assert.strictEqual(commits.length, 1)
      assert.strictEqual(result.verdict === "accepted" ? result.commit : "", commits[0]?.sha)
      assert.isTrue(commits[0]?.message.startsWith("Add a multiply function to calc.mjs"))
      assert.deepStrictEqual(Object.keys(commits[0]?.tree ?? {}).sort(), [
        "README.md",
        "calc.mjs",
        "calc.test.mjs"
      ])
      assert.deepStrictEqual(yield* checkout.git.uncommittedFiles, [])
      assert.deepStrictEqual(result.frozen, ["calc.test.mjs"])
      assert.deepStrictEqual(result.changed, ["calc.mjs", "calc.test.mjs"])
      assert.deepStrictEqual(result.gates, [{ command: "node --test", passed: true, tail: "" }])
      assert.deepStrictEqual(
        result.judge.map((dimension) => dimension.id),
        ["meets", "scope", "quality"]
      )
      assert.strictEqual(result.base, "base")
      assert.strictEqual(result.runId, "run-1")
      const written = yield* resultFile(checkout, "multiply")
      assert.deepStrictEqual(written, result)
    })
  )

  it.effect("with handBack dirty is accepted and leaves its changes uncommitted", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => right)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service)

      const result = yield* unit.run({ ...brief, handBack: "dirty" })

      assert.strictEqual(result.verdict, "accepted")
      assert.isTrue(result.verdict === "accepted" && result.commit === undefined)
      assert.deepStrictEqual(yield* checkout.commits, [])
      assert.deepStrictEqual(result.changed, ["calc.mjs", "calc.test.mjs"])
      assert.deepStrictEqual(yield* checkout.git.uncommittedFiles, ["calc.mjs", "calc.test.mjs"])
    })
  )

  it.effect("asks when the judge stays below the bar, then resumes from the answer", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, (prompt) =>
        prompt.includes("use the * operator") ? right : wrong.replace("a + b\n", "a * b + 0\n")
      )
      // Below the bar on every pass of the first process, met after the answer.
      const judge = yield* judgeScoring([1, 1, 2])
      const unit = yield* harness(checkout, coder.service, judge.service)
      const asking = { ...brief, limits: { fixRounds: 1 } }

      const asked = yield* unit.run(asking)

      assert.strictEqual(asked.verdict, "question")
      assert.strictEqual(unitExitCode(asked), 2)
      assert.strictEqual(asked.verdict === "question" ? asked.question.cause : "", "judge")
      assert.deepStrictEqual(yield* checkout.commits, [])
      assert.deepStrictEqual(yield* checkout.git.uncommittedFiles, ["calc.mjs", "calc.test.mjs"])

      // The same brief without an answer: the question again, nobody called.
      const turns = (yield* coder.prompts).length
      const again = yield* unit.run(asking)
      assert.strictEqual(again.verdict, "question")
      assert.strictEqual((yield* coder.prompts).length, turns)

      const answered = yield* unit.run(asking, "use the * operator and nothing else")

      assert.strictEqual(answered.verdict, "accepted")
      assert.strictEqual(yield* unit.redCalls, 1)
      assert.strictEqual((yield* checkout.commits).length, 1)
      assert.isTrue((yield* coder.prompts).some((prompt) => prompt.includes("use the * operator")))
      // Cost adds up over the processes that worked; the one that only
      // returned the question is not charged.
      assert.strictEqual(answered.cost.total, 30)
      assert.strictEqual(answered.runId, "run-3")
    })
  )

  it.effect("fails once it has asked all the questions it may", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => wrong)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service)
      const stubborn = { ...brief, limits: { fixRounds: 1, questions: 1 } }

      const first = yield* unit.run(stubborn)
      assert.strictEqual(first.verdict === "question" ? first.question.cause : "", "gates")

      const second = yield* unit.run(stubborn, "try harder")

      assert.strictEqual(second.verdict, "failed")
      assert.strictEqual(unitExitCode(second), 3)
      assert.include(second.verdict === "failed" ? second.reason : "", "asked 1 question(s)")
      assert.deepStrictEqual(yield* checkout.commits, [])
    })
  )

  it.effect("returns its final result again without calling anyone", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => right)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service)
      const first = yield* unit.run(brief)
      const turns = (yield* coder.prompts).length

      const second = yield* unit.run(brief)

      assert.deepStrictEqual(second, first)
      assert.strictEqual((yield* coder.prompts).length, turns)
      assert.strictEqual(yield* judge.calls, 1)
      assert.strictEqual((yield* checkout.commits).length, 1)
    })
  )

  it.effect("is refused under the same id with another goal", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => right)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service)
      yield* unit.run({ ...brief, handBack: "dirty" })
      const turns = (yield* coder.prompts).length

      const refused = yield* Effect.flip(
        unit.run({ ...brief, goal: "Add a divide function to calc.mjs" })
      )

      assert.strictEqual(refused._tag, "UnitBriefChanged")
      assert.strictEqual((yield* coder.prompts).length, turns)
      // Another coder or more time is the same unit.
      const same = yield* unit.run({ ...brief, coder: "codex", limits: { fixRounds: 5 } })
      assert.strictEqual(same.verdict, "accepted")
    })
  )

  it.effect("refuses to start on a dirty checkout", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      yield* checkout.write("notes.txt", "mine")
      const coder = yield* coderWriting(checkout, () => right)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service)

      const refused = yield* Effect.flip(unit.run(brief))

      assert.strictEqual(refused._tag, "UnitCheckoutDirty")
      assert.deepStrictEqual((yield* coder.prompts).length, 0)
    })
  )

  it.effect("holds the frozen tests: a changed red test keeps the gates red", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => undefined)
      const cheating: LlmServiceShape = {
        ...coder.service,
        executeStreamWithHistory: (messages) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* checkout.write("calc.mjs", right)
              yield* checkout.write("calc.test.mjs", "test.skip('[multiply#1]', () => {})\n")
              return coder.service.executeStreamWithHistory(messages)
            })
          )
      }
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, cheating, judge.service)

      const result = yield* unit.run({ ...brief, owned: ["calc.mjs"], limits: { fixRounds: 1 } })

      assert.strictEqual(result.verdict, "question")
      const evidence = result.verdict === "question" ? result.question.evidence.join("\n") : ""
      assert.include(evidence, "frozen red test changed: calc.test.mjs")
      assert.strictEqual(yield* judge.calls, 0)
    })
  )

  it.effect("ends in failed when the red phase writes no test", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => right)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service, "fails")

      const result = yield* unit.run(brief)

      assert.strictEqual(result.verdict, "failed")
      assert.strictEqual(
        result.verdict === "failed" ? result.reason : "",
        "red phase: no test was written"
      )
      assert.strictEqual((yield* coder.prompts).length, 0)
    })
  )

  it.effect("counts the judge's tokens with the rest of the run", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => right)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service)

      yield* unit.run(brief)

      const judged = (yield* unit.events.recorded).filter(
        (event) => event._tag === "TokensUsed" && event.agent === "judge"
      )
      assert.strictEqual(judged.length, 1)
    })
  )

  it.effect("asks a fixed question when its clock runs out", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const coder = yield* coderWriting(checkout, () => right)
      const slow: LlmServiceShape = {
        ...coder.service,
        executeStreamWithHistory: (messages) =>
          Stream.unwrap(
            Effect.as(Effect.sleep("2 hours"), coder.service.executeStreamWithHistory(messages))
          )
      }
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, slow, judge.service)

      const fiber = yield* Effect.forkChild(unit.run({ ...brief, limits: { minutes: 30 } }))
      yield* TestClock.adjust("31 minutes")
      const result = yield* Fiber.join(fiber)

      assert.strictEqual(result.verdict, "question")
      const question = result.verdict === "question" ? result.question : undefined
      assert.strictEqual(question?.cause, "timeout")
      assert.include(question?.asked ?? "", "coding pass 1")
      assert.deepStrictEqual(yield* checkout.commits, [])
    })
  )
})

describe("a fix unit", () => {
  it.effect("turns its failing command green with no red phase and commits once", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, {
        ...initial,
        "calc.mjs": wrong
      })
      const coder = yield* coderWriting(checkout, () => right)
      const judge = yield* judgeScoring([2])
      const unit = yield* harness(checkout, coder.service, judge.service)
      const fix: FixBrief = {
        kind: "fix",
        id: "multiply-fix",
        failing: ["node", "--test"],
        owned: ["calc.mjs"],
        gates: [["node", "--test"]]
      }

      const result = yield* unit.run(fix)

      assert.strictEqual(result.verdict, "accepted")
      assert.strictEqual(result.kind, "fix")
      assert.strictEqual(yield* unit.redCalls, 0)
      assert.deepStrictEqual(result.frozen, [])
      assert.strictEqual((yield* checkout.commits).length, 1)
      assert.isTrue((yield* coder.prompts)[0]?.includes("Make this command pass: node --test"))
    })
  )
})
