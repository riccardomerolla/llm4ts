import { assert, describe, it } from "@effect/vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { parseUnitFlags, runUnit } from "@llm4ts/runner/Unit"

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "llm4ts-unit-"))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
)

const capture = () => {
  const out: Array<string> = []
  const err: Array<string> = []
  return {
    output: {
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => err.push(text) }
    },
    stdout: () => out.join(""),
    stderr: () => err.join("")
  }
}

const codeBrief = {
  kind: "code",
  id: "multiply",
  goal: "Add a multiply function",
  acceptance: ["multiply(3, 4) returns 12"],
  owned: ["calc.mjs"]
}

/** Runs the unit flow on `brief` in a fresh directory; nothing here reaches an agent. */
const refusedWith = (brief: unknown, environment: Record<string, string> = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory
      yield* Effect.promise(() => writeFile(join(directory, "brief.json"), JSON.stringify(brief)))
      const seen = capture()
      const code = yield* runUnit({
        argv: ["--brief", "brief.json"],
        environment,
        flowDir: directory,
        workspace: directory,
        output: seen.output
      })
      return { code, stdout: seen.stdout(), stderr: seen.stderr() }
    })
  )

describe("the unit flow's arguments", () => {
  it.effect("reads the brief, the answer, --json and the repository", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* parseUnitFlags(["--brief", "b.json", "--answer=a.txt", "--json", "--repo", "r"]),
        { brief: "b.json", answer: "a.txt", json: true, repo: "r" }
      )
      for (const wrong of [[], ["--brief"], ["--brief", "b.json", "--fast"], ["task text"]]) {
        const refused = yield* Effect.flip(parseUnitFlags(wrong))
        assert.strictEqual(refused._tag, "ScriptUsage")
        assert.include(refused.message, "usage: llm4ts unit")
      }
    })
  )
})

describe("a unit refused before any agent starts", () => {
  it.effect("exits 4 under a unit's agent, whatever the brief", () =>
    Effect.gen(function* () {
      const refused = yield* refusedWith(
        { kind: "explore", id: "e1", question: "where?" },
        {
          LLM4TS_UNIT: "outer"
        }
      )
      assert.strictEqual(refused.code, 4)
      assert.include(refused.stderr, "a unit cannot launch units")
      assert.strictEqual(refused.stdout, "")
    })
  )

  it.effect("exits 4 on a brief that does not decode", () =>
    Effect.gen(function* () {
      const refused = yield* refusedWith({ ...codeBrief, acceptance: [] })
      assert.strictEqual(refused.code, 4)
      assert.include(refused.stderr, "brief:")
    })
  )

  it.effect("exits 4 on a reading unit whose agent's harness would not keep it read-only", () =>
    Effect.gen(function* () {
      const refused = yield* refusedWith({
        kind: "review",
        id: "r1",
        commits: "main..feature",
        coder: "cursor"
      })
      assert.strictEqual(refused.code, 4)
      assert.include(refused.stderr, "unit r1 writes nothing, so its agent must be read-only")
      assert.include(refused.stderr, "'cursor'")
      assert.strictEqual(refused.stdout, "")
    })
  )

  it.effect("exits 4 on a writing unit with no gates and no pack, saying what to add", () =>
    Effect.gen(function* () {
      const refused = yield* refusedWith(codeBrief)
      assert.strictEqual(refused.code, 4)
      assert.include(refused.stderr, 'add "gates"')
    })
  )
})
