import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeMemoryPlainFileStore, saveVersioned } from "@llm4ts/flow/Persistence"
import { RedTests, RedTestsVersion, redTestsPath } from "@llm4ts/flow/Stories"
import { refreezeReleased, releaseFrozenTests, stillFrozen } from "@llm4ts/flow/StoryRedTests"
import { Story } from "@llm4ts/flow/StoryPlan"

const story = Story.make({
  id: "conto",
  title: "Current account",
  description: "Show the balance.",
  owned: ["src/conto"],
  acceptance: ["shows the balance", "lists the movements"]
})
const stateDir = "/repo/.llm4ts/epics/e"
const worktree = "/wt/conto"
const test = "src/conto/conto.test.ts"
const other = "src/conto/list.test.ts"

const setup = (text: string) =>
  Effect.gen(function* () {
    const memory = yield* makeMemoryPlainFileStore()
    const files = memory.store
    yield* files.writeAtomic(`${worktree}/${test}`, text)
    yield* saveVersioned(
      files,
      redTestsPath(stateDir, story.id),
      RedTestsVersion,
      RedTests,
      RedTests.make({ frozen: [test, other], commit: "red", parked: [] })
    )
    return { files, deps: { files, stateDir, story, worktree } }
  })

describe("releasing a frozen red test (ADR 0064)", () => {
  it.effect("a released test may change; the others stay frozen", () =>
    Effect.gen(function* () {
      const { deps } = yield* setup('it("[conto#1] a", () => {})\nit("[conto#2] b", () => {})')
      // A path that is not a frozen test of the story is ignored.
      const released = yield* releaseFrozenTests(deps, [test, "src/elsewhere.test.ts"])
      assert.deepStrictEqual(released, [test])
      const red = RedTests.make({
        frozen: [test, other],
        commit: "red",
        parked: [],
        released: [{ path: test, tags: ["[conto#1]", "[conto#2]"] }]
      })
      assert.deepStrictEqual(stillFrozen(red), [other])
      assert.deepStrictEqual(stillFrozen(undefined), [])
      // Released once: asking again releases nothing more.
      assert.deepStrictEqual(yield* releaseFrozenTests(deps, [test]), [])
      assert.deepStrictEqual(yield* releaseFrozenTests(deps, "all"), [other])
    })
  )

  it.effect("a rewrite that keeps every criterion is frozen again at a new commit", () =>
    Effect.gen(function* () {
      const { files, deps } = yield* setup('it("[conto#1] a", () => {})')
      yield* releaseFrozenTests(deps, [test])
      yield* files.writeAtomic(`${worktree}/${test}`, 'it("[conto#1] balance, directly", () => {})')
      const red = RedTests.make({
        frozen: [test, other],
        commit: "red",
        parked: [],
        released: [{ path: test, tags: ["[conto#1]"] }]
      })
      const outcome = yield* refreezeReleased({ ...deps, checkpoint: Effect.succeed("later") }, red)
      assert.strictEqual(outcome._tag, "Refrozen")
      if (outcome._tag === "Refrozen") {
        assert.strictEqual(outcome.red.commit, "later")
        assert.isUndefined(outcome.red.released)
        assert.deepStrictEqual(stillFrozen(outcome.red), [test, other])
      }
    })
  )

  it.effect("a rewrite that stops naming a criterion is refused", () =>
    Effect.gen(function* () {
      const { files, deps } = yield* setup('it("[conto#1] a", () => {})')
      yield* files.writeAtomic(`${worktree}/${test}`, 'it("no tag any more", () => {})')
      const red = RedTests.make({
        frozen: [test],
        commit: "red",
        parked: [],
        released: [{ path: test, tags: ["[conto#1]"] }]
      })
      const outcome = yield* refreezeReleased({ ...deps, checkpoint: Effect.succeed("later") }, red)
      assert.deepStrictEqual(outcome, { _tag: "Dropped", tags: ["[conto#1]"] })
    })
  )
})
