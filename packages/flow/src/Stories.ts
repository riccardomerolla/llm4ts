// The parallel story executor (ADR 0013). One story = one worktree on its
// own branch, created only once every predecessor has merged into the epic
// branch; the inner loop is the unchanged `implementPlanFlow`; a story
// merges back only after its judge and perimeter checks pass, and the
// target's gates run on the epic branch after every merge. Scheduling,
// gating, resume and failure policy live here; seats come from `contextFor`.
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import type * as Scope from "effect/Scope"
import * as Option from "effect/Option"
import {
  refreezeAfterFix,
  releaseForFindings,
  releaseFrozenTests,
  stillFrozen
} from "./StoryRedTests.ts"
import { loadVersioned, makePlanStore, saveVersioned } from "./Persistence.ts"
import { Info } from "./FlowEvents.ts"
import {
  RedTests,
  RedTestsVersion,
  redTestsPath,
  StoryState,
  StoryStateVersion,
  reviewStatePath,
  StoryTuning,
  withTuning,
  EpicReportVersion,
  StoryOutcome,
  EpicReport,
  renderEpicReport,
  storyPrompt,
  deferredPath,
  join,
  issueLines,
  failed,
  type Interruption,
  type Completion
} from "./StoriesModel.ts"
import { ReviewIssue, ReviewResult } from "./ReviewModel.ts"
import { type TokenUsage } from "@llm4ts/core/Models"
import { BoardItem, eventedBoard } from "./BoardSync.ts"
import { type FlowContextShape } from "./FlowContext.ts"
import { describeFlowError, rosterExhaustedPrefix, type FlowError } from "./FlowError.ts"
import { enforcePerimeter } from "./Perimeter.ts"
import { stage } from "./PlanExecution.ts"
import { type ReviewResult as ReviewResultType } from "./Review.ts"
import { makeEvidenceCheck, runStoryTasks } from "./StoryTasks.ts"
import { scheduleStories } from "./StoryScheduler.ts"
import { makeStoryWorkspace } from "./StoryWorkspace.ts"
import { makeStoryIntegration } from "./StoryIntegration.ts"
import { makeStoryGates } from "./StoryGates.ts"
import { makeStoryTurns, seatStory, setUpWorktree } from "./StoryTurns.ts"
import { resolveStoryServices, type StoriesInput } from "./StoryServices.ts"
import { StorySupervisor, supervisorTasks } from "./StorySupervisor.ts"
import { supervisedSlowTurns } from "./StorySlowTurn.ts"
import { Plan, Task } from "./Plan.ts"
import { reviewStoryBranch } from "./StoryReview.ts"
import { storyReviewPolicyOf } from "./StoryReviewPolicy.ts"
import { topologicalWaves, validateStoryPlan, type Story } from "./StoryPlan.ts"
import { isOutageMessage } from "./TransientRetry.ts"
import { attr } from "./Spans.ts"

export {
  StoryGateRunner,
  StoryGateRunnerLive,
  StoryGateRunnerNoop,
  StoryJudge,
  StoryJudgeLive,
  StoryJudgeNoop,
  StoryTestGate,
  StoryTestGateLive,
  StoryWorktreeSetup,
  StoryWorktreeSetupLive
} from "./StoryServices.ts"
export type { StoriesInput } from "./StoryServices.ts"
export { releaseFrozenTests, stillFrozen } from "./StoryRedTests.ts"
export {
  StorySupervisor,
  StorySupervisorLive,
  SupervisorPlan,
  SupervisorTask,
  supervisedRetriesPerRun,
  supervisedRetriesPerStory,
  slowTurnAdvicePerStory,
  slowTurnChecksPerStory,
  supervisorTasks
} from "./StorySupervisor.ts"
export type {
  EpicStanding,
  StorySupervisorShape,
  SupervisedFailure,
  SupervisedSlowTurn,
  SupervisedStall
} from "./StorySupervisor.ts"
export {
  frozenTestsLead,
  StoryTuning,
  storiesOptions,
  withTuning,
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
  taskTestsNote,
  taskTestsOf,
  taskRedPrompt,
  taskGreenLead,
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
  GroupedStoriesOptions,
  StoryCheckOptions,
  StoryJudgmentOptions,
  StoryReviewOptions,
  StorySchedulingOptions,
  StoryTaskOptions,
  StoryWorkspaceOptions,
  StoryTuningShape,
  StorySeats,
  RedPhase,
  StoryWhereabouts,
  StoriesOptions,
  LaunchPicture
} from "./StoriesModel.ts"

