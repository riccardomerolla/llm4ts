// @internal: releasing and refreezing a story's red tests, for Stories
/**
 * A story's red tests are frozen once written (ADR 0053). When the test
 * itself is what is wrong, the epic's supervisor or a person may release it
 * (ADR 0064): the story's next tasks may rewrite it, it must still name
 * every acceptance criterion it named before, and it is frozen again, at a
 * new commit, when those tasks finish.
 */
import * as Effect from "effect/Effect"
import type { FlowError } from "./FlowError.ts"
import { loadVersioned, saveVersioned, type PlainFileStoreShape } from "./Persistence.ts"
import { RedTests, RedTestsVersion, redTestsPath } from "./StoriesModel.ts"
import type { Story } from "./StoryPlan.ts"
import { criterionTags } from "./TestEvidence.ts"

const join = (root: string, path: string): string =>
  `${root.replace(/[\\/]+$/, "")}/${path.replace(/^[\\/]+/, "")}`

/** The red tests no change may touch right now: the frozen ones not released. */
export const stillFrozen = (red: RedTests | undefined): ReadonlyArray<string> => {
  if (red === undefined) {
    return []
  }
  const released = new Set((red.released ?? []).map((entry) => entry.path))
  return red.frozen.filter((path) => !released.has(path))
}

export interface ReleaseDeps {
  readonly files: PlainFileStoreShape
  readonly stateDir: string
  readonly story: Story
  /** The story's worktree, where the tests are read for the criteria they name. */
  readonly worktree: string
}

/**
 * Releases frozen red tests of a story for a rewrite: `paths`, or all of
 * them. Each is recorded with the criterion tags it carries now, which the
 * rewrite must keep. Returns the paths newly released; a path that is not a
 * frozen test of the story is ignored.
 */
export const releaseFrozenTests = Effect.fnUntraced(function* (
  deps: ReleaseDeps,
  paths: ReadonlyArray<string> | "all"
): Effect.fn.Return<ReadonlyArray<string>, FlowError> {
  const { files, stateDir, story, worktree } = deps
  const path = redTestsPath(stateDir, story.id)
  const red = yield* loadVersioned(files, path, RedTestsVersion, RedTests)
  if (red === undefined) {
    return []
  }
  const frozen = stillFrozen(red)
  const wanted = paths === "all" ? frozen : frozen.filter((file) => paths.includes(file))
  if (wanted.length === 0) {
    return []
  }
  const tags = criterionTags(story.id, story.acceptance)
  const released = yield* Effect.forEach(wanted, (file) =>
    Effect.map(files.read(join(worktree, file)), (text) => ({
      path: file,
      tags: tags.filter((tag) => (text ?? "").includes(tag))
    }))
  )
  yield* saveVersioned(
    files,
    path,
    RedTestsVersion,
    RedTests,
    RedTests.make({ ...red, released: [...(red.released ?? []), ...released] })
  )
  return wanted
})

/**
 * Freezes released tests again once the tasks that could rewrite them are
 * done. Returns the red tests as they now stand, or the criterion tags a
 * rewrite dropped: a released test may change how it checks an outcome,
 * never stop checking it.
 */
export const refreezeReleased = Effect.fnUntraced(function* (
  deps: ReleaseDeps & { readonly checkpoint: Effect.Effect<string, FlowError> },
  red: RedTests
): Effect.fn.Return<
  | { readonly _tag: "Refrozen"; readonly red: RedTests; readonly paths: ReadonlyArray<string> }
  | { readonly _tag: "Dropped"; readonly tags: ReadonlyArray<string> },
  FlowError
> {
  const { files, stateDir, story, worktree } = deps
  const released = red.released ?? []
  const dropped: Array<string> = []
  for (const entry of released) {
    const text = (yield* files.read(join(worktree, entry.path))) ?? ""
    dropped.push(...entry.tags.filter((tag) => !text.includes(tag)))
  }
  if (dropped.length > 0) {
    return { _tag: "Dropped", tags: [...new Set(dropped)] }
  }
  const refrozen = RedTests.make({
    frozen: red.frozen,
    commit: yield* deps.checkpoint,
    parked: red.parked
  })
  yield* saveVersioned(files, redTestsPath(stateDir, story.id), RedTestsVersion, RedTests, refrozen)
  return { _tag: "Refrozen", red: refrozen, paths: released.map((entry) => entry.path) }
})
