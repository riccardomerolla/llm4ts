import { describe, it, assert } from "@effect/vitest"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as Schema from "effect/Schema"
import { UnitResult } from "@llm4ts/flow/Unit"
import {
  commitAll,
  failureReport,
  git,
  initRepo,
  installStub,
  makeFixture,
  runFlow,
  smokeTimeout,
  stubProgram,
  write,
  type Fixture
} from "./support/smoke.ts"

/**
 * The `unit` flow (ADR 0066) end to end: runner, seats, gates and git are
 * real; the claude CLI is a stub. It writes red tests when asked for them,
 * then the code, and records the LLM4TS_UNIT it was started with. Its judge
 * keeps `meets` below the bar until the code carries the answer's marker, so
 * one brief can end in a question and, answered, in a commit. Its
 * adversarial lens finds a blocking problem while `../strict-review` exists,
 * and it answers a question about the code with an anchor in calc.mjs.
 */
const responder = [
  "(prompt) => {",
  '  fs.appendFileSync(".unit-env", String(process.env.LLM4TS_UNIT) + "\\n")',
  '  if (prompt.includes("impartial evaluator")) {',
  '    const code = fs.existsSync("calc.mjs") ? fs.readFileSync("calc.mjs", "utf8") : ""',
  '    const strict = fs.existsSync("../strict-judge") && !code.includes("// answered")',
  "    const scores = [...prompt.matchAll(/^- ([\\w-]+) \\(0\\.\\.(\\d+)\\)/gmu)].map((m) => ({",
  "      name: m[1],",
  '      score: strict && m[1] === "meets" ? 1 : Number(m[2]),',
  '      reasoning: strict && m[1] === "meets" ? "multiply(5, 0) is not covered" : "met"',
  "    }))",
  "    return JSON.stringify({ scores })",
  "  }",
  '  if (prompt.includes("Answer a question about the code")) {',
  "    return JSON.stringify({",
  '      answer: "add is the first export of calc.mjs.",',
  '      anchors: [{ path: "calc.mjs", line: 1, note: "export const add" }]',
  "    })",
  "  }",
  '  if (prompt.includes("find reasons this change does not work") && fs.existsSync("../strict-review")) {',
  "    return JSON.stringify({",
  '      issues: [{ severity: "Critical", title: "multiply(5, 0) is untested", description: "no test", file: "calc.mjs", line: 2 }],',
  '      summary: "one problem"',
  "    })",
  "  }",
  '  if (prompt.includes("Report problems as JSON")) {',
  '    return JSON.stringify({ issues: [], summary: "clean" })',
  "  }",
  '  if (prompt.includes("Red phase of the story")) {',
  "    fs.writeFileSync(",
  '      "calc.test.mjs",',
  "      [",
  '        "import test from \\"node:test\\"",',
  '        "import assert from \\"node:assert\\"",',
  '        "import { multiply } from \\"./calc.mjs\\"",',
  '        "test(\\"[multiply#1] multiply(3, 4) returns 12\\", () => assert.strictEqual(multiply(3, 4), 12))",',
  '        ""',
  '      ].join("\\n")',
  "    )",
  '    return "Wrote the red tests."',
  "  }",
  '  const answered = prompt.includes("answered its question") ? "// answered\\n" : ""',
  "  fs.writeFileSync(",
  '    "calc.mjs",',
  '    "export const add = (a, b) => a + b\\nexport const multiply = (a, b) => a * b\\n" + answered',
  "  )",
  '  return "Implemented multiply."',
  "}"
].join("\n")

const brief = {
  kind: "code",
  id: "multiply",
  goal: "Add a multiply function to calc.mjs",
  acceptance: ["multiply(3, 4) returns 12"],
  owned: ["calc.mjs", "calc.test.mjs"],
  gates: [["node", "--test"]],
  coder: "claude"
}

const prepared = (extra: Readonly<Record<string, unknown>> = {}): Fixture => {
  const fixture = makeFixture()
  initRepo(fixture.target)
  write(fixture.target, "README.md", "# calc\n")
  write(fixture.target, "calc.mjs", "export const add = (a, b) => a + b\n")
  // The stub's own record of what it was started with stays out of git.
  write(fixture.target, ".gitignore", ".llm4ts/\n.unit-env\n")
  commitAll(fixture.target, "init")
  installStub(fixture, stubProgram(responder))
  write(fixture.root, "brief.json", JSON.stringify({ ...brief, ...extra }))
  return fixture
}

const unit = (fixture: Fixture, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  runFlow(fixture, "unit", fixture.target, { LLM4TS_TRANSCRIPT: "off", ...env }, undefined, [
    "--brief",
    join(fixture.root, "brief.json"),
    ...args
  ])

/** A checkout whose last commit adds multiply, and a reading brief beside it. */
const readable = (readingBrief: Readonly<Record<string, unknown>>): Fixture => {
  const fixture = prepared()
  write(
    fixture.target,
    "calc.mjs",
    "export const add = (a, b) => a + b\nexport const multiply = (a, b) => a * b\n"
  )
  commitAll(fixture.target, "Add multiply to calc.mjs")
  write(fixture.root, "brief.json", JSON.stringify({ coder: "claude", ...readingBrief }))
  return fixture
}

const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(UnitResult))

const commits = (fixture: Fixture): ReadonlyArray<string> =>
  git(fixture.target, "log", "--format=%s").trim().split("\n")