// ---- The executor -------------------------------------------------------------

export const implementStoriesFlow = Effect.fn("@llm4ts/flow/Stories.implement")(function* (
  context: FlowContextShape,
  given: StoriesInput
): Effect.fn.Return<EpicReport, FlowError> {
  // The services and the tuning the flow provided around this call fill
  // what the options leave unset.
  const options = withTuning(yield* resolveStoryServices(given), yield* StoryTuning)
  const supervisor = Option.getOrUndefined(yield* Effect.serviceOption(StorySupervisor))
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
  const workspace = makeStoryWorkspace({ context, options, files, events })
  const {
    statePath,
    planPath,
    findingsPath,
    judgePath,
    reviewCacheDir,
    gateCommands,
    ensureBaseline,
    appendFindings,
    emptyTree,
    epicCheckoutClean,
    laneOf
  } = workspace
  /** What each story inherited, for its outcome. */
  const inheritedByStory = new Map<string, ReadonlyArray<string>>()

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

  const { integrate, prepareWorktree, catchUp, perimeterNow } = yield* makeStoryIntegration({
    plan,
    options,
    context,
    files,
    epicBranch,
    workspace
  })

  /** Everything that happens inside a story's worktree: plan, implement, judge, perimeter. */
  const implementStory = Effect.fn("@llm4ts/flow/Stories.implementStory")(function* (
    story: Story,
    state: StoryState,
    /** The epic gates' failures after the story's last merge: run as a revision task. */
    mergeFailure?: ReviewResultType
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
    const slow = yield* supervisedSlowTurns({
      story,
      supervisor,
      after: options.slowTurn,
      lane: laneOf(story),
      findings: Effect.map(files.read(findingsPath(story)), (text) => (text ?? "").slice(-6_000)),
      record: (note) => appendFindings(story, note, ReviewResult.make({ issues: [] }))
    })
    const {
      seats,
      roster,
      blocked,
      pushbacks,
      storyContext,
      git,
      watchedSeats,
      extra,
      contractProfile,
      system
    } = yield* seatStory({
      story,
      plan,
      state,
      options,
      files,
      statePath: statePath(story),
      epicCheckout: context.workDir,
      ...(slow === undefined ? {} : { slow })
    })
    /** What the coder claimed to have run and did not, task by task, for the judge. */
    const { checkEvidence, notes: evidenceNotes } = makeEvidenceCheck({
      story,
      options,
      lane: laneOf(story),
      appendFindings
    })
    const prompt = storyPrompt(story)
    /** What every step of this story shares. */
    const run = {
      story,
      plan,
      state,
      options,
      files,
      git,
      epicBranch,
      workspace,
      storyContext,
      watchedSeats,
      system,
      events,
      lane: laneOf(story)
    }

    // Catch up before setup: the epic may have changed the manifest too.
    yield* catchUp(story, git)
    yield* setUpWorktree({
      story,
      options,
      worktree: state.worktree,
      lane: laneOf(story),
      coder: seats.context.coder,
      system
    })

    // The target's gates plus the perimeter: a stray path is a gate failure
    // the task review loop hands back to the coder before anything commits.
    const { storyBaseline, gatesAt, gates, triage, redTests } = yield* makeStoryGates({
      ...run,
      perimeterNow,
      inheritedByStory
    })

    const { coderTurn, guarded, repairPerimeter } = makeStoryTurns({
      ...run,
      gates,
      triage,
      perimeterNow,
      blocked,
      pushbacks
    })

    // How strictly this story is reviewed, decided once (ADR 0031, 0044, 0061).
    const policy = storyReviewPolicyOf(story, options)

    // The red tests, the task split, the task loop and what follows a red merge.
    const tasks = yield* runStoryTasks({
      ...run,
      context,
      roster,
      extra,
      contractProfile,
      gatesAt,
      storyBaseline,
      policy,
      prompt,
      redTests,
      taskConcurrency,
      mergeRevisions,
      mergeFailure,
      checkEvidence,
      guarded,
      gates,
      triage
    })
    const { appendRevision, runTasks } = tasks
    const deferred = tasks.deferred

    // Other stories may have merged while this one ran: judge the branch
    // against the epic as it is now.
    yield* catchUp(story, git)
    yield* repairPerimeter

    const reviewReleaseDeps = {
      files,
      stateDir: options.stateDir,
      story,
      worktree: state.worktree,
      redTests,
      checkpoint: git.checkpoint
    }
    // The story review with its judge, or the judge loop, and the rescue.
    const reviewed = yield* reviewStoryBranch({
      ...run,
      policy,
      emptyTree,
      workDir: context.workDir,
      evidenceNotes,
      gates,
      triage,
      redTests: Ref.get(redTests),
      reviewRelease: {
        release: (issues) => releaseForFindings(reviewReleaseDeps, issues),
        refreeze: refreezeAfterFix(reviewReleaseDeps)
      },
      supervisor,
      reviewRounds,
      judgeRounds,
      judgePath: judgePath(story),
      reviewCacheDir: reviewCacheDir(story),
      appendFindings,
      appendRevision,
      runTasks,
      fixTurn: (text) => guarded(coderTurn(text), Effect.void),
      catchUp: catchUp(story, git),
      repairPerimeter
    })
    deferred.push(...reviewed.deferred)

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
      judge: reviewed.note,
      inPlace: reviewed.inPlace,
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
          "merge",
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
              ...(error._tag === "StoryFailed" && error.kind !== undefined
                ? { failure: error.kind }
                : {}),
              ...(stored === undefined ? {} : { branch: stored.branch })
            }),
            ...(interruption === undefined ? {} : { interruption })
          }
          return completion
        })
      )
    )

  const recorded = yield* scheduleStories({
    plan,
    options,
    context,
    events,
    board,
    concurrency,
    laneOf,
    attempt,
    supervisor,
    findingsOf: (story) =>
      Effect.map(files.read(findingsPath(story)), (text) => (text ?? "").slice(-12_000)),
    frozenOf: (story) =>
      Effect.map(
        loadVersioned(files, redTestsPath(options.stateDir, story.id), RedTestsVersion, RedTests),
        stillFrozen
      ),
    // The supervisor's tasks go on the story's own plan, like a revision's,
    // and what the story review remembered no longer holds.
    supervise: (story, decided) =>
      Effect.gen(function* () {
        const store = makePlanStore(files)
        const current = yield* store.load(planPath(story))
        if (current === undefined) {
          return false
        }
        // Red tests it released (ADR 0064): the retry may rewrite them.
        const stored = yield* loadVersioned(files, statePath(story), StoryStateVersion, StoryState)
        const released =
          decided.unfreeze === undefined || decided.unfreeze.length === 0 || stored === undefined
            ? []
            : yield* releaseFrozenTests(
                { files, stateDir: options.stateDir, story, worktree: stored.worktree },
                decided.unfreeze
              )
        if (released.length > 0) {
          yield* laneOf(story).publish(
            Info.make({
              message: `story ${story.id}: the supervisor released ${released.length} frozen red test(s) for a rewrite: ${released.join(", ")}`
            })
          )
        }
        yield* store.save(
          planPath(story),
          Plan.make({
            ...current,
            tasks: [
              ...current.tasks,
              ...supervisorTasks(decided, released).map((task) => Task.make(task))
            ]
          })
        )
        yield* files.remove(reviewStatePath(options.stateDir, story.id))
        // The retry is judged again, not answered from the verdict that failed it.
        yield* files.remove(judgePath(story))
        yield* appendFindings(
          story,
          `supervisor — ${decided.diagnosis.trim()}`,
          ReviewResult.make({
            issues: decided.tasks.map((task) =>
              ReviewIssue.make({
                severity: "Info",
                title: task.title,
                description: task.description
              })
            )
          })
        )
        return true
      })
  })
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
