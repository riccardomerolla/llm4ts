// @internal: releasing and refreezing a story's red tests, for Stories
/**
 * A story's red tests are frozen once written (ADR 0053). When the test
 * itself is what is wrong, the epic's supervisor or a person may release it
 * (ADR 0064): the story's next tasks may rewrite it, it must still name
 * every acceptance criterion it named before, and it is frozen again, at a
 * new commit, when those tasks finish.
 */
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import type { FlowError } from "./FlowError.ts"
import type { ReviewIssue } from "./ReviewModel.ts"
import { loadVersioned, saveVersioned, type PlainFileStoreShape } from "./Persistence.ts"
import { RedTests, RedTestsVersion, failed, redTestsPath } from "./StoriesModel.ts"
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
    parked: red.parked,
    ...(red.tasks === undefined ? {} : { tasks: red.tasks })
  })
  yield* saveVersioned(files, redTestsPath(stateDir, story.id), RedTestsVersion, RedTests, refrozen)
  return { _tag: "Refrozen", red: refrozen, paths: released.map((entry) => entry.path) }
})

const samePath = (found: string, frozen: string): boolean =>
  found === frozen || found.endsWith(`/${frozen}`) || frozen.endsWith(`/${found}`)

export interface ReviewReleaseDeps extends ReleaseDeps {
  readonly redTests: Ref.Ref<RedTests | undefined>
  readonly checkpoint: Effect.Effect<string, FlowError>
}

/**
 * Tests written task by task are not read before the code (ADR 0067): the
 * story's review is their first reading, so a finding a reviewer or the
 * judge places in one releases it for the fix turn that answers it. A gate's
 * finding never does: a test that fails is not a test that is wrong.
 */
export const releaseForFindings = Effect.fnUntraced(function* (
  deps: ReviewReleaseDeps,
  issues: ReadonlyArray<ReviewIssue>
): Effect.fn.Return<ReadonlyArray<string>, FlowError> {
  const held = yield* Ref.get(deps.redTests)
  if (held?.tasks === undefined) {
    return []
  }
  const named = issues.flatMap((issue) =>
    issue.lens === undefined || issue.file === undefined ? [] : [issue.file]
  )
  const wanted = stillFrozen(held).filter((path) => named.some((found) => samePath(found, path)))
  if (wanted.length === 0) {
    return []
  }
  const released = yield* releaseFrozenTests(deps, wanted)
  yield* Ref.set(
    deps.redTests,
    yield* loadVersioned(
      deps.files,
      redTestsPath(deps.stateDir, deps.story.id),
      RedTestsVersion,
      RedTests
    )
  )
  return released
})

/** Freezes again what a review's fix turn was allowed to rewrite; a dropped criterion fails the story. */
export const refreezeAfterFix = Effect.fnUntraced(function* (
  deps: ReviewReleaseDeps
): Effect.fn.Return<void, FlowError> {
  const held = yield* Ref.get(deps.redTests)
  if (held === undefined || (held.released ?? []).length === 0) {
    return
  }
  const refrozen = yield* refreezeReleased(deps, held)
  if (refrozen._tag === "Dropped") {
    return yield* failed(
      deps.story,
      "red-phase",
      `a test rewritten for the review no longer names ${refrozen.tags.join(", ")}: a rewrite may change how a test checks an outcome, never stop checking it`
    )
  }
  yield* Ref.set(deps.redTests, refrozen.red)
})