describe("unit flow smoke", () => {
  it(
    "accepts a code unit with one commit on the checkout's branch, its agents under LLM4TS_UNIT",
    () => {
      const fixture = prepared()

      const result = unit(fixture, ["--json"])

      assert.strictEqual(result.status, 0, failureReport("unit", result))
      const printed: unknown = JSON.parse(result.stdout)
      const written: unknown = JSON.parse(
        readFileSync(join(fixture.target, ".llm4ts/units/multiply/result.json"), "utf8")
      )
      assert.deepStrictEqual(printed, written)
      assert.deepStrictEqual(commits(fixture), ["Add a multiply function to calc.mjs", "init"])
      assert.strictEqual(git(fixture.target, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main")
      assert.strictEqual(git(fixture.target, "status", "--porcelain").trim(), "")
      assert.include(result.stdout, git(fixture.target, "rev-parse", "HEAD").trim())
      const seen = readFileSync(join(fixture.target, ".unit-env"), "utf8").trim().split("\n")
      assert.isAbove(seen.length, 2)
      assert.deepStrictEqual([...new Set(seen)], ["multiply"])
      assert.isFalse(existsSync(join(fixture.target, ".llm4ts/worktrees")))
    },
    smokeTimeout
  )

  it(
    "asks with exit 2, then resumes from the answer to one commit",
    () => {
      const fixture = prepared({ limits: { fixRounds: 1 } })
      write(fixture.root, "strict-judge", "")

      const asked = unit(fixture, [])

      assert.strictEqual(asked.status, 2, failureReport("unit", asked))
      assert.include(asked.stdout, "question (judge)")
      assert.deepStrictEqual(commits(fixture), ["init"])

      write(fixture.root, "answer.txt", "Cover multiply(5, 0) too; mark the code as answered.\n")
      const answered = unit(fixture, ["--answer", join(fixture.root, "answer.txt")])

      assert.strictEqual(answered.status, 0, failureReport("unit", answered))
      assert.deepStrictEqual(commits(fixture), ["Add a multiply function to calc.mjs", "init"])
      assert.include(readFileSync(join(fixture.target, "calc.mjs"), "utf8"), "// answered")
    },
    smokeTimeout * 2
  )

  it(
    "hands back a dirty unit uncommitted, and refuses another brief under its id",
    () => {
      const fixture = prepared({ handBack: "dirty" })

      const result = unit(fixture, [])

      assert.strictEqual(result.status, 0, failureReport("unit", result))
      assert.deepStrictEqual(commits(fixture), ["init"])
      assert.include(git(fixture.target, "status", "--porcelain"), "calc.mjs")

      write(
        fixture.root,
        "brief.json",
        JSON.stringify({ ...brief, handBack: "dirty", goal: "Add a divide function" })
      )
      const refused = unit(fixture, [])
      assert.strictEqual(refused.status, 4, failureReport("unit", refused))
      assert.include(refused.stderr, "ran on another brief")
    },
    smokeTimeout
  )

  it(
    "refuses to run under a unit's agent",
    () => {
      const fixture = prepared()

      const refused = unit(fixture, [], { LLM4TS_UNIT: "outer" })

      assert.strictEqual(refused.status, 4, failureReport("unit", refused))
      assert.include(refused.stderr, "cannot launch units")
      assert.isFalse(existsSync(join(fixture.target, ".llm4ts/units")))
    },
    smokeTimeout
  )

  it(
    "passes a review of a commit range with exit 0, and leaves the checkout as it was",
    () => {
      const fixture = readable({ kind: "review", id: "review-multiply", commits: "HEAD~1..HEAD" })
      const head = git(fixture.target, "rev-parse", "HEAD").trim()

      const result = unit(fixture, ["--json"])

      assert.strictEqual(result.status, 0, failureReport("unit", result))
      const printed = decodeResult(result.stdout)
      assert.strictEqual(printed.verdict, "pass")
      assert.deepStrictEqual(printed.verdict === "pass" && printed.reviewed.to, head)
      assert.deepStrictEqual(printed.verdict === "pass" && printed.reviewed.files, ["calc.mjs"])
      assert.strictEqual(git(fixture.target, "rev-parse", "HEAD").trim(), head)
      assert.strictEqual(git(fixture.target, "status", "--porcelain").trim(), "")
    },
    smokeTimeout
  )

  it(
    "fails a review with exit 1 on a lens's blocking finding",
    () => {
      const fixture = readable({ kind: "review", id: "review-multiply", commits: "HEAD" })
      write(fixture.root, "strict-review", "")

      const result = unit(fixture, [])

      assert.strictEqual(result.status, 1, failureReport("unit", result))
      assert.include(result.stdout, "(review): fail")
      assert.include(result.stdout, "multiply(5, 0) is untested (calc.mjs:2)")
      assert.strictEqual(git(fixture.target, "status", "--porcelain").trim(), "")
    },
    smokeTimeout
  )

  it(
    "answers an explore unit with anchors that exist",
    () => {
      const fixture = readable({ kind: "explore", id: "where-add", question: "Where is add?" })

      const result = unit(fixture, ["--json"])

      assert.strictEqual(result.status, 0, failureReport("unit", result))
      const printed = decodeResult(result.stdout)
      assert.strictEqual(printed.verdict, "answered")
      assert.deepStrictEqual(
        printed.verdict === "answered" && printed.answer.anchors.map((anchor) => anchor.path),
        ["calc.mjs"]
      )
      assert.strictEqual(git(fixture.target, "status", "--porcelain").trim(), "")
    },
    smokeTimeout
  )
})
