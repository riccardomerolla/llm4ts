// @internal: a story's worktree, its catch-up and its merge, for Stories
/**
 * How a story meets the epic branch (ADR 0013, 0027, 0032): its worktree is
 * created or resumed from the epic, it catches up with what merged since,
 * its changes are checked against its perimeter, and it merges under a
 * lock with the epic gates run on the result, the merge undone when they
 * turn red.
 */
import type { PlainFileStoreShape } from "./Persistence.ts"
import type { StoryPlan } from "./StoryPlan.ts"
import type { StoryWorkspace } from "./StoryWorkspace.ts"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Semaphore from "effect/Semaphore"
import { mergeGateLogDir } from "./Gates.ts"
import { writeBaseline } from "./GateTriage.ts"
import type { FlowContextShape } from "./FlowContext.ts"
import { describeFlowError, type FlowError } from "./FlowError.ts"
import { Began, Info, Timed } from "./FlowEvents.ts"
import { timeEffect } from "./Timing.ts"
import { type GitToolShape } from "./GitTool.ts"
import { checkPerimeter, type PerimeterCheck } from "./Perimeter.ts"
import { loadVersioned, attemptsPath, saveVersioned } from "./Persistence.ts"
import { ReviewResult, applyTriage } from "./Review.ts"
import { storyHash, type Story } from "./StoryPlan.ts"
import {
  StoryStateVersion,
  StoryState,
  redTestsPath,
  join,
  type StoriesOptions
} from "./StoriesModel.ts"

export interface StoryIntegrationDeps {
  readonly plan: StoryPlan
  readonly options: Pick<StoriesOptions, "gates" | "stateDir" | "testGate" | "worktreeRoot">
  /** The epic checkout. */
  readonly context: Pick<FlowContextShape, "git" | "workDir">
  readonly files: PlainFileStoreShape
  readonly epicBranch: string
  readonly workspace: StoryWorkspace
}

