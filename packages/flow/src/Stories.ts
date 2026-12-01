// The parallel story executor (ADR 0013). One story = one worktree on its
// own branch, created only once every predecessor has merged into the epic
// branch; the inner loop is the unchanged `implementPlanFlow`; a story
// merges back only after its judge and perimeter checks pass, and the
// target's gates run on the epic branch after every merge. Scheduling,
// gating, resume and failure policy live here; seats come from `contextFor`.
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type { TokenUsage } from "@llm4ts/core/Models"
import { BoardItem, eventedBoard } from "./BoardSync.ts"
import { makeChat } from "./Chat.ts"
import { flowReviewer, implementPlanFlow, type TaskOverrides } from "./Flow.ts"
import { storyGateLogDir, mergeGateLogDir } from "./Gates.ts"
import {
  GateBaseline,
  baselineKey,
  ensureBaseline as ensureStoredBaseline,
  failingLinesOf,
  writeBaseline
} from "./GateTriage.ts"
import type { FlowContextShape } from "./FlowContext.ts"
import {
  describeFlowError,
  rosterExhaustedPrefix,
  EpicCheckoutDirty,
  MissingDependency,
  PerimeterViolation,
  StoryFailed,
  type FlowError
} from "./FlowError.ts"
import {
  Began,
  EvidenceChecked,
  Info,
  StoryJudged,
  Timed,
  withLane,
  type FlowEventsShape
} from "./FlowEvents.ts"
import { ControlApplied, ControlRefused } from "./FlowEvents.ts"
import { decideControl, waitingFor } from "./Control.ts"
import { timeEffect, withTimedRole } from "./Timing.ts"
import { statusPaths, type GitToolShape } from "./GitTool.ts"
import {
  checkPerimeter,
  enforcePerimeter,
  isWithinPerimeter,
  perimeterGate,
  taskOwnsGate,
  type PerimeterCheck
} from "./Perimeter.ts"
import { loadVersioned, attemptsPath, makePlanStore, saveVersioned } from "./Persistence.ts"
import { Plan, Task } from "./Plan.ts"
import { stage, type AsideOutcome, type AsideRequest } from "./PlanExecution.ts"
import {
  ReviewIssue,
  ReviewResult,
  applyTriage,
  loadRepoReviewRules,
  reviewAndFixLoop,
  nonBlockingIssues,
  type GateTriageOptions
} from "./Review.ts"
import { clears, holdsBack, storyReviewPolicyOf } from "./StoryReviewPolicy.ts"
import { checkOracle, defaultOracleRules, parseUnifiedDiff } from "./OracleGuard.ts"
import { ReviewMemory } from "./Recheck.ts"
import { cachedValue, fingerprintOf } from "./ReviewCache.ts"
import { withContract, type ContractProfile } from "./AutonomyContract.ts"
import { fabricatedStatusIssues, unverifiedClaims } from "./Evidence.ts"
import type { Trailer } from "./CarriedNotes.ts"
import {
  dependentsOf,
  readyStories,
  storyHash,
  topologicalWaves,
  validateStoryPlan,
  type Story
} from "./StoryPlan.ts"
import { isOutageMessage } from "./TransientRetry.ts"
import { attr, withKindSpan } from "./Spans.ts"
import type { OutcomeStatus } from "./StoriesModel.ts"
import {
  StoryVerdict,
  StoryStateVersion,
  StoryState,
  RedTestsVersion,
  RedTests,
  redTestsPath,
  frozenTestsGate,
  EpicReportVersion,
  StoryOutcome,
  EpicReport,
  renderEpicReport,
  blockedOnSentinel,
  perimeterRules,
  gateRules,
  startingCodeOf,
  storyPrompt,
  rescuePrompt,
  redTestsNote,
  judgeRecheckLead,
  defaultPlanTasks,
  planWithinPerimeter,
  blockedRebuttal,
  watchForBlockedOn,
  deferredPath,
  reviewStatePath,
  judgeVerdictPath,
  deferredLine,
  setupRecoveryPrompt,
  launchSummary,
  join,
  Verdict,
  defaultContextChars,
  combined,
  issueLines,
  failed,
  type StorySeats,
  type StoriesOptions,
  type Interruption,
  type Completion
} from "./StoriesModel.ts"

export {
  ExcusedDimension,
  StoryVerdict,
  StoryStateVersion,
  StoryStatus,
  StoryState,
  RedTestsVersion,
  RedTests,
  redTestsPath,
  frozenTestsGate,
  EpicReportVersion,
  OutcomeStatus,
  StoryOutcome,
  EpicReport,
  renderEpicReport,
  blockedOnSentinel,
  blockedOnIn,
  perimeterRules,
  gateRules,
  startingCodeOf,
  storyPrompt,
  storyTaskPlanInstructions,
  rescuePrompt,
  redTestsNote,
  judgeRecheckLead,
  defaultPlanTasks,
  planWithinPerimeter,
  blockedRebuttal,
  BlockedVerdict,
  watchForBlockedOn,
  deferredPath,
  reviewStatePath,
  judgeVerdictPath,
  lastStoryVerdict,
  deferredLine,
  setupRecoveryPrompt,
  launchSummary
} from "./StoriesModel.ts"
export type {
  StorySeats,
  RedPhase,
  StoryWhereabouts,
  StoriesOptions,
  LaunchPicture
} from "./StoriesModel.ts"

// ---- The executor -------------------------------------------------------------

