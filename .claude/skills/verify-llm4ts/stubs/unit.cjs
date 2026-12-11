// Responder for `llm4ts unit` (ADR 0066) in the verify sandbox. It writes the
// red tests when asked for them, then calc.mjs, and records the LLM4TS_UNIT it
// was started with outside the repository. Its judge keeps `meets` below the
// bar for a brief whose goal says "strict review" until the code carries the
// answer's marker. Its adversarial lens blocks a reviewed diff that adds a
// line with `// unsafe`, and it answers an explore unit with README.md:1.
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
  if (prompt.includes("Answer a question about the code")) {
    return JSON.stringify({
      answer: "The sandbox README is the project's only document; its first line names it.",
      anchors: [{ path: "README.md", line: 1, note: "the title line" }]
    })
  }
  if (
    prompt.includes("find reasons this change does not work") &&
    /^\+.*\/\/ unsafe/mu.test(prompt)
  ) {
    return JSON.stringify({
      issues: [
        {
          severity: "Critical",
          title: "a line is marked unsafe",
          description: "the change adds code its author marked // unsafe",
          file: "calc.mjs",
          line: 3
        }
      ],
      summary: "one blocking problem"
    })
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
