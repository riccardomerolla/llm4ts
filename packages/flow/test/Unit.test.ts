import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { CostCell } from "@llm4ts/flow/CostLedger"
import {
  addCost,
  advance,
  briefHash,
  costOfCells,
  decodeBrief,
  noCost,
  refuseNested,
  unitExitCode,
  unitResult,
  UnitState,
  type CodeBrief,
  type ExploreBrief,
  type ReviewBrief,
  type UnitQuestion
} from "@llm4ts/flow/Unit"

const code: CodeBrief = {
  kind: "code",
  id: "multiply",
  goal: "Add a multiply function to calc.mjs",
  acceptance: ["multiply(3, 4) returns 12"],
  owned: ["calc.mjs"],
  gates: [["node", "--test"]]
}

const question: UnitQuestion = {
  cause: "judge",
  asked: "what should change?",
  options: [],
  evidence: []
}

const state = (over: Partial<ConstructorParameters<typeof UnitState>[0]> = {}): UnitState =>
  new UnitState({
    id: "multiply",
    kind: "code",
    briefHash: briefHash(code),
    base: "base",
    phase: { _tag: "Judge" },
    frozen: [],
    entries: 1,
    rounds: 0,
    judgeRounds: 0,
    questions: [],
    answers: [],
    findings: [],
    gates: [],
    judge: [],
    changed: [],
    cost: noCost,
    runs: ["run-1"],
    ...over
  })

const limits = { fixRounds: 2, questions: 3 }

describe("a unit brief", () => {
  it.effect("decodes each kind, and refuses what is not one", () =>
    Effect.gen(function* () {
      const decoded = yield* decodeBrief(JSON.stringify(code))
      assert.strictEqual(decoded.kind, "code")
      const review = yield* decodeBrief(
        JSON.stringify({ kind: "review", id: "r1", commits: "main..feature" })
      )
      assert.strictEqual(review.kind, "review")
      const explore = yield* decodeBrief(
        JSON.stringify({ kind: "explore", id: "e1", question: "Where is the cache?" })
      )
      assert.strictEqual(explore.kind, "explore")

      const refusals = [
        { ...code, acceptance: [] },
        { ...code, id: "../escape" },
        { ...code, kind: "rewrite" },
        { kind: "fix", id: "f1", owned: ["a.ts"] },
        { ...code, handBack: "push" }
      ]
      for (const refused of refusals) {
        const error = yield* Effect.flip(decodeBrief(JSON.stringify(refused)))
        assert.strictEqual(error._tag, "UnitBriefInvalid")
      }
      const notJson = yield* Effect.flip(decodeBrief("{"))
      assert.strictEqual(notJson._tag, "UnitBriefInvalid")
    })
  )

  it("hashes what the work is, not who does it or for how long", () => {
    const hash = briefHash(code)
    assert.strictEqual(
      briefHash({
        ...code,
        coder: "codex",
        limits: { fixRounds: 5, minutes: 10, questions: 1 },
        handBack: "dirty",
        swarm: "wave-1",
        readFirst: ["README.md"]
      }),
      hash
    )
    for (const changed of [
      { ...code, goal: "Add divide" },
      { ...code, acceptance: ["multiply(2, 2) returns 4"] },
      { ...code, owned: ["calc.mjs", "lib.mjs"] },
      { ...code, gates: [["pnpm", "test"]] }
    ]) {
      assert.notStrictEqual(briefHash(changed), hash)
    }
  })

  it.effect("cannot be run by an agent a unit started", () =>
    Effect.gen(function* () {
      yield* refuseNested({})
      const refused = yield* Effect.flip(refuseNested({ LLM4TS_UNIT: "outer" }))
      assert.strictEqual(refused._tag, "UnitNested")
      assert.include(refused.message, "unit outer")
    })
  )
})

