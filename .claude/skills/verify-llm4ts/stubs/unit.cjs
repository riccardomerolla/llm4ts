// Responder for `llm4ts unit` (ADR 0066) in the verify sandbox. It writes the
// red tests when asked for them, then calc.mjs, and records the LLM4TS_UNIT it
// was started with outside the repository. Its judge keeps `meets` below the
// bar for a brief whose goal says "strict review" until the code carries the
// answer's marker.
module.exports = (prompt, { fs, path }) => {
  fs.appendFileSync(
    path.join(process.env.HOME ?? "/tmp", "unit-env.log"),
    `${String(process.env.LLM4TS_UNIT)}\n`
  )
  if (prompt.includes("impartial evaluator")) {
    const code = fs.existsSync("calc.mjs") ? fs.readFileSync("calc.mjs", "utf8") : ""
    const strict = prompt.includes("strict review") && !code.includes("// answered")
    const scores = [...prompt.matchAll(/^- ([\w-]+) \(0\.\.(\d+)\)/gmu)].map((m) => ({
      name: m[1],
      score: strict && m[1] === "meets" ? 1 : Number(m[2]),
      reasoning: strict && m[1] === "meets" ? "multiply(5, 0) is not covered" : "met"
    }))
    return JSON.stringify({ scores })
  }
  if (prompt.includes("Report problems as JSON")) {
    return JSON.stringify({ issues: [], summary: "clean" })
  }
  if (prompt.includes("Red phase of the story")) {
    fs.writeFileSync(
      "calc.test.mjs",
      [
        'import test from "node:test"',
        'import assert from "node:assert"',
        'import { multiply } from "./calc.mjs"',
        'test("[multiply#1] multiply(3, 4) returns 12", () => assert.strictEqual(multiply(3, 4), 12))',
        'test("[multiply#2] multiply(5, 0) returns 0", () => assert.strictEqual(multiply(5, 0), 0))',
        ""
      ].join("\n")
    )
    return "Wrote the red tests."
  }
  const answered = prompt.includes("answered its question") ? "// answered\n" : ""
  fs.writeFileSync(
    "calc.mjs",
    "export const add = (a, b) => a + b\nexport const multiply = (a, b) => a * b\n" + answered
  )
  return "Implemented multiply."
}
