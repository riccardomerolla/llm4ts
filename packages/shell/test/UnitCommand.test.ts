import { assert, describe, it } from "@effect/vitest"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Result from "effect/Result"
import { dropUnit, parseUnitVerb, runUnitVerb, type UnitLaunch } from "@llm4ts/shell/UnitCommand"

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "llm4ts-unit-verb-"))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
)

/** Runs the verb with a launch that answers `code`, and keeps what it saw. */
const verb = (
  argv: ReadonlyArray<string>,
  options: {
    readonly code?: number
    readonly environment?: Record<string, string>
    readonly cwd?: string
    readonly launchFails?: boolean
  } = {}
) =>
  Effect.gen(function* () {
    const launched = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
    const errors = yield* Ref.make<ReadonlyArray<string>>([])
    const logs = yield* Ref.make<ReadonlyArray<string>>([])
    const exit = yield* Ref.make<number | undefined>(undefined)
    const launch: UnitLaunch = (repo, flowArgs) =>
      options.launchFails === true
        ? Effect.fail({ message: "untrusted project config" })
        : Effect.as(
            Ref.update(launched, (all) => [...all, [repo, ...flowArgs]]),
            options.code ?? 0
          )
    yield* runUnitVerb(argv, launch, {
      error: (line) => Ref.update(errors, (all) => [...all, line]),
      log: (line) => Ref.update(logs, (all) => [...all, line]),
      exit: (code) => Ref.set(exit, code),
      environment: options.environment ?? {},
      cwd: options.cwd ?? "/work"
    })
    return {
      launched: yield* Ref.get(launched),
      errors: (yield* Ref.get(errors)).join("\n"),
      logs: (yield* Ref.get(logs)).join("\n"),
      exit: yield* Ref.get(exit)
    }
  })

describe("llm4ts unit arguments", () => {
  it("reads a run or a drop, and nothing else", () => {
    assert.deepStrictEqual(
      parseUnitVerb(["--brief", "b.json", "--answer=a.txt", "--json", "-C", "repo"]),
      Result.succeed({ _tag: "Run", brief: "b.json", answer: "a.txt", json: true, repo: "repo" })
    )
    assert.deepStrictEqual(
      parseUnitVerb(["--drop", "multiply"]),
      Result.succeed({ _tag: "Drop", id: "multiply" })
    )
    for (const wrong of [
      [],
      ["--brief"],
      ["--drop", "x", "--brief", "b.json"],
      ["--brief", "b.json", "extra"]
    ]) {
      assert.isTrue(Result.isFailure(parseUnitVerb(wrong)), wrong.join(" "))
    }
  })
})

describe("llm4ts unit", () => {
  it.effect("starts the unit flow with absolute paths and exits with the unit's code", () =>
    Effect.gen(function* () {
      const seen = yield* verb(["--brief", "b.json", "--answer", "a.txt", "--json"], { code: 2 })
      assert.deepStrictEqual(seen.launched, [
        ["/work", "--brief", "/work/b.json", "--answer", "/work/a.txt", "--json", "--repo", "/work"]
      ])
      assert.strictEqual(seen.exit, 2)
    })
  )

  it.effect("exits 4 on a malformed call, never the question's 2", () =>
    Effect.gen(function* () {
      const seen = yield* verb(["--brief"])
      assert.strictEqual(seen.exit, 4)
      assert.include(seen.errors, "usage: llm4ts unit")
      assert.deepStrictEqual(seen.launched, [])
      const refused = yield* verb(["--brief", "b.json"], { launchFails: true })
      assert.strictEqual(refused.exit, 4)
      assert.include(refused.errors, "untrusted project config")
    })
  )

  it.effect("refuses under a unit's agent, --drop included", () =>
    Effect.gen(function* () {
      for (const argv of [
        ["--brief", "b.json"],
        ["--drop", "multiply"]
      ]) {
        const seen = yield* verb(argv, { environment: { LLM4TS_UNIT: "outer" } })
        assert.strictEqual(seen.exit, 4)
        assert.include(seen.errors, "a unit cannot launch units")
        assert.deepStrictEqual(seen.launched, [])
      }
    })
  )

  it.effect("drops one unit's folder and nothing else", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repo = yield* temporaryDirectory
        for (const id of ["multiply", "divide"]) {
          yield* Effect.promise(() =>
            mkdir(join(repo, ".llm4ts", "units", id), { recursive: true })
          )
          yield* Effect.promise(() =>
            writeFile(join(repo, ".llm4ts", "units", id, "state.json"), "{}")
          )
        }
        yield* Effect.promise(() => writeFile(join(repo, "calc.mjs"), "work in progress"))

        const seen = yield* verb(["--drop", "multiply"], { cwd: repo })

        assert.strictEqual(seen.exit, 0)
        assert.include(seen.logs, "dropped unit multiply")
        assert.deepStrictEqual(
          yield* Effect.promise(() => readdir(join(repo, ".llm4ts", "units"))),
          ["divide"]
        )
        assert.include(yield* Effect.promise(() => readdir(repo)), "calc.mjs")
        assert.include(yield* dropUnit(repo, "multiply"), "no unit multiply")
        const escape = yield* Effect.flip(dropUnit(repo, "../units"))
        assert.include(escape.message, "not a unit id")
      })
    )
  )
})