describe("the unit state machine", () => {
  it("sends a change below the bar back to the coder while it has judge rounds", () => {
    const revised = advance(
      state(),
      { _tag: "JudgeRed", revise: "close the gaps", question },
      limits
    )
    assert.deepStrictEqual(revised.phase, { _tag: "Code", entry: 2, task: "close the gaps" })
    assert.strictEqual(revised.judgeRounds, 1)

    const spent = advance(
      state({ judgeRounds: 2 }),
      { _tag: "JudgeRed", revise: "close the gaps", question },
      limits
    )
    assert.strictEqual(spent.phase._tag, "Asked")
    assert.deepStrictEqual(spent.questions, [question])
  })

  it("grants the rounds again on an answer, and carries the answer into the next pass", () => {
    const asked = state({
      judgeRounds: 2,
      questions: [question],
      phase: { _tag: "Asked", resume: { _tag: "Code", task: "the task" }, question }
    })
    const answered = advance(asked, { _tag: "Answered", answer: "use the * operator" }, limits)
    assert.strictEqual(answered.judgeRounds, 0)
    assert.deepStrictEqual(answered.answers, ["use the * operator"])
    assert.strictEqual(answered.phase._tag, "Code")
    assert.include(answered.phase._tag === "Code" ? answered.phase.task : "", "use the * operator")
    assert.strictEqual(answered.phase._tag === "Code" ? answered.phase.entry : 0, 2)
  })

  it("fails instead of asking once the questions are spent", () => {
    const failed = advance(
      state({ questions: [question, question, question] }),
      { _tag: "Stuck", question, resume: { _tag: "Judge" }, rounds: 1 },
      limits
    )
    assert.strictEqual(failed.phase._tag, "Failed")
    assert.strictEqual(failed.rounds, 1)
  })

  it("stands for a result only once it is settled", () => {
    assert.isUndefined(unitResult(state(), code))
    const accepted = unitResult(state({ phase: { _tag: "Accepted", commit: "abc" } }), code)
    assert.strictEqual(accepted?.verdict, "accepted")
    assert.strictEqual(accepted === undefined ? -1 : unitExitCode(accepted), 0)
    const asked = unitResult(
      state({ phase: { _tag: "Asked", resume: { _tag: "Judge" }, question } }),
      code
    )
    assert.strictEqual(asked === undefined ? -1 : unitExitCode(asked), 2)
    const failed = unitResult(state({ phase: { _tag: "Failed", reason: "no" } }), code)
    assert.strictEqual(failed === undefined ? -1 : unitExitCode(failed), 3)
  })

  it("settles a reading unit's one phase into its kind's own verdicts", () => {
    const review: ReviewBrief = { kind: "review", id: "r1", commits: "main..feature" }
    const reviewing = state({
      kind: "review",
      briefHash: briefHash(review),
      phase: { _tag: "Review" }
    })
    const reviewed = { from: "a", to: "b", files: ["calc.mjs"] }
    const exits = (settled: UnitState, brief: ReviewBrief | ExploreBrief) => {
      const result = unitResult(settled, brief)
      return result === undefined ? undefined : [result.verdict, unitExitCode(result)]
    }
    assert.isUndefined(unitResult(reviewing, review))
    for (const [verdict, code] of [
      ["pass", 0],
      ["fail", 1]
    ] as const) {
      const settled = advance(reviewing, { _tag: "Reviewed", verdict, reviewed, rounds: 1 }, limits)
      assert.deepStrictEqual(exits(settled, review), [verdict, code])
      assert.strictEqual(settled.rounds, 1)
    }
    const unable = advance(
      reviewing,
      { _tag: "Unable", reason: "no such commit", rounds: 0 },
      limits
    )
    assert.deepStrictEqual(exits(unable, review), ["failed", 3])

    const explore: ExploreBrief = { kind: "explore", id: "e1", question: "Where?" }
    const answer = { answer: "here", anchors: [{ path: "a.ts", line: 1, note: "it" }] }
    const exploring = state({ kind: "explore", phase: { _tag: "Explore" } })
    const explored = advance(exploring, { _tag: "Explored", answer, rounds: 2 }, limits)
    assert.deepStrictEqual(exits(explored, explore), ["answered", 0])
    assert.strictEqual(explored.rounds, 2)
  })
})

describe("a unit's cost", () => {
  it("adds every seat's cells, and keeps adding over processes", () => {
    const cells = [
      CostCell.make({
        stage: "coding",
        agent: "coder",
        model: "estimated:claude-sonnet-4",
        prompt: 100,
        completion: 50,
        total: 150
      }),
      CostCell.make({
        stage: "judge",
        agent: "judge",
        model: "claude-opus",
        prompt: 10,
        completion: 5,
        total: 15,
        costUsd: 0.01
      })
    ]
    const once = costOfCells(cells)
    assert.deepStrictEqual(once.byAgent, { coder: 150, judge: 15 })
    assert.isTrue(once.estimated)
    assert.strictEqual(once.usd, 0.01)
    const twice = addCost(once, once)
    assert.strictEqual(twice.total, 330)
    assert.deepStrictEqual(twice.byAgent, { coder: 300, judge: 30 })
    assert.deepStrictEqual(addCost(noCost, noCost), noCost)
  })
})
