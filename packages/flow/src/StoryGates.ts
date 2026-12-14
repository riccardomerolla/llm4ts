// @internal: the gates of one story's worktree, for Stories
/**
 * What a change in a story's worktree must pass (ADR 0027, 0034, 0042), read
 * from the story's branch and worktree and composed by `changeGates`: the
 * target's own gates, the story's perimeter, the oracle guard over its
 * tests, the paths a side task owns, and the red tests frozen by the red
 * phase. Built once per story, with the baseline it is charged against.
 */
import { stillFrozen } from "./StoryRedTests.ts"
import type { PerimeterCheck } from "./Perimeter.ts"
import type { PlainFileStoreShape } from "./Persistence.ts"
import type { StoryWorkspace } from "./StoryWorkspace.ts"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import { changeGates, storyGateLogDir } from "./Gates.ts"
import { type FlowError } from "./FlowError.ts"
import { type GitToolShape } from "./GitTool.ts"
import { perimeterGate, taskOwnsGate } from "./Perimeter.ts"
import { loadVersioned } from "./Persistence.ts"
import { stage } from "./PlanExecution.ts"
import { ReviewIssue, ReviewResult, type GateTriageOptions } from "./Review.ts"
import { checkOracle, defaultOracleRules, parseUnifiedDiff } from "./OracleGuard.ts"
import { type Story } from "./StoryPlan.ts"
import type { StoryState } from "./StoriesModel.ts"
import {
  RedTestsVersion,
  RedTests,
  redTestsPath,
  frozenTestsGate,
  type StoriesOptions
} from "./StoriesModel.ts"

export interface StoryGatesDeps {
  readonly story: Story
  /** The story's worktree. */
  readonly state: Pick<StoryState, "worktree">
  readonly git: GitToolShape
  readonly options: Pick<
    StoriesOptions,
    "gates" | "gatesWithoutTests" | "oracleRules" | "stateDir" | "testGate"
  >
  readonly files: PlainFileStoreShape
  readonly epicBranch: string
  readonly workspace: StoryWorkspace
  readonly perimeterNow: (
    story: Story,
    git: GitToolShape
  ) => Effect.Effect<PerimeterCheck, FlowError>
  /** Where the failures a story inherited from its base are kept, for its outcome. */
  readonly inheritedByStory: Map<string, ReadonlyArray<string>>
}

export const makeStoryGates = Effect.fnUntraced(function* (deps: StoryGatesDeps) {
  const {
    story,
    state,
    git,
    options,
    files,
    epicBranch,
    workspace,
    perimeterNow,
    inheritedByStory
  } = deps
  const { ensureBaseline, gateCommands, rootsOf, laneOf, appendFindings } = workspace
  // The epic head this worktree started from: what the story may inherit.
  const storyBase = yield* git.checkpoint
  const storyBaseline = ensureBaseline(
    storyBase,
    options.gates(state.worktree, laneOf(story)),
    state.worktree
  )
  // The oracle guard over the story's whole change against the epic:
  // committed on the branch and uncommitted in the worktree (ADR 0027).
  const oracleGate = (
    target: ReviewResult,
    where: GitToolShape = git
  ): Effect.Effect<ReviewResult, FlowError> =>
    story.testsChange
      ? Effect.succeed(ReviewResult.make({ issues: [] }))
      : Effect.gen(function* () {
          const committed = yield* where.diffVsBase(epicBranch)
          const uncommitted = yield* where.diffAll
          const base = gateCommands === undefined ? undefined : (yield* storyBaseline)?.passedCount
          const issues = checkOracle(
            parseUnifiedDiff(`${committed}\n${uncommitted}`),
            { base, current: target.passed },
            options.oracleRules ?? defaultOracleRules,
            false
          )
          return ReviewResult.make({ issues, summary: issues.length === 0 ? "" : "oracle guard" })
        })
  // The red phase's tests, once written (ADR 0042): frozen for every later change.
  const redTests = yield* Ref.make(
    yield* loadVersioned(files, redTestsPath(options.stateDir, story.id), RedTestsVersion, RedTests)
  )
  /**
   * The gates in a worktree of the story: the target's, the story's
   * perimeter, the oracle guard and — for a task run aside — the paths the
   * task said it owns, against the story branch it started from.
   */
  const gatesAt = (
    workDir: string,
    where: GitToolShape,
    logDir: string,
    task?: { readonly owns: ReadonlyArray<string>; readonly from: string },
    /** False for a task with nothing to test (ADR 0067): the gates less the test command. */
    withTests = true
  ): Effect.Effect<ReviewResult, FlowError> =>
    changeGates({
      target: (withTests ? options.gates : (options.gatesWithoutTests ?? options.gates))(
        workDir,
        laneOf(story),
        { files, dir: logDir }
      ),
      perimeter: Effect.map(perimeterNow(story, where), (changed) =>
        perimeterGate([...changed.sharedReadOnly, ...changed.outside], story)
      ),
      ...(task === undefined || task.owns.length === 0
        ? {}
        : {
            owns: Effect.gen(function* () {
              const changed = new Set([
                ...(yield* where.changedFilesVsBase(task.from)),
                ...(yield* where.uncommittedFiles)
              ])
              return taskOwnsGate([...changed], task.owns)
            })
          }),
      frozen: Effect.gen(function* () {
        const red = yield* Ref.get(redTests)
        return red === undefined
          ? ReviewResult.make({ issues: [] })
          : frozenTestsGate(
              [
                ...(yield* where.changedFilesVsBase(red.commit)),
                ...(yield* where.uncommittedFiles)
              ],
              // A test released for a rewrite (ADR 0064) may change until it is frozen again.
              stillFrozen(red)
            )
      }),
      oracle: (target) => oracleGate(target, where)
    })
  const gates = gatesAt(state.worktree, git, storyGateLogDir(options.stateDir, story.id))
  const triage: GateTriageOptions = {
    baseline: storyBaseline,
    roots: rootsOf(state.worktree),
    ...(options.testGate === undefined
      ? {}
      : { rerunTest: options.testGate(state.worktree, laneOf(story)) })
  }
  if (gateCommands !== undefined) {
    // Recorded here, before the first task, so the lane says what the time goes to.
    const baseline = yield* stage(laneOf(story), `story ${story.id}: baseline gates`, storyBaseline)
    const inherited = baseline?.failingLines ?? []
    if (inherited.length > 0) {
      inheritedByStory.set(story.id, inherited)
      yield* appendFindings(
        story,
        "gate failures inherited from the base (not charged to this story)",
        ReviewResult.make({
          issues: inherited.map((line) =>
            ReviewIssue.make({ severity: "Info", title: line, description: "", origin: "base" })
          ),
          summary: ""
        })
      )
    }
  }
  return { storyBaseline, gatesAt, gates, triage, redTests }
})