export const makeStoryIntegration = Effect.fn("@llm4ts/flow/StoryIntegration.make")(function* (
  deps: StoryIntegrationDeps
) {
  const { plan, options, context, files, epicBranch, workspace } = deps
  const {
    statePath,
    planPath,
    notesPath,
    gateCommands,
    rootsOf,
    keyFor,
    baselineOf,
    ensureBaseline,
    epicCheckoutClean,
    laneOf
  } = workspace
  const mergeLock = yield* Semaphore.make(1)

  /**
   * Merge the story branch into the epic branch and re-gate the epic head,
   * one story at a time. Red gates undo the merge and are returned (the
   * failures the merge added); `undefined` means merged.
   */
  const integrate = (
    story: Story,
    branch: string
  ): Effect.Effect<ReviewResult | undefined, FlowError> =>
    Effect.flatMap(Clock.currentTimeMillis, (requested) =>
      Effect.andThen(
        laneOf(story).publish(Began.make({ kind: "wait", label: "merge lock" })),
        mergeLock.withPermit(
          Effect.gen(function* () {
            const lane = laneOf(story)
            // Merges are one at a time: how long this story queued for its turn.
            const turn = yield* Clock.currentTimeMillis
            yield* lane.publish(
              Timed.make({ kind: "wait", label: "merge lock", ms: turn - requested })
            )
            yield* epicCheckoutClean(story)
            const checkpoint = yield* context.git.checkpoint
            yield* timeEffect(
              lane,
              context.git.merge(branch, `${plan.epicId}: merge story ${story.id}`),
              (ms, failed) =>
                Timed.make({ kind: "merge", label: "merge", ms, ...(failed ? { failed } : {}) }),
              () => Began.make({ kind: "merge", label: "merge" })
            )
            // The whole output is kept: the reason below names only the
            // failing lines, which is not enough to tell why.
            const gate = yield* options.gates(context.workDir, lane, {
              files,
              dir: mergeGateLogDir(options.stateDir, story.id)
            })
            // Charged only with what the merge added: the head before it had
            // a baseline (run start or the previous merge). A new line green
            // on one rerun of the test gate is flaky, as in the worktree.
            const before = yield* ensureBaseline(
              checkpoint,
              Effect.succeed(ReviewResult.make({ issues: [] })),
              context.workDir
            )
            const blocking = yield* applyTriage(
              gate,
              {
                baseline: Effect.succeed(before),
                roots: rootsOf(context.workDir),
                ...(options.testGate === undefined
                  ? {}
                  : { rerunTest: options.testGate(context.workDir, lane) })
              },
              lane,
              yield* Ref.make<ReadonlySet<string>>(new Set())
            )
            if (!blocking.isClean) {
              // Never leave a red epic head for the next story to inherit.
              yield* context.git.rollback(checkpoint)
              return blocking
            }
            if (gateCommands !== undefined) {
              const mergedHead = yield* context.git.checkpoint
              yield* writeBaseline(
                files,
                options.stateDir,
                keyFor(mergedHead),
                yield* baselineOf(mergedHead, gate, context.workDir)
              )
            }
            yield* laneOf(story).publish(
              Info.make({ message: `story ${story.id}: merged into ${epicBranch}` })
            )
            return undefined
          })
        )
      )
    )

  /** The worktree and branch for a story, honouring the hash-guarded resume rules. */
  const prepareWorktree = Effect.fn("@llm4ts/flow/Stories.prepareWorktree")(function* (
    story: Story
  ): Effect.fn.Return<{ readonly state: StoryState; readonly alreadyMerged: boolean }, FlowError> {
    const hash = storyHash(story)
    const branch = `story/${plan.epicId}/${story.id}`
    const worktree = join(options.worktreeRoot, story.id)
    const path = statePath(story)
    let stored = yield* loadVersioned(files, path, StoryStateVersion, StoryState)
    if (stored !== undefined && stored.hash !== hash) {
      yield* laneOf(story).publish(
        Info.make({
          message: `story ${story.id}: plan entry changed since its branch was created; starting over`
        })
      )
      // The old worktree may already be gone (an operator cleaned up); that is
      // not a failure of this run, so removal errors are reported and dropped.
      yield* context.git
        .removeWorktree(stored.worktree, true)
        .pipe(
          Effect.catch((error) =>
            laneOf(story).publish(
              Info.make({ message: `story ${story.id}: ${describeFlowError(error)}` })
            )
          )
        )
      if (yield* context.git.branchExists(stored.branch)) {
        yield* context.git.deleteBranch(stored.branch)
      }
      // The task checkpoint belongs to the old branch: left in place, the
      // fresh branch would inherit "every task complete" and skip the coder.
      // The notes its tasks carried describe the old definition: gone too.
      yield* files.remove(planPath(story))
      yield* files.remove(attemptsPath(planPath(story)))
      yield* files.remove(notesPath(story))
      yield* files.remove(redTestsPath(options.stateDir, story.id))
      stored = undefined
    }
    if (stored !== undefined && stored.status === "merged") {
      return { state: stored, alreadyMerged: true }
    }
    if (stored === undefined) {
      yield* context.git.addWorktreeNewBranch(worktree, branch, epicBranch)
      const state = StoryState.make({ id: story.id, hash, branch, worktree, status: "started" })
      yield* saveVersioned(files, path, StoryStateVersion, StoryState, state)
      return { state, alreadyMerged: false }
    }
    // Resume: the branch exists; the worktree may not (a worktree has a
    // `.git` FILE at its root, which is how its presence is checked). A
    // worktree left under an older root moves to the current one, work and
    // all, so every story of the epic runs under the same root.
    let state = stored
    if (stored.worktree !== worktree) {
      if ((yield* files.read(join(stored.worktree, ".git"))) !== undefined) {
        yield* context.git.moveWorktree(stored.worktree, worktree)
        yield* laneOf(story).publish(
          Info.make({ message: `story ${story.id}: moved its worktree to ${worktree}` })
        )
      }
      state = StoryState.make({ ...stored, worktree })
      yield* saveVersioned(files, path, StoryStateVersion, StoryState, state)
    }
    const marker = yield* files.read(join(state.worktree, ".git"))
    if (marker === undefined) {
      yield* context.git.addWorktree(state.worktree, state.branch)
    }
    yield* laneOf(story).publish(
      Info.make({ message: `story ${story.id}: resuming ${state.branch}` })
    )
    return { state, alreadyMerged: false }
  })

  /**
   * Brings a story branch up to date with the epic branch. A story that
   * started before a dependency was re-merged (or that resumes after other
   * stories merged) would otherwise build on, and be judged against, code
   * the epic no longer has. Conflicting hunks take the epic's side: the epic
   * holds only other stories' merged work, and those paths are theirs.
   */
  const catchUp = (story: Story, git: GitToolShape): Effect.Effect<void, FlowError> =>
    Effect.gen(function* () {
      if (yield* git.isAncestor(epicBranch, "HEAD")) {
        return
      }
      if ((yield* git.uncommittedFiles).length > 0) {
        yield* git.commitAll(`${story.id}: work in progress`)
      }
      yield* git.merge(epicBranch, `${story.id}: catch up with ${epicBranch}`, {
        preferIncoming: true
      })
      yield* laneOf(story).publish(
        Info.make({ message: `story ${story.id}: caught up with ${epicBranch}` })
      )
    })

  /** The perimeter over everything the branch changed, committed or not. */
  const perimeterNow = (
    story: Story,
    git: GitToolShape
  ): Effect.Effect<PerimeterCheck, FlowError> =>
    Effect.gen(function* () {
      const committed = yield* git.changedFilesVsBase(epicBranch)
      const uncommitted = yield* git.uncommittedFiles
      return checkPerimeter([...new Set([...committed, ...uncommitted])], story)
    })

  return { integrate, prepareWorktree, catchUp, perimeterNow }
})
