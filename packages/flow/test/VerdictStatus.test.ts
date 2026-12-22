import { assert, describe, it } from "@effect/vitest"
import { CurrentEquivSchema, EquivVector, Observations } from "@llm4ts/flow/Equiv"
import {
  countStatuses,
  programStatus,
  renderEquivReport,
  ruleVerdicts,
  type EquivVerdict
} from "@llm4ts/flow/EquivReport"
import { aggregateStatus, type VerdictStatus } from "@llm4ts/flow/Review"
import { parseRuleUniverse, renderRuleUniverse } from "@llm4ts/flow/RuleUniverse"
import { CoverageRule } from "@llm4ts/flow/SpecChecks"

const observation = Observations.record("output", { status: "POSTED" })

const verdict = (
  rule: string,
  tier: "generated" | "captured",
  outcome: "green" | "red" | "crashed" = "green"
): EquivVerdict => ({
  vector: EquivVector.make({
    schemaVersion: CurrentEquivSchema,
    program: "TRANSFER",
    id: `${rule}-${tier}`,
    tier,
    rules: [rule],
    inputs: {},
    observations: [observation]
  }),
  mismatches: outcome === "green" ? [] : [{ _tag: "Missing", expected: observation }],
  ...(outcome === "crashed" ? { crashed: true } : {})
})

describe("aggregateStatus", () => {
  it("passes only when every status is pass, and otherwise names the worst", () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<VerdictStatus>, VerdictStatus]> = [
      [["pass", "pass"], "pass"],
      [["pass", "truncated"], "truncated"],
      [["unknown", "truncated"], "truncated"],
      [["truncated", "unsupported", "unknown"], "unsupported"],
      [["unsupported", "fail", "pass"], "fail"],
      [["pass", "unknown"], "unknown"],
      // Nothing judged is not a pass.
      [[], "unknown"]
    ]
    for (const [statuses, expected] of cases) {
      assert.strictEqual(aggregateStatus(statuses), expected, statuses.join(","))
    }
  })
})

describe("rule and program statuses", () => {
  const statusOf = (verdicts: ReadonlyArray<EquivVerdict>, captured: ReadonlyArray<string> = []) =>
    ruleVerdicts(verdicts, ["R"], new Set(captured))[0]?.status

  it("accepts a generated vector unless the rule requires a captured one", () => {
    assert.strictEqual(statusOf([verdict("R", "generated")]), "pass")
    assert.strictEqual(statusOf([verdict("R", "generated")], ["R"]), "unsupported")
    assert.strictEqual(
      statusOf([verdict("R", "generated"), verdict("R", "captured")], ["R"]),
      "pass"
    )
  })

  it("keeps an unexercised rule apart unless it requires a captured vector", () => {
    assert.strictEqual(statusOf([]), "unexercised")
    assert.strictEqual(statusOf([], ["R"]), "unsupported")
  })

  it("tells a mismatch from a replay that never compared anything", () => {
    assert.strictEqual(statusOf([verdict("R", "captured", "red")], ["R"]), "fail")
    assert.strictEqual(statusOf([verdict("R", "generated", "crashed")]), "unknown")
    assert.strictEqual(
      statusOf([verdict("R", "generated", "crashed"), verdict("R", "generated", "red")]),
      "fail"
    )
  })

  it("does not pass a program without a judge verdict or with partial vectors", () => {
    const partial = EquivVector.make({ ...verdict("R", "generated").vector, truncated: true })
    assert.strictEqual(programStatus("TRANSFER", "pass", []).status, "pass")
    assert.strictEqual(programStatus("TRANSFER", undefined, []).status, "unknown")
    assert.strictEqual(programStatus("TRANSFER", "truncated", []).status, "truncated")
    const truncated = programStatus("TRANSFER", "pass", [partial])
    assert.strictEqual(truncated.status, "truncated")
    assert.include(truncated.reason, "truncated prompt")
    assert.strictEqual(programStatus("OTHER", "pass", [partial]).status, "pass")
  })

  it("reports every status by name", () => {
    const report = renderEquivReport([verdict("R", "generated")], ["R", "IDLE"], {
      requiresCaptured: new Set(["R"]),
      programs: [programStatus("TRANSFER", "truncated", [])]
    })
    assert.match(report, /\| R \| 1\/1 \| — \| unsupported \|/)
    assert.match(report, /\| IDLE .* unexercised \|/)
    assert.match(report, /\| TRANSFER \| truncated \| the judge saw only part/)
    assert.strictEqual(countStatuses(["pass", "truncated", "pass"]), "2 pass, 1 truncated")
  })
})

describe("the rule universe file", () => {
  const plain = CoverageRule.make({ name: "step", files: ".*", unit: "x" })
  const strict = CoverageRule.make({
    name: "paragraph",
    files: ".*",
    unit: "x",
    required: "captured"
  })

  it("round-trips waived units and the ones requiring captured vectors", () => {
    const text = renderRuleUniverse([plain, strict], { step: ["S1"], paragraph: ["P2", "P1"] }, [
      { unit: "P2", by: "LEGACY: dropped" }
    ])
    assert.strictEqual(
      text,
      "P1\nP2\nS1\n# waived\nP2 — waived by LEGACY: dropped\n# requires captured\nP1\nP2\n"
    )
    const parsed = parseRuleUniverse(text ?? "")
    assert.deepStrictEqual(parsed.expected, ["P1", "S1"])
    assert.deepStrictEqual(parsed.waived, ["P2"])
    assert.deepStrictEqual(parsed.requiresCaptured, new Set(["P1", "P2"]))
  })

  it("keeps the old shape when no rule requires captured vectors", () => {
    assert.strictEqual(renderRuleUniverse([plain], { step: ["S1"] }), "S1\n")
    assert.isUndefined(parseRuleUniverse("S1\n").requiresCaptured)
    assert.isUndefined(renderRuleUniverse([plain], {}))
  })
})