export const implementStoriesFlow = Effect.fn("@llm4ts/flow/Stories.implement")(function* (
  context: FlowContextShape,
  options: StoriesOptions
): Effect.fn.Return<EpicReport, FlowError> {
  const plan = yield* validateStoryPlan(options.plan)
  const { files } = options
  const events = context.events
  // Every board move is also an event, so the trace and the dashboard see it (ADR 0033).
  const board = eventedBoard(options.board, events)
  const epicBranch = options.epicBranch ?? `epic/${plan.epicId}`
  const concurrency = Math.max(1, options.concurrency ?? 3)
  const judgeRounds = Math.max(1, options.judgeRounds ?? 2)
  const mergeRevisions = Math.max(0, options.mergeRevisions ?? 1)
  // Parallel tasks are opt-in (ADR 0034 amendment): one coder per story unless asked.
  const taskConcurrency = Math.max(1, options.taskConcurrency ?? 1)
  const reviewRounds = Math.max(1, options.reviewRounds ?? 3)
  const statePath = (story: Story): string => join(options.stateDir, `stories/${story.id}.json`)
  const planPath = (story: Story): string => join(options.stateDir, `stories/${story.id}.plan.md`)
  /** The judge's last verdict beside a fingerprint of what it judged. */
  const judgePath = (story: Story): string => judgeVerdictPath(options.stateDir, story.id)
  /** One file per review lens, beside a fingerprint of the task and diff. */
  const reviewCacheDir = (story: Story): string =>
    join(options.stateDir, `stories/${story.id}.review`)
  /** What reviewers and the judge found, round by round, for people to read. */
  const findingsPath = (story: Story): string =>
    join(options.stateDir, `stories/${story.id}.findings.md`)
  /** What the coder's tasks learned, carried into the next task of the same story. */
  const notesPath = (story: Story): string => join(options.stateDir, `stories/${story.id}.notes.md`)
  // Gates with a memory (ADR 0027): baselines are keyed by the commit a
  // change started from, the app dir and the commands; without commands
  // nothing is recorded and every red line blocks, as before.
  const appDir = options.appDir ?? "."
  const gateCommands = options.gateCommands
  const rootsOf = (workDir: string): ReadonlyArray<string> => [join(workDir, appDir), workDir]
  const keyFor = (commit: string): string =>
    baselineKey({ baseCommit: commit, appDir, commands: gateCommands ?? [] })
  const baselineOf = (
    commit: string,
    result: ReviewResult,
    workDir: string
  ): Effect.Effect<GateBaseline> =>
    Effect.map(Clock.currentTimeMillis, (recordedAt) =>
      GateBaseline.make({
        baseCommit: commit,
        appDir,
        commands: (gateCommands ?? []).map((command) => command.join(" ")),
        failingLines: failingLinesOf(result, rootsOf(workDir)),
        ...(result.passed === undefined ? {} : { passedCount: result.passed }),
        recordedAt
      })
    )
  /** The baseline for `commit`, recording one from `run` when none is stored. */
  const ensureBaseline = (
    commit: string,
    run: Effect.Effect<ReviewResult, FlowError>,
    workDir: string
  ): Effect.Effect<GateBaseline | undefined, FlowError> =>
    gateCommands === undefined
      ? Effect.succeed(undefined)
      : ensureStoredBaseline({
          files,
          stateDir: options.stateDir,
          commit,
          appDir,
          commands: gateCommands,
          run,
          roots: rootsOf(workDir),
          now: Clock.currentTimeMillis
        })
  /** What each story inherited, for its outcome. */
  const inheritedByStory = new Map<string, ReadonlyArray<string>>()
  const findingLines = (result: ReviewResult): ReadonlyArray<string> =>
    result.issues.map((issue) => {
      const where =
        issue.file === undefined
          ? ""
          : ` (${issue.file}${issue.line === undefined ? "" : `:${issue.line}`})`
      const detail = issue.description.trim().length === 0 ? "" : `: ${issue.description.trim()}`
      return `- [${issue.severity}] ${issue.title}${where}${detail}`
    })
  const appendFindings = (
    story: Story,
    heading: string,
    result: ReviewResult
  ): Effect.Effect<void, FlowError> =>
    files.append(
      findingsPath(story),
      [
        `## ${heading}`,
        ...(result.issues.length === 0 ? ["- no issues"] : findingLines(result)),
        ""
      ].join("\n") + "\n"
    )
  /** Git's empty tree: a diff against it is a path's whole current content. */
  const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
  const revisionTitle = /^Revision \d+: /u

  /**
   * The epic checkout must hold nothing uncommitted: every merge and epic
   * gate runs there, and git refuses a merge that would overwrite a stray
   * file. A dirty checkout means a coder escaped its worktree.
   */
  const epicCheckoutClean = (story?: Story): Effect.Effect<void, FlowError> =>
    Effect.gen(function* () {
      const paths = statusPaths(yield* context.git.status)
      if (paths.length > 0) {
        return yield* EpicCheckoutDirty.make({
          checkout: context.workDir,
          paths,
          ...(story === undefined ? {} : { story: story.id })
        })
      }
    })

  /** A story's own events say so (a lane), so concurrent stories stay apart on screen. */
  const lanes = new Map<string, FlowEventsShape>()
  const laneOf = (story: Story): FlowEventsShape => {
    const known = lanes.get(story.id)
    if (known !== undefined) {
      return known
    }
    const lane = withLane(events, { lane: story.id })
    lanes.set(story.id, lane)
    return lane
  }

  yield* epicCheckoutClean()
  yield* stage(events, "epic branch", context.git.checkoutOrCreate(epicBranch))
  if (gateCommands !== undefined) {
    // The gates as the epic head stands: what every story may inherit.
    const epicHead = yield* context.git.checkpoint
    yield* ensureBaseline(epicHead, options.gates(context.workDir, events), context.workDir)
  }

  const waves = topologicalWaves(plan)
  const waveOf = (id: string): string | undefined => {
    const index = waves.findIndex((wave) => wave.includes(id))
    return index < 0 ? undefined : `${index + 1}`
  }
  yield* board.plan(
    plan.stories.map((story) => {
      const wave = waveOf(story.id)
      return BoardItem.make({
        id: story.id,
        title: story.title,
        status: "planned",
        ...(wave === undefined ? {} : { wave })
      })
    })
  )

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

  /** Everything that happens inside a story's worktree: plan, implement, judge, perimeter. */
  const implementStory = Effect.fn("@llm4ts/flow/Stories.implementStory")(function* (
    story: Story,
    state: StoryState,
    /** The epic gates' failures after the story's last merge: run as a revision task. */
    mergeFailure?: ReviewResult
  ): Effect.fn.Return<
    {
      readonly judge: string | undefined
      /** Its branch had no changes and the judge found its code already on the epic. */
      readonly inPlace: boolean
      readonly totals: TokenUsage | undefined
      readonly executor: string | undefined
    },
    FlowError,
    Scope.Scope
  > {
    const seats = yield* options.contextFor(state.worktree, {
      label: story.id,
      ...(state.executor === undefined ? {} : { prefer: state.executor })
    })
    const roster = seats.context.roster
    const coderExecutor = roster === undefined ? undefined : yield* roster.executor
    if (coderExecutor !== undefined && coderExecutor !== state.executor) {
      yield* saveVersioned(
        files,
        statePath(story),
        StoryStateVersion,
        StoryState,
        StoryState.make({ ...state, executor: coderExecutor })
      )
    }
    const blocked = yield* Ref.make<string | undefined>(undefined)
    const pushbacks = yield* Ref.make(0)
    const storyContext: FlowContextShape = {
      ...seats.context,
      coder: watchForBlockedOn(seats.context.coder, blocked)
    }
    const git = storyContext.git
    const watchedSeats: StorySeats = { ...seats, context: storyContext }
    const extra = options.system === undefined ? undefined : yield* options.system(story)
    const contractProfile: ContractProfile =
      options.contract ??
      (coderExecutor === undefined ? undefined : roster?.contractOf?.(coderExecutor)) ??
      "full"
    const system = withContract(
      [
        perimeterRules(story, { plan, worktree: state.worktree, epicCheckout: context.workDir }),
        gateRules,
        extra
      ]
        .filter((part): part is string => part !== undefined && part.trim().length > 0)
        .join("\n\n"),
      contractProfile
    )
    /** What the coder claimed to have run and did not, task by task, for the judge. */
    const evidenceNotes: Array<string> = []
    /** Findings left for a follow-up round (ADR 0031), written when the story finishes. */
    const deferred: Array<string> = []
    const checkEvidence = (
      task: Task,
      trailer: Trailer,
      startedAt: number
    ): Effect.Effect<void, FlowError> =>
      Effect.gen(function* () {
        const calls =
          options.toolCalls === undefined ? undefined : yield* options.toolCalls(story, startedAt)
        const confidence =
          trailer.confidence === undefined ? {} : { confidence: trailer.confidence }
        if (calls === undefined) {
          yield* laneOf(story).publish(
            EvidenceChecked.make({
              task: task.title,
              claimed: trailer.verified.length,
              unverified: 0,
              unchecked: true,
              lane: story.id,
              ...confidence
            })
          )
          return
        }
        const unverified = unverifiedClaims(trailer.verified, calls)
        yield* laneOf(story).publish(
          EvidenceChecked.make({
            task: task.title,
            claimed: trailer.verified.length,
            unverified: unverified.length,
            lane: story.id,
            ...confidence
          })
        )
        if (unverified.length > 0) {
          evidenceNotes.push(
            `task "${task.title}": claimed ${unverified.map((command) => `\`${command}\``).join(", ")} — no tool call ran it`
          )
          yield* appendFindings(
            story,
            `evidence "${task.title}" — ${unverified.length} claimed command(s) never ran`,
            ReviewResult.make({ issues: fabricatedStatusIssues(unverified), summary: "" })
          )
        }
        if (trailer.confidence === "low") {
          evidenceNotes.push(`task "${task.title}": the coder said confidence: low`)
        }
      })
    const prompt = storyPrompt(story)

    // Catch up before setup: the epic may have changed the manifest too.
    yield* catchUp(story, git)
    if (options.setup !== undefined) {
      const setup = options.setup(state.worktree, laneOf(story))
      yield* stage(
        laneOf(story),
        `story ${story.id}: setup`,
        options.setupAgent !== true
          ? setup
          : setup.pipe(
              Effect.catch((error) =>
                isOutageMessage(error.message)
                  ? Effect.fail(error)
                  : Effect.gen(function* () {
                      yield* laneOf(story).publish(
                        Info.make({
                          message: `story ${story.id}: setup failed; the coder gets one turn to make the worktree ready`
                        })
                      )
                      const chat = yield* makeChat(seats.context.coder, {
                        system,
                        events: laneOf(story),
                        agent: "coder"
                      })
                      yield* chat.ask(setupRecoveryPrompt(error.message))
                      yield* setup.pipe(
                        Effect.catch((again) =>
                          Effect.fail(
                            failed(
                              story,
                              `setup still fails after the coder's turn:\n${again.message}\n(first failure:\n${error.message})`
                            )
                          )
                        )
                      )
                    })
              )
            )
      )
    }

    // The target's gates plus the perimeter: a stray path is a gate failure
    // the task review loop hands back to the coder before anything commits.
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
            const base =
              gateCommands === undefined ? undefined : (yield* storyBaseline)?.passedCount
            const issues = checkOracle(
              parseUnifiedDiff(`${committed}\n${uncommitted}`),
              { base, current: target.passed },
              options.oracleRules ?? defaultOracleRules,
              false
            )
            return ReviewResult.make({ issues, summary: issues.length === 0 ? "" : "oracle guard" })
          })
    // The red phase's tests, once written (ADR 0042): frozen for every later change.
    let redTests = yield* loadVersioned(
      files,
      redTestsPath(options.stateDir, story.id),
      RedTestsVersion,
      RedTests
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
      task?: { readonly owns: ReadonlyArray<string>; readonly from: string }
    ): Effect.Effect<ReviewResult, FlowError> =>
      Effect.gen(function* () {
        const target = yield* options.gates(workDir, laneOf(story), { files, dir: logDir })
        const changed = yield* perimeterNow(story, where)
        const owned =
          task === undefined || task.owns.length === 0
            ? ReviewResult.make({ issues: [] })
            : taskOwnsGate(
                [
                  ...new Set([
                    ...(yield* where.changedFilesVsBase(task.from)),
                    ...(yield* where.uncommittedFiles)
                  ])
                ],
                task.owns
              )
        const frozen =
          redTests === undefined
            ? ReviewResult.make({ issues: [] })
            : frozenTestsGate(
                [
                  ...(yield* where.changedFilesVsBase(redTests.commit)),
                  ...(yield* where.uncommittedFiles)
                ],
                redTests.frozen
              )
        return combined(
          combined(
            combined(
              combined(
                target,
                perimeterGate([...changed.sharedReadOnly, ...changed.outside], story)
              ),
              yield* oracleGate(target, where)
            ),
            owned
          ),
          frozen
        )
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
      const baseline = yield* stage(
        laneOf(story),
        `story ${story.id}: baseline gates`,
        storyBaseline
      )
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

    const coderTurn = (text: string): Effect.Effect<string, FlowError> =>
      Effect.flatMap(makeChat(storyContext.coder, { system, events, agent: "coder" }), (chat) =>
        chat.ask(text)
      )

    const commitGreen = (message: string, why: string): Effect.Effect<void, FlowError> =>
      Effect.gen(function* () {
        const reported = yield* Ref.make<ReadonlySet<string>>(new Set())
        const regated = yield* applyTriage(yield* gates, triage, laneOf(story), reported)
        if (!regated.isClean) {
          return yield* failed(story, `gates broke ${why}:\n${issueLines(regated)}`)
        }
        yield* git.commitAll(`${story.id}: ${message}`)
      })

    /**
     * Runs `effect`; a BLOCKED_ON the plan or the verifier refutes sends the
     * coder back once with the reason, then `resume` runs. Any other claim —
     * or a second one — ends the story as a typed MissingDependency.
     */
    const guarded = <A>(
      effect: Effect.Effect<A, FlowError>,
      resume: Effect.Effect<void, FlowError>
    ): Effect.Effect<void, FlowError> =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(effect)
        const need = yield* Ref.get(blocked)
        if (need === undefined) {
          if (Exit.isFailure(exit)) {
            return yield* Effect.failCause(exit.cause)
          }
          return
        }
        const missing = MissingDependency.make({ story: story.id, need })
        if ((yield* Ref.get(pushbacks)) > 0) {
          return yield* missing
        }
        let rebuttal = blockedRebuttal(plan, story, need)
        if (rebuttal === undefined && options.verifyBlocked !== undefined) {
          const verdict = yield* withTimedRole(
            "verifier",
            options.verifyBlocked(story, need, state.worktree, watchedSeats)
          ).pipe(Effect.catch(() => Effect.succeed(undefined)))
          rebuttal = verdict === undefined || verdict.real ? undefined : verdict.reason
        }
        if (rebuttal === undefined) {
          return yield* missing
        }
        yield* Ref.set(blocked, undefined)
        yield* Ref.update(pushbacks, (count) => count + 1)
        yield* laneOf(story).publish(
          Info.make({ message: `story ${story.id}: BLOCKED_ON rejected — ${rebuttal}` })
        )
        yield* coderTurn(
          [
            `You stopped with "${blockedOnSentinel} ${need}".`,
            "That claim was checked against the epic's plan and rejected:",
            rebuttal,
            "",
            "It is not a missing dependency. Continue the story inside your owned paths until it is",
            `complete, then stop. Use ${blockedOnSentinel} only for work another story owns that is`,
            "absent from your working tree."
          ].join("\n")
        )
        const again = yield* Ref.get(blocked)
        if (again !== undefined) {
          return yield* MissingDependency.make({ story: story.id, need: again })
        }
        yield* commitGreen("continue after a rejected BLOCKED_ON", "after a rejected BLOCKED_ON")
        yield* guarded(resume, Effect.void)
      })

    /**
     * Stray paths go back before a judge sees the branch: first the coder is
     * asked to move or revert them, then whatever is left is restored from
     * the epic branch — a deterministic rule never needs a judge round.
     */
    const repairPerimeter: Effect.Effect<void, FlowError> = Effect.gen(function* () {
      const first = yield* perimeterNow(story, git)
      if (isWithinPerimeter(first)) {
        return
      }
      const violation = PerimeterViolation.make({
        story: story.id,
        outside: first.outside,
        sharedReadOnly: first.sharedReadOnly
      })
      yield* guarded(
        coderTurn(
          [
            violation.message,
            "",
            "Put each of these paths back as it is on the epic branch (restore a changed file, delete",
            "a file you created there). Work that belongs to this story moves into your owned paths.",
            "Then stop."
          ].join("\n")
        ),
        Effect.void
      )
      const second = yield* perimeterNow(story, git)
      if (!isWithinPerimeter(second)) {
        const stray = [...second.sharedReadOnly, ...second.outside]
        yield* git.restorePaths(epicBranch, stray)
        yield* laneOf(story).publish(
          Info.make({
            message: `story ${story.id}: restored ${stray.length} path(s) outside its perimeter from ${epicBranch}: ${stray.join(", ")}`
          })
        )
      }
      yield* git.commitAll(`${story.id}: put paths outside the perimeter back`)
    })

    // How strictly this story is reviewed, decided once (ADR 0031, 0044, 0061).
    const policy = storyReviewPolicyOf(story, options)

    /** A revision task on the story's own plan, run by the task loop like any other. */
    const appendRevision = (subject: string, lead: string, verdict: ReviewResult) =>
      Effect.gen(function* () {
        const store = makePlanStore(files)
        const current = yield* store.load(planPath(story))
        if (current === undefined) {
          return
        }
        const number = current.tasks.filter((task) => revisionTitle.test(task.title)).length + 1
        yield* store.save(
          planPath(story),
          Plan.make({
            ...current,
            tasks: [
              ...current.tasks,
              Task.make({
                title: `Revision ${number}: ${subject}`,
                description: [
                  lead,
                  "Close these gaps without weakening any test and without leaving your owned paths:",
                  issueLines(verdict)
                ].join("\n")
              })
            ]
          })
        )
      })

    // Test-first (ADR 0042): the red tests before any task is planned, once.
    // A story whose task plan exists already ran it, or predates it.
    if (
      options.redPhase !== undefined &&
      redTests === undefined &&
      (yield* files.read(planPath(story))) === undefined
    ) {
      const red = yield* stage(
        laneOf(story),
        `story ${story.id}: red tests`,
        options.redPhase(story, watchedSeats, state.worktree, system, laneOf(story))
      )
      if ((yield* git.uncommittedFiles).length > 0) {
        yield* git.commitAll(`${story.id}: red tests`)
      }
      redTests = RedTests.make({
        frozen: [...red.frozen],
        commit: yield* git.checkpoint,
        parked: [...red.parked]
      })
      yield* saveVersioned(
        files,
        redTestsPath(options.stateDir, story.id),
        RedTestsVersion,
        RedTests,
        redTests
      )
    }

    const planTasks = options.planTasks ?? defaultPlanTasks
    // Taken after catch-up and setup: the code as the first task finds it.
    const startingCode = yield* startingCodeOf(
      story,
      git,
      files,
      state.worktree,
      options.contextChars ?? defaultContextChars
    )
    const taskSystem = [system, startingCode]
      .filter((part): part is string => part !== undefined)
      .join("\n\n")
    /** Tasks merged in from beside the held coder this run: the story's gates rerun after them. */
    let mergedAside = 0
    /**
     * A ready task beside the held coder (ADR 0034): a coder free now, a
     * worktree on its own branch from the story branch, the task's whole
     * body there — coder, review, gates with its `Owns:` — then a merge
     * into the story branch while no task runs at home. Anything short of
     * a clean merge hands the task back to the held coder; a conflict
     * hands it back to run after the others.
     */
    const runAside = (
      request: AsideRequest,
      run: (at: FlowContextShape, overrides: TaskOverrides) => Effect.Effect<void, FlowError>
    ): Effect.Effect<AsideOutcome, FlowError> => {
      const { node } = request
      const where = join(options.worktreeRoot, `${story.id}.task-${node.index}`)
      const branch = `${state.branch}--task-${node.index}`
      const lane = laneOf(story)
      const said = (message: string) =>
        lane.publish(Info.make({ message: `story ${story.id}: task ${node.index} ${message}` }))
      const cleanUp = Effect.gen(function* () {
        yield* context.git.removeWorktree(where, true).pipe(Effect.ignore)
        if (yield* context.git.branchExists(branch).pipe(Effect.orElseSucceed(() => false))) {
          yield* context.git.deleteBranch(branch).pipe(Effect.ignore)
        }
      })
      const attempt = Effect.gen(function* () {
        // No disk work while no coder is free: the held coder takes the task.
        if (roster !== undefined && (yield* roster.available("coder")) === 0) {
          return "declined" as const
        }
        // A previous run's leftovers go first.
        yield* cleanUp
        yield* context.git.addWorktreeNewBranch(where, branch, state.branch)
        // The coder is held for the work only: its slot is free again before
        // the merge waits for the story's coder to finish its own task.
        const blockedOn = yield* Effect.scoped(
          Effect.gen(function* () {
            const asideSeats = yield* options.contextFor(where, {
              label: `${story.id}#t${node.index}`,
              ifFree: true
            })
            const asideRoster = asideSeats.context.roster
            yield* request.announce({
              ...(asideRoster === undefined
                ? {}
                : {
                    ...(yield* Effect.map(asideRoster.executor, (executor) =>
                      executor === undefined ? {} : { executor }
                    )),
                    ...(asideRoster.clone === undefined
                      ? {}
                      : yield* Effect.map(asideRoster.clone, (clone) =>
                          clone === undefined ? {} : { clone }
                        ))
                  })
            })
            if (options.setup !== undefined) {
              yield* options.setup(where, lane)
            }
            const asideBlocked = yield* Ref.make<string | undefined>(undefined)
            const asideContext: FlowContextShape = {
              ...asideSeats.context,
              coder: watchForBlockedOn(asideSeats.context.coder, asideBlocked)
            }
            const asideGit = asideContext.git
            const asideSystem = [
              withContract(
                [
                  perimeterRules(story, { plan, worktree: where, epicCheckout: context.workDir }),
                  gateRules,
                  extra,
                  node.owns.length === 0
                    ? undefined
                    : `This task owns ${node.owns.join(", ")}: another task of this story may be changing other files right now, so change nothing else.`
                ]
                  .filter((part): part is string => part !== undefined && part.trim().length > 0)
                  .join("\n\n"),
                contractProfile
              ),
              startingCode
            ]
              .filter((part): part is string => part !== undefined)
              .join("\n\n")
            yield* run(asideContext, {
              lint: gatesAt(
                where,
                asideGit,
                join(storyGateLogDir(options.stateDir, story.id), `task-${node.index}`),
                { owns: node.owns, from: state.branch }
              ),
              triage: {
                baseline: storyBaseline,
                roots: rootsOf(where),
                ...(options.testGate === undefined
                  ? {}
                  : { rerunTest: options.testGate(where, lane) })
              },
              // Its tool calls are on its own lane's transcript, not the story's.
              onTaskReply: undefined,
              system: asideSystem
            })
            return yield* Ref.get(asideBlocked)
          })
        )
        if (blockedOn !== undefined) {
          yield* said("stopped on BLOCKED_ON aside; the story's coder takes it")
          return "declined" as const
        }
        return yield* request.exclusive(
          Effect.gen(function* () {
            yield* git.merge(branch, `${story.id}: merge task ${node.index} (${node.task.title})`)
            mergedAside += 1
            yield* said(`merged from beside the story's coder`)
            return "merged" as const
          })
        )
      })
      return Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => cleanUp)
          return yield* attempt
        })
      ).pipe(
        Effect.catch((error) =>
          error._tag === "MergeConflict"
            ? Effect.as(
                said("conflicted merging back; the story's coder runs it last"),
                "conflict" as const
              )
            : error._tag === "RosterExhausted"
              ? Effect.succeed("declined" as const)
              : Effect.as(
                  said(
                    `could not finish aside (${error.message.split("\n")[0] ?? ""}); the story's coder takes it`
                  ),
                  "declined" as const
                )
        )
      )
    }
    const implementTasks = implementPlanFlow(storyContext, {
      store: makePlanStore(files),
      planPath: planPath(story),
      plan: planWithinPerimeter(
        plan,
        story,
        (text) =>
          stage(
            laneOf(story),
            `story ${story.id}: plan tasks`,
            planTasks(watchedSeats, story, text)
          ),
        [prompt, ...redTestsNote(redTests?.frozen ?? [])].join("\n"),
        laneOf(story)
      ),
      system: taskSystem,
      chatPerTask: true,
      ...(taskConcurrency > 1
        ? { parallel: { concurrency: taskConcurrency, aside: runAside } }
        : {}),
      carry: {
        read: files.read(notesPath(story)),
        write: (notes) => files.writeAtomic(notesPath(story), notes)
      },
      checkoutBranch: false,
      lint: gates,
      triage,
      ...(options.fix === undefined ? {} : { fix: options.fix }),
      // A story's final state is judged and gated downstream (judge round,
      // perimeter check, epic gates), so a task the coder finds already
      // satisfied — without saying the exact sentinel — must not sink the
      // story: the option exists for pipelines shaped like this one.
      noopTaskPolicy: "complete",
      // A lens's answer is kept beside the task and diff it answered, so a
      // rerun over the same change asks nothing; every round is written to
      // the story's findings log for people to read.
      // Reviewing per story (ADR 0044), a task runs on its gates alone.
      ...(policy.at === "story"
        ? { reviewers: [] }
        : { reviewCache: { files, dir: reviewCacheDir(story) } }),
      onReview: (task, round, result, settled) =>
        Effect.gen(function* () {
          // A settled round's leftovers are deferred, not dropped: when the
          // rounds ran out, blocking ones too, since the task commits anyway.
          const left = settled && policy.leftovers === "defer" ? result.issues : []
          for (const issue of left) {
            deferred.push(deferredLine(`review "${task.title}"`, issue))
          }
          yield* appendFindings(
            story,
            `review "${task.title}" round ${round} — ${
              result.isClean ? "clean" : `${result.issues.length} issue(s)`
            }${settled ? (left.length === 0 ? "" : ", deferred") : ", fixing"}`,
            result
          )
        }),
      onTaskReply: (task, _reply, trailer, startedAt) => checkEvidence(task, trailer, startedAt),
      // The repository's own review rules ride along as one extra lens
      // (ADR 0027 decision 9), read from the epic checkout.
      ...(policy.at === "story" ? {} : { repoRules: loadRepoReviewRules(files, context.workDir) }),
      ...(options.votes === undefined ? {} : { votes: options.votes }),
      ...(options.fixer === undefined ? {} : { fixer: options.fixer }),
      ...(options.stall === undefined ? {} : { stall: options.stall }),
      ...(policy.at === "story" || policy.taskLenses === undefined
        ? {}
        : { reviewers: policy.taskLenses }),
      ...(options.maxRounds === undefined ? {} : { maxRounds: options.maxRounds }),
      ...(policy.settle === "blocking" ? { settle: policy.settle } : {})
    })
    if (mergeFailure !== undefined) {
      // The tasks run again: what the story review remembered no longer holds.
      yield* files.remove(reviewStatePath(options.stateDir, story.id))
      // The branch already caught up with the epic above: the gates in the
      // worktree now see the combination that was red after the merge.
      yield* appendRevision(
        "make the epic gates green after merging",
        [
          `The story "${story.title}" was merged into ${epicBranch} and the epic's gates went red, so the merge was undone.`,
          `Your branch now includes everything merged into ${epicBranch} since you started: the failures`,
          "come from your change combined with that work. Fix them on your side."
        ].join("\n"),
        mergeFailure
      )
    }
    yield* guarded(implementTasks, implementTasks)
    // Tasks merged in from beside the held coder were each green alone: the
    // story's gates now run on them together, and red goes back to the
    // story's coder as a revision, as a red epic merge does (ADR 0034).
    for (let revision = 0; mergedAside > 0; revision += 1) {
      mergedAside = 0
      const reported = yield* Ref.make<ReadonlySet<string>>(new Set())
      const together = yield* stage(
        laneOf(story),
        `story ${story.id}: gates after parallel tasks`,
        Effect.flatMap(gates, (result) => applyTriage(result, triage, laneOf(story), reported))
      )
      if (together.isClean) {
        break
      }
      if (revision >= mergeRevisions) {
        return yield* failed(
          story,
          `its gates are red with its parallel tasks merged together:\n${issueLines(together)}`
        )
      }
      yield* appendRevision(
        "make the story gates green after merging its parallel tasks",
        `Tasks of the story "${story.title}" ran at the same time and were merged together; the gates are red on the result.`,
        together
      )
      yield* guarded(implementTasks, implementTasks)
    }

    // Other stories may have merged while this one ran: judge the branch
    // against the epic as it is now.
    yield* catchUp(story, git)
    yield* repairPerimeter

    // A judge finding becomes a revision task on the story's own plan, run by
    // the task loop like any other: coder, review, gates, commit.
    const addRevision = (verdict: ReviewResult, empty: boolean): Effect.Effect<void, FlowError> =>
      appendRevision(
        "close the judge's findings",
        empty
          ? `The story "${story.title}" has no changes yet, and what it must provide is not all in place on the epic branch.`
          : `The story "${story.title}" was judged short of done.`,
        verdict
      )

    /**
     * One judge round over the story's branch: the verdict, published on the
     * lane, logged in the findings and kept beside a fingerprint of what was
     * judged. `empty` says the branch had no changes, so its owned code was
     * judged instead.
     */
    const judgeOnce = (
      judge: NonNullable<StoriesOptions["judge"]>,
      round: number,
      /** Its own standing findings when this run re-checks a fix (ADR 0061). */
      prior: ReadonlyArray<ReviewIssue> = []
    ): Effect.Effect<{ readonly verdict: ReviewResult; readonly empty: boolean }, FlowError> =>
      Effect.gen(function* () {
        const diff = yield* git.diffVsBase(epicBranch)
        // No changes is not a failure by itself: the story's code may already
        // be on the epic (an earlier story or run put it there). Judge that
        // code instead: the owned paths against the empty tree.
        const empty = diff.trim().length === 0
        const judgedCode = empty ? yield* git.diffVsBaseScoped(emptyTree, story.owned, false) : diff
        // What the coder claimed and could not show travels with the subject
        // (ADR 0027 decision 6): the judge weighs the code knowing the
        // story's own account of its testing is not evidence.
        const subject = [
          // A re-check is held to what it found before (ADR 0061): the judge
          // closes its own findings instead of scoring the story afresh.
          ...judgeRecheckLead(prior),
          ...(evidenceNotes.length === 0
            ? []
            : [
                "Evidence notes from the run (not part of the diff):",
                ...evidenceNotes.map((note) => `- ${note}`),
                ""
              ]),
          judgedCode
        ].join("\n")
        // The verdict is kept beside a fingerprint of what was judged: a
        // rerun that finds the same diff gets the same answer without a
        // model call, and the last verdict is on disk to read. Only the
        // first round reuses it; a later round follows a revision and asks.
        // The round is an EVALUATOR span (ADR 0026): the verdict's scores and
        // findings land on it, so a trace shows why a story was sent back.
        const judged = yield* withKindSpan(
          `story ${story.id}: judge ${round}`,
          { kind: "EVALUATOR" },
          Effect.gen(function* () {
            const outcome =
              empty && subject.trim().length === 0
                ? // Nothing to judge is decided here, not asked of a model.
                  {
                    value: ReviewResult.make({
                      issues: [
                        ReviewIssue.make({
                          severity: "Critical",
                          title: `nothing exists yet under ${story.owned.join(", ")}`,
                          description: "The story's owned paths are empty on the epic branch."
                        })
                      ],
                      summary: `judge:${story.id}`
                    }),
                    reused: false
                  }
                : yield* cachedValue(
                    files,
                    judgePath(story),
                    Verdict,
                    fingerprintOf([
                      empty ? "code" : "diff",
                      subject,
                      story.id,
                      story.title,
                      story.description,
                      story.provides.join("\n"),
                      // Absent for the default bar: verdicts stored before 2.52 stay valid.
                      ...(options.judgeBar === undefined ? [] : [options.judgeBar])
                    ]),
                    withTimedRole(
                      "judge",
                      judge(story, subject, watchedSeats, empty ? "code" : "diff")
                    ),
                    { reuse: round === 1 }
                  )
            const scored = outcome.value instanceof StoryVerdict ? outcome.value.dimensions : []
            yield* Effect.annotateCurrentSpan({
              "llm4ts.judge.cleared": outcome.value.isClean,
              "llm4ts.judge.reused": outcome.reused,
              ...Object.fromEntries(scored.map((d) => [`llm4ts.judge.${d.id}`, d.score]))
            })
            const now = yield* Clock.currentTimeNanos
            yield* Effect.option(Effect.currentSpan).pipe(
              Effect.map((span) => {
                if (span._tag === "Some") {
                  for (const issue of outcome.value.issues) {
                    span.value.event("judge finding", now, {
                      title: issue.title,
                      severity: issue.severity
                    })
                  }
                }
              })
            )
            return outcome
          })
        )
        const verdict = judged.value
        if (judged.reused) {
          yield* laneOf(story).publish(
            Info.make({
              lane: story.id,
              message: `judge round ${round}: reused the verdict for an unchanged ${empty ? "code" : "diff"}`
            })
          )
        }
        yield* appendFindings(
          story,
          `judge round ${round} — ${verdict.isClean ? "cleared" : "not cleared"}${
            verdict instanceof StoryVerdict
              ? ` (${verdict.dimensions.map((d) => `${d.id} ${d.score}/${d.max}`).join(", ")})`
              : ""
          }${judged.reused ? ", reused" : ""}`,
          verdict
        )
        yield* laneOf(story).publish(
          StoryJudged.make({
            lane: story.id,
            round,
            cleared: verdict.isClean,
            issues: verdict.issues.length,
            dimensions: verdict instanceof StoryVerdict ? verdict.dimensions : []
          })
        )
        return { verdict, empty }
      })

    /**
     * The rescue (ADR 0054): the story's last round left `standing` open, so
     * the judge's agent takes the coder's seat for one turn, then the gates
     * and one judge verdict decide. Undefined when no rescue is configured;
     * the story's note when it cleared; the story fails otherwise.
     */
    const rescue = (
      standing: ReviewResult,
      why: string,
      round: number
    ): Effect.Effect<string | undefined, FlowError> =>
      Effect.gen(function* () {
        const rescuer = storyContext.rescuer
        if (options.rescue !== true || rescuer === undefined) {
          return undefined
        }
        yield* laneOf(story).publish(
          Info.make({
            lane: story.id,
            message: `story ${story.id}: ${why}; the judge's agent takes the coder's seat for one rescue turn`
          })
        )
        yield* stage(
          laneOf(story),
          `story ${story.id}: rescue`,
          Effect.flatMap(makeChat(rescuer, { system, events, agent: "rescuer" }), (chat) =>
            chat.ask(rescuePrompt(story, why, standing))
          )
        )
        if ((yield* git.uncommittedFiles).length > 0) {
          yield* git.commitAll(`${story.id}: rescue`)
        }
        yield* repairPerimeter
        const reported = yield* Ref.make<ReadonlySet<string>>(new Set())
        const regated = yield* applyTriage(yield* gates, triage, laneOf(story), reported)
        if (!regated.isClean) {
          return yield* failed(
            story,
            `${why}; the rescue left its gates red:\n${issueLines(regated)}`
          )
        }
        if (options.judge === undefined) {
          return "gates green after a rescue"
        }
        const { verdict } = yield* judgeOnce(options.judge, round)
        if (!clears(policy, verdict)) {
          return yield* failed(
            story,
            `${why}; judge not cleared after a rescue:\n${issueLines(verdict)}`
          )
        }
        const waiting = nonBlockingIssues(verdict)
        for (const issue of waiting) {
          deferred.push(deferredLine(`judge after rescue`, issue))
        }
        return `judge cleared after a rescue (round ${round}${
          waiting.length === 0 ? "" : `, ${waiting.length} finding(s) deferred`
        })`
      })

    /**
     * The story review (ADR 0044): every lens and the judge on the story's
     * diff, one fix turn per round, re-checks after the first. Returns the
     * judge's note; fails the story when the judge is still not cleared.
     */
    const reviewStory = (): Effect.Effect<string | undefined, FlowError> =>
      Effect.gen(function* () {
        const statePath = reviewStatePath(options.stateDir, story.id)
        const repoRules = yield* loadRepoReviewRules(files, context.workDir)
        const lenses = [...policy.lenses, ...(repoRules === undefined ? [] : [repoRules])]
        const judge = options.judge
        const latest = yield* Ref.make<ReviewResult | undefined>(undefined)
        const lastStanding = yield* Ref.make<ReviewResult | undefined>(undefined)
        // The fix turn is a fresh chat: it gets the story and where each finding points.
        const storyFixPrompt = (prompt: string, standing: ReviewResult | undefined): string => {
          const located = (standing?.issues ?? []).flatMap((issue) =>
            issue.file === undefined
              ? []
              : [
                  `- ${issue.title} (${issue.lens ?? "gates"}): ${issue.file}${
                    issue.line === undefined ? "" : `:${issue.line}`
                  }`
                ]
          )
          return [
            `Story ${story.id}: ${story.title}`,
            story.description,
            ...(story.acceptance.length === 0
              ? []
              : ["Done when:", ...story.acceptance.map((line) => `- ${line}`)]),
            "",
            prompt,
            ...(located.length === 0 ? [] : ["", "Where the findings point:", ...located])
          ].join("\n")
        }
        const judgeRuns = yield* Ref.make(0)
        const lastRound = yield* Ref.make(0)
        // A judge that scores `provides` at 0 is owed a piece no fix turn writes.
        const missingPiece = (verdict: ReviewResult | undefined): verdict is StoryVerdict =>
          verdict instanceof StoryVerdict &&
          verdict.dimensions.some((d) => d.id === "provides" && d.score <= 0)
        const result = yield* reviewAndFixLoop({
          reviewers: lenses,
          reviewerService: flowReviewer(storyContext),
          coder: yield* makeChat(storyContext.coder, { system, events, agent: "coder" }),
          taskTitle: `story ${story.id}: ${story.title}`,
          currentDiff: git.diffVsBase(epicBranch),
          events: storyContext.events,
          lint: gates,
          triage,
          maxRounds: reviewRounds,
          ...(policy.settle === "blocking" ? { settle: policy.settle } : {}),
          ...(options.fix === undefined ? {} : { fix: options.fix }),
          cache: { files, dir: reviewCacheDir(story) },
          fixWith: (prompt) =>
            Effect.gen(function* () {
              const verdict = yield* Ref.get(latest)
              if (missingPiece(verdict)) {
                // Used once: a later round's fix answers that round, not this verdict.
                yield* Ref.set(latest, undefined)
                yield* addRevision(verdict, false)
                yield* guarded(implementTasks, implementTasks)
                yield* catchUp(story, git)
                yield* repairPerimeter
                return ""
              }
              // A BLOCKED_ON from the fix turn stops the story like a task's would.
              yield* guarded(
                coderTurn(storyFixPrompt(prompt, yield* Ref.get(lastStanding))),
                Effect.void
              )
              yield* git.commitAll(`${story.id}: story review fixes`)
              return ""
            }),
          onRound: (round, standing, settled) =>
            Effect.andThen(
              Effect.andThen(Ref.set(lastRound, round), Ref.set(lastStanding, standing)),
              appendFindings(
                story,
                `story review round ${round} — ${
                  standing.isClean ? "clean" : `${standing.issues.length} issue(s)`
                }${settled ? "" : ", fixing"}`,
                standing
              )
            ),
          recheck: {
            extra:
              judge === undefined
                ? []
                : [
                    {
                      name: "judge",
                      review: (_diff, prior) =>
                        Effect.gen(function* () {
                          const round = yield* Ref.updateAndGet(judgeRuns, (n) => n + 1)
                          const { verdict } = yield* judgeOnce(judge, round, prior)
                          yield* Ref.set(latest, verdict)
                          return verdict
                        })
                    }
                  ],
            memory: {
              load: Effect.map(files.read(statePath), (text) => {
                if (text === undefined) return undefined
                try {
                  return Schema.decodeUnknownSync(ReviewMemory)(JSON.parse(text))
                } catch {
                  // An unreadable state starts the review over.
                  return undefined
                }
              }),
              save: (memory) =>
                files.writeAtomic(
                  statePath,
                  JSON.stringify(Schema.encodeSync(ReviewMemory)(memory), null, 2)
                )
            }
          }
        })
        const rounds = yield* Ref.get(lastRound)
        const reviewed = result.issues
        // Lenses and the judge always name themselves: a finding with no
        // lens is a gate's (target gates, oracle, perimeter, frozen tests).
        const gateOpen = reviewed.filter((issue) => issue.lens === undefined)
        const judgeOpen = reviewed.filter(
          (issue) => issue.lens === "judge" && holdsBack(policy, issue)
        )
        const roundsRan = `${rounds} story review round${rounds === 1 ? "" : "s"}`
        const rescued =
          gateOpen.length === 0 && judgeOpen.length === 0
            ? undefined
            : yield* rescue(
                ReviewResult.make({ issues: [...gateOpen, ...judgeOpen] }),
                gateOpen.length > 0
                  ? `its gates are still red after ${roundsRan}`
                  : `judge not cleared after ${roundsRan}`,
                (yield* Ref.get(judgeRuns)) + 1
              )
        // A rescue that cleared the story answered the gates and the judge.
        const left =
          rescued === undefined
            ? reviewed
            : reviewed.filter((issue) => issue.lens !== undefined && issue.lens !== "judge")
        const gateLeft = left.filter((issue) => issue.lens === undefined)
        if (gateLeft.length > 0) {
          return yield* failed(
            story,
            `its gates are still red after ${rounds} story review round${rounds === 1 ? "" : "s"}:\n${issueLines(
              ReviewResult.make({ issues: gateLeft })
            )}`
          )
        }
        const judgeLeft = left.filter((issue) => issue.lens === "judge" && holdsBack(policy, issue))
        if (judgeLeft.length > 0) {
          return yield* failed(
            story,
            `judge not cleared after ${rounds} story review round${rounds === 1 ? "" : "s"}:\n${issueLines(
              ReviewResult.make({ issues: judgeLeft })
            )}`
          )
        }
        const waiting = policy.leftovers === "defer" ? left : []
        for (const issue of waiting) {
          deferred.push(deferredLine("story review", issue))
        }
        // A foundation story's non-blocking findings are carried whoever raised them.
        const carried =
          policy.leftovers === "defer"
            ? []
            : left.filter((issue) => policy.leftovers === "carry" || issue.lens !== "judge")
        // Rounds that ran out still owe a fix (ADR 0061): what the lenses left
        // open becomes one last revision task, run and gated by the task loop
        // like a retro's, and is not reviewed again. Info findings and a
        // foundation story's leftovers are only logged.
        const owed =
          policy.leftovers === "revise" ? carried.filter((issue) => issue.severity !== "Info") : []
        const logged = carried.filter((issue) => !owed.includes(issue))
        if (logged.length > 0) {
          yield* appendFindings(
            story,
            policy.leftovers === "carry"
              ? "carried: foundation story"
              : "carried: review rounds ran out",
            ReviewResult.make({ issues: logged })
          )
        }
        if (owed.length > 0) {
          const open = ReviewResult.make({ issues: owed })
          yield* appendRevision(
            "close the review's open findings",
            `The review of the story "${story.title}" ran out of rounds with these findings open.`,
            open
          )
          yield* guarded(implementTasks, implementTasks)
          yield* catchUp(story, git)
          yield* repairPerimeter
          yield* appendFindings(story, "closed by a last revision, not reviewed again", open)
        }
        return (
          rescued ??
          (judge === undefined
            ? undefined
            : `judge cleared (story review round ${rounds}${
                waiting.length === 0 ? "" : `, ${waiting.length} finding(s) deferred`
              })`)
        )
      })

    let judgeNote: string | undefined
    let inPlace = false
    const storyDiff = policy.at === "story" ? yield* git.diffVsBase(epicBranch) : ""
    if (policy.at === "story" && storyDiff.trim().length > 0) {
      judgeNote = yield* stage(laneOf(story), `story ${story.id}: review`, reviewStory())
    } else if (options.judge !== undefined) {
      const judge = options.judge
      for (let round = 1; round <= judgeRounds; round += 1) {
        const { verdict, empty } = yield* judgeOnce(judge, round)
        // Deferring, a verdict with nothing blocking clears: what it found
        // waits for the follow-up round instead of another revision.
        if (clears(policy, verdict)) {
          const waiting = nonBlockingIssues(verdict)
          for (const issue of waiting) {
            deferred.push(deferredLine(`judge round ${round}`, issue))
          }
          inPlace = empty
          judgeNote = `${empty ? "verified already in place" : "judge cleared"} (round ${round}${
            waiting.length === 0 ? "" : `, ${waiting.length} finding(s) deferred`
          })`
          break
        }
        if (round >= judgeRounds) {
          const revisions = `${round - 1} revision${round === 2 ? "" : "s"}`
          const rescued = yield* rescue(
            verdict,
            empty
              ? `the story's code is not in place after ${revisions}`
              : `judge not cleared after ${revisions}`,
            round + 1
          )
          if (rescued !== undefined) {
            judgeNote = rescued
            break
          }
          return yield* failed(
            story,
            empty
              ? `the story's code is not in place after ${revisions}, and its branch has no changes:\n${issueLines(verdict)}`
              : `judge not cleared after ${revisions}:\n${issueLines(verdict)}`
          )
        }
        yield* addRevision(verdict, empty)
        yield* guarded(implementTasks, implementTasks)
        yield* catchUp(story, git)
        yield* repairPerimeter
      }
    }

    const changed = yield* git.changedFilesVsBase(epicBranch)
    yield* enforcePerimeter(changed, story)
    if (policy.leftovers === "defer") {
      // A merge revision adds to what the story's first run deferred.
      if (mergeFailure !== undefined) {
        const earlier = yield* files.read(deferredPath(options.stateDir, story.id))
        deferred.unshift(...(earlier ?? "").split("\n").filter((line) => line.startsWith("- [")))
      }
      yield* deferred.length === 0
        ? files.remove(deferredPath(options.stateDir, story.id))
        : files.writeAtomic(
            deferredPath(options.stateDir, story.id),
            [`# Deferred from ${story.id}: ${story.title}`, "", ...new Set(deferred), ""].join("\n")
          )
    }
    const totals = seats.totals === undefined ? undefined : yield* seats.totals
    const history = roster === undefined ? [] : yield* roster.history
    return {
      judge: judgeNote,
      inPlace,
      totals,
      executor: history.length === 0 ? undefined : history.join(" → ")
    }
  })

  const runStory = Effect.fn("@llm4ts/flow/Stories.runStory")(function* (
    story: Story
  ): Effect.fn.Return<StoryOutcome, FlowError> {
    yield* board.start(story.id)
    const { state, alreadyMerged } = yield* prepareWorktree(story)
    if (alreadyMerged) {
      yield* laneOf(story).publish(
        Info.make({ message: `story ${story.id}: already merged; skipping` })
      )
      return StoryOutcome.make({
        id: story.id,
        title: story.title,
        status: "done",
        branch: state.branch,
        judge: "merged on a previous run"
      })
    }
    let result = yield* Effect.scoped(implementStory(story, state))
    for (let revision = 0; ; revision += 1) {
      if (result.inPlace) {
        // Verified already on the epic: there is nothing to merge or re-gate.
        yield* laneOf(story).publish(
          Info.make({ message: `story ${story.id}: verified already in place; nothing to merge` })
        )
        break
      }
      const red = yield* integrate(story, state.branch)
      if (red === undefined) {
        break
      }
      const logs = red.issues.flatMap((issue) =>
        issue.logPath === undefined ? [] : [issue.logPath]
      )
      const why = `${issueLines(red)}${logs.length === 0 ? "" : `\nfull output: ${logs.join(", ")}`}`
      if (revision >= mergeRevisions) {
        return yield* failed(
          story,
          `epic gates failed after merging${
            revision === 0 ? "" : ` (after ${revision} merge revision${revision === 1 ? "" : "s"})`
          }; merge undone:\n${why}`
        )
      }
      yield* appendFindings(story, `epic gates after merging — red, merge undone; revising`, red)
      yield* laneOf(story).publish(
        Info.make({
          message: `story ${story.id}: epic gates red after merging; merge undone, sending it back to catch up and fix (merge revision ${revision + 1} of ${mergeRevisions})`
        })
      )
      result = yield* Effect.scoped(implementStory(story, state, red))
    }
    const last = result.executor?.split(" → ").at(-1)
    yield* saveVersioned(
      files,
      statePath(story),
      StoryStateVersion,
      StoryState,
      StoryState.make({
        ...state,
        status: "merged",
        ...(last === undefined ? {} : { executor: last })
      })
    )
    yield* files.remove(reviewStatePath(options.stateDir, story.id))
    const inherited = inheritedByStory.get(story.id)
    return StoryOutcome.make({
      id: story.id,
      title: story.title,
      status: "done",
      branch: state.branch,
      ...(result.judge === undefined ? {} : { judge: result.judge }),
      ...(result.executor === undefined ? {} : { executor: result.executor }),
      ...(result.totals === undefined ? {} : { estimatedTokens: result.totals.total }),
      ...(result.totals?.costUsd === undefined ? {} : { estimatedCostUsd: result.totals.costUsd }),
      ...(inherited === undefined ? {} : { inherited })
    })
  })

  /** A story's run as a completion — failures become outcomes, never fiber deaths. */
  // One trace per story (ADR 0026): the story span roots it, linked to the
  // run's span, and every span under it — tasks, model calls, tools, gates —
  // carries the story, the epic and the run's session.
  const storySpanAttributes = (story: Story): Readonly<Record<string, unknown>> => ({
    [attr.story]: story.id,
    [attr.epic]: plan.epicId,
    ...(context.trace === undefined
      ? {}
      : { [attr.session]: context.trace.runId, [attr.run]: context.trace.runId })
  })
  const annotated = <A, E, R>(
    story: Story,
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<A, E, R> =>
    Object.entries(storySpanAttributes(story)).reduce(
      (acc, [key, value]) => Effect.annotateSpans(key, value)(acc),
      effect
    )
  const attempt = (story: Story): Effect.Effect<Completion> =>
    annotated(
      story,
      stage(
        laneOf(story),
        `story ${story.id}`,
        // A story that ends failed starts its review over next time (ADR 0044).
        Effect.tapError(runStory(story), () =>
          Effect.ignore(files.remove(reviewStatePath(options.stateDir, story.id)))
        ),
        {
          kind: "AGENT",
          root: true,
          attributes: storySpanAttributes(story)
        }
      )
    ).pipe(
      Effect.map((outcome): Completion => ({ story, outcome })),
      Effect.catch((error) =>
        Effect.gen(function* () {
          const reason = describeFlowError(error)
          const path = statePath(story)
          const stored = yield* loadVersioned(files, path, StoryStateVersion, StoryState).pipe(
            Effect.catch(() => Effect.succeed(undefined))
          )
          if (stored !== undefined && stored.status !== "merged") {
            yield* saveVersioned(
              files,
              path,
              StoryStateVersion,
              StoryState,
              StoryState.make({ ...stored, status: "failed" })
            ).pipe(Effect.ignore)
          }
          const interruption: Interruption | undefined =
            error._tag === "EpicCheckoutDirty" ||
            error._tag === "RosterExhausted" ||
            reason.includes(rosterExhaustedPrefix)
              ? "halt"
              : isOutageMessage(reason)
                ? "outage"
                : undefined
          const completion: Completion = {
            story,
            outcome: StoryOutcome.make({
              id: story.id,
              title: story.title,
              status: "failed",
              reason,
              ...(stored === undefined ? {} : { branch: stored.branch })
            }),
            ...(interruption === undefined ? {} : { interruption })
          }
          return completion
        })
      )
    )

  const outcomes = yield* Ref.make<ReadonlyArray<StoryOutcome>>([])
  const running = yield* Ref.make<ReadonlySet<string>>(new Set())
  const completions = yield* Queue.unbounded<Completion>()

  const progress = Effect.gen(function* () {
    const known = yield* Ref.get(outcomes)
    const byStatus = (status: OutcomeStatus): ReadonlySet<string> =>
      new Set(known.filter((outcome) => outcome.status === status).map((outcome) => outcome.id))
    return {
      done: byStatus("done"),
      failed: byStatus("failed"),
      waiting: byStatus("waiting"),
      skipped: byStatus("skipped"),
      running: yield* Ref.get(running)
    }
  })

  const record = (outcome: StoryOutcome): Effect.Effect<void> =>
    Ref.update(outcomes, (current) => [...current, outcome])

  /** Dependents of a failed story go on hold: they run once it is fixed and rerun. */
  const holdDependents = (story: Story): Effect.Effect<void, FlowError> =>
    Effect.gen(function* () {
      const current = yield* progress
      for (const id of dependentsOf(plan, story.id)) {
        const dependent = plan.story(id)
        if (
          dependent === undefined ||
          current.done.has(id) ||
          current.failed.has(id) ||
          current.skipped.has(id) ||
          current.waiting.has(id)
        ) {
          continue
        }
        const reason = waitingFor(story.id)
        yield* record(StoryOutcome.make({ id, title: dependent.title, status: "waiting", reason }))
        yield* board.wait(id, reason)
      }
    })

  /** Why no further story may start in this run; stories already running finish. */
  let halted: string | undefined
  /** The last launch summary said, so a picture is told once, when it changes. */
  let toldLaunch: string | undefined
  /** Stories retried once after the serving engine recovered. */
  const recovered = new Set<string>()
  /** The fiber of each running story, so a skip can interrupt it. */
  const fibers = new Map<string, Fiber.Fiber<void>>()

  // ---- Control inbox (ADR 0057) ---------------------------------------------
  const control = options.control
  const controlRunId = context.trace?.runId ?? "run"
  const controlEpic = options.controlEpic ?? plan.epicId
  const forget = (ids: ReadonlySet<string>): Effect.Effect<void> =>
    Ref.update(outcomes, (current) => current.filter((outcome) => !ids.has(outcome.id)))
  // A command is for the run live when it was written: what a run finds at
  // its start, or leaves at its end, expires.
  const expireControl =
    control === undefined
      ? Effect.void
      : Effect.gen(function* () {
          for (const command of yield* control.pending(controlEpic)) {
            yield* control.receipt(controlEpic, {
              id: command.id,
              runId: controlRunId,
              outcome: "expired"
            })
          }
        })
  const applyControl =
    control === undefined
      ? Effect.void
      : Effect.gen(function* () {
          for (const command of yield* control.pending(controlEpic)) {
            const current = yield* progress
            const known = yield* Ref.get(outcomes)
            const decision = decideControl(
              plan,
              {
                done: current.done,
                failed: current.failed,
                skipped: current.skipped,
                running: current.running,
                waiting: new Map(
                  known.flatMap((outcome) =>
                    outcome.status === "waiting"
                      ? [[outcome.id, outcome.reason ?? ""] as const]
                      : []
                  )
                ),
                ...(halted === undefined ? {} : { halted })
              },
              command.command
            )
            const told = {
              id: command.id,
              command: command.command._tag,
              story: command.command.story,
              by: command.by
            }
            let refusal = decision._tag === "Refused" ? decision.reason : undefined
            if (decision._tag === "Skip" && decision.interrupt) {
              const fiber = fibers.get(decision.story)
              if (fiber !== undefined) {
                yield* Fiber.interrupt(fiber)
                // It ended on its own first: its result is in the queue.
                if (Exit.isSuccess(yield* Fiber.await(fiber))) {
                  refusal = `story ${decision.story} finished before it could be skipped`
                }
              }
            }
            if (refusal !== undefined) {
              yield* control.receipt(controlEpic, {
                id: command.id,
                runId: controlRunId,
                outcome: "refused",
                reason: refusal
              })
              yield* events.publish(ControlRefused.make({ ...told, reason: refusal }))
              continue
            }
            if (decision._tag === "Retry") {
              yield* forget(new Set([decision.story, ...decision.release]))
            }
            if (decision._tag === "Skip") {
              const story = plan.story(decision.story)
              if (story !== undefined) {
                fibers.delete(story.id)
                yield* Ref.update(running, (set) => {
                  const next = new Set(set)
                  next.delete(story.id)
                  return next
                })
                yield* forget(new Set([story.id]))
                yield* record(
                  StoryOutcome.make({
                    id: story.id,
                    title: story.title,
                    status: "skipped",
                    reason: decision.reason
                  })
                )
                yield* board.skip(story.id, decision.reason)
                yield* holdDependents(story)
              }
            }
            yield* control.receipt(controlEpic, {
              id: command.id,
              runId: controlRunId,
              outcome: "applied"
            })
            yield* events.publish(
              ControlApplied.make({
                ...told,
                ...(decision._tag === "Skip" ? { reason: decision.reason } : {})
              })
            )
          }
        })

  yield* expireControl

  yield* Effect.scoped(
    Effect.gen(function* () {
      while (true) {
        yield* applyControl
        /** The roster's coder capacity when a ready story was left waiting for it. */
        let starvedAt: number | undefined
        if (halted === undefined) {
          const current = yield* progress
          const ready = readyStories(plan, current)
          // With a roster, never run more stories than the round has coder
          // slots: each running story holds one. Capacity, not the slots free
          // this instant — a review or judge call holding a slot for a moment
          // must not keep a story from starting; its lease waits for that call.
          // With nothing running, launch one anyway — its lease waits for the
          // first executor to come back (ADR 0019).
          const capacity =
            context.roster === undefined
              ? Number.POSITIVE_INFINITY
              : yield* context.roster.capacity("coder")
          const budget = Math.min(concurrency, capacity) - current.running.size
          const slots =
            current.running.size === 0 && ready.length > 0 ? Math.max(1, budget) : budget
          const launching = ready.slice(0, Math.max(0, slots))
          for (const story of launching) {
            yield* Ref.update(running, (set) => new Set([...set, story.id]))
            fibers.set(
              story.id,
              yield* Effect.forkScoped(
                attempt(story).pipe(
                  Effect.flatMap((completion) => Queue.offer(completions, completion)),
                  Effect.asVoid
                )
              )
            )
          }
          if (
            context.roster !== undefined &&
            ready.length > launching.length &&
            current.running.size + launching.length < concurrency
          ) {
            starvedAt = capacity
          }
          // Say why fewer stories run than the cap allows: a plan that
          // chains its stories looks exactly like a scheduler that stalled.
          const started = new Set([...current.running, ...launching.map((story) => story.id)])
          const said = launchSummary({
            epicId: plan.epicId,
            running: started.size,
            concurrency,
            ...(context.roster === undefined ? {} : { capacity }),
            readyWaiting: ready.length - launching.length,
            blocked: plan.stories.flatMap((story) =>
              current.done.has(story.id) ||
              current.failed.has(story.id) ||
              current.waiting.has(story.id) ||
              started.has(story.id) ||
              ready.includes(story)
                ? []
                : [
                    {
                      id: story.id,
                      on: story.dependsOn.filter((dependency) => !current.done.has(dependency))
                    }
                  ]
            )
          })
          if (said !== undefined && said !== toldLaunch) {
            yield* events.publish(Info.make({ message: said }))
          }
          toldLaunch = said
        }
        if ((yield* Ref.get(running)).size === 0) {
          break
        }
        // A story waiting only for coder capacity starts as soon as the round
        // grows (an executor back from a cooldown, a health probe, a resume),
        // not when the next running story happens to end.
        const roster = context.roster
        const completed = Effect.map(Queue.take(completions), Option.some)
        const grown =
          starvedAt === undefined || roster === undefined
            ? completed
            : Effect.raceFirst(
                completed,
                Effect.as(roster.capacityChanged("coder", starvedAt), Option.none<Completion>())
              )
        // With an inbox, the wait also ends every poll interval, and the top
        // of the loop reads the commands.
        const next: Option.Option<Completion> = yield* control === undefined
          ? grown
          : Effect.raceFirst(
              grown,
              Effect.as(Effect.sleep(options.controlPollMs ?? 2000), Option.none<Completion>())
            )
        if (Option.isNone(next)) {
          continue
        }
        const completion = next.value
        fibers.delete(completion.story.id)
        yield* Ref.update(running, (set) => {
          const next = new Set(set)
          next.delete(completion.story.id)
          return next
        })
        const reason = completion.outcome.reason ?? "failed"
        if (completion.interruption === "outage" && halted === undefined) {
          if (options.awaitRecovery !== undefined && !recovered.has(completion.story.id)) {
            recovered.add(completion.story.id)
            yield* laneOf(completion.story).publish(
              Info.make({
                message: `story ${completion.story.id}: the serving engine is down; waiting for it to recover, then retrying the story`
              })
            )
            const back = yield* Effect.result(options.awaitRecovery(reason))
            if (back._tag === "Success") {
              // Not recorded: the story is ready again and relaunches.
              continue
            }
            halted = `the serving engine did not recover (${describeFlowError(back.failure)})`
          } else {
            halted = `the serving engine is down: ${reason}`
          }
        }
        if (completion.interruption === "halt" && halted === undefined) {
          halted = reason
        }
        yield* record(completion.outcome)
        const outcome = completion.outcome
        if (outcome.status === "done") {
          yield* board.complete(outcome.id, {
            ...(outcome.branch === undefined ? {} : { branch: outcome.branch }),
            ...(outcome.judge === undefined && outcome.executor === undefined
              ? {}
              : {
                  detail: [
                    outcome.judge,
                    outcome.executor === undefined ? undefined : `coder ${outcome.executor}`
                  ]
                    .filter((part): part is string => part !== undefined)
                    .join(" · ")
                }),
            ...(outcome.estimatedTokens === undefined
              ? {}
              : { estimatedTokens: outcome.estimatedTokens }),
            ...(outcome.estimatedCostUsd === undefined
              ? {}
              : { estimatedCostUsd: outcome.estimatedCostUsd })
          })
        } else {
          yield* board.fail(outcome.id, outcome.reason ?? "failed")
          if (options.failFast === true) {
            return yield* StoryFailed.make({
              story: outcome.id,
              reason: outcome.reason ?? "failed"
            })
          }
          yield* holdDependents(completion.story)
        }
      }
    })
  )

  yield* expireControl

  if (halted !== undefined) {
    const stopped = halted
    yield* events.publish(
      Info.make({ message: `epic ${plan.epicId}: stopped launching stories — ${stopped}` })
    )
    const known = new Set((yield* Ref.get(outcomes)).map((outcome) => outcome.id))
    for (const story of plan.stories) {
      if (known.has(story.id)) {
        continue
      }
      const reason = `not started: ${stopped}`
      yield* record(
        StoryOutcome.make({ id: story.id, title: story.title, status: "waiting", reason })
      )
      yield* board.wait(story.id, reason)
    }
  }

  const recorded = yield* Ref.get(outcomes)
  const ordered = plan.stories.flatMap((story) => {
    const outcome = recorded.find((candidate) => candidate.id === story.id)
    return outcome === undefined ? [] : [outcome]
  })
  const report = EpicReport.make({
    epicId: plan.epicId,
    epicBranch,
    estimated: true,
    stories: ordered
  })
  yield* saveVersioned(
    files,
    join(options.stateDir, "report.json"),
    EpicReportVersion,
    EpicReport,
    report
  )
  yield* files.writeAtomic(join(options.stateDir, "report.md"), renderEpicReport(report))
  return report
})
