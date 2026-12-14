// @internal: a story's task run beside its held coder, for Stories
import { refreezeReleased, stillFrozen } from "./StoryRedTests.ts"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import { Plan, Task } from "./Plan.ts"
import { ReviewResult } from "./ReviewModel.ts"
import { type PlainFileStoreShape, makePlanStore, saveVersioned } from "./Persistence.ts"
import { type StoryWorkspace } from "./StoryWorkspace.ts"
import { type StoryReviewPolicy } from "./StoryReviewPolicy.ts"
import { type Trailer } from "./CarriedNotes.ts"
import { implementPlanFlow, type TaskOverrides } from "./Flow.ts"
import { type FlowContextShape } from "./FlowContext.ts"
import { type FlowError } from "./FlowError.ts"
import { Info, type FlowEventsShape, EvidenceChecked } from "./FlowEvents.ts"
import { stage, type AsideOutcome, type AsideRequest } from "./PlanExecution.ts"
import { applyTriage, loadRepoReviewRules, type GateTriageOptions } from "./Review.ts"
import { withContract, type ContractProfile } from "./AutonomyContract.ts"
import { type Story, type StoryPlan } from "./StoryPlan.ts"
import type { StoryState } from "./StoriesModel.ts"
import {
  RedTestsVersion,
  RedTests,
  redTestsPath,
  perimeterRules,
  gateRules,
  startingCodeOf,
  redTestsNote,
  taskTestsNote,
  defaultPlanTasks,
  planWithinPerimeter,
  watchForBlockedOn,
  reviewStatePath,
  deferredLine,
  join,
  defaultContextChars,
  issueLines,
  failed,
  type StorySeats,
  type StoriesOptions
} from "./StoriesModel.ts"
import { type GitToolShape } from "./GitTool.ts"
import { makeTaskTests } from "./StoryTaskTests.ts"
import { fabricatedStatusIssues, unverifiedClaims } from "./Evidence.ts"
import { storyGateLogDir } from "./Gates.ts"

/** What a side task needs from the story it belongs to. */
export interface AsideTaskDeps {
  readonly story: Story
  readonly plan: StoryPlan
  /** The story's branch, which a side task branches from and merges back into. */
  readonly state: Pick<StoryState, "branch">
  readonly options: Pick<
    StoriesOptions,
    "worktreeRoot" | "contextFor" | "setup" | "stateDir" | "testGate"
  >
  /** The epic checkout: its git adds and removes worktrees. */
  readonly context: Pick<FlowContextShape, "git" | "workDir">
  readonly roster: FlowContextShape["roster"]
  /** The story's worktree, where a finished side task is merged. */
  readonly git: GitToolShape
  readonly lane: FlowEventsShape
  /** The flow's own system text for the story, if any. */
  readonly extra: string | undefined
  readonly contractProfile: ContractProfile
  readonly startingCode: string | undefined
  readonly gatesAt: (
    workDir: string,
    where: GitToolShape,
    logDir: string,
    task?: { readonly owns: ReadonlyArray<string>; readonly from: string },
    withTests?: boolean
  ) => Effect.Effect<ReviewResult, FlowError>
  readonly rootsOf: (workDir: string) => ReadonlyArray<string>
  readonly storyBaseline: GateTriageOptions["baseline"]
  /** Counts the side tasks merged in, so the story's gates rerun on them together. */
  readonly mergedAside: Ref.Ref<number>
}

/**
 * Runs a ready task beside the story's held coder (ADR 0034), for the task
 * loop's `parallel.aside`.
 */
export const asideTaskRunner = (deps: AsideTaskDeps) => {
  const {
    story,
    plan,
    state,
    options,
    context,
    roster,
    git,
    lane,
    extra,
    contractProfile,
    startingCode,
    gatesAt,
    rootsOf,
    storyBaseline,
    mergedAside
  } = deps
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
      // A previous run's leftovers go first. The worktree and its branch are
      // then held by the scope: released when the task merges, hands back,
      // fails or is interrupted, and when creating them stops halfway.
      yield* cleanUp
      yield* Effect.acquireRelease(
        context.git
          .addWorktreeNewBranch(where, branch, state.branch)
          .pipe(Effect.onError(() => cleanUp)),
        () => cleanUp
      )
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
          yield* Ref.update(mergedAside, (n) => n + 1)
          yield* said(`merged from beside the story's coder`)
          return "merged" as const
        })
      )
    })
    return Effect.scoped(attempt).pipe(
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
  return runAside
}

export interface EvidenceCheckDeps {
  readonly story: Story
  readonly options: Pick<StoriesOptions, "toolCalls">
  readonly lane: FlowEventsShape
  readonly appendFindings: (
    story: Story,
    heading: string,
    result: ReviewResult
  ) => Effect.Effect<void, FlowError>
}

/**
 * Checks what each task's coder claimed to have run against the tool calls
 * its transcript shows (ADR 0027 decision 6). `notes` collects what was
 * claimed and not shown, task by task, for the judge to read.
 */
export const makeEvidenceCheck = (deps: EvidenceCheckDeps) => {
  const { story, options, lane, appendFindings } = deps
  const evidenceNotes: Array<string> = []
  const checkEvidence = (
    task: Task,
    trailer: Trailer,
    startedAt: number
  ): Effect.Effect<void, FlowError> =>
    Effect.gen(function* () {
      const calls =
        options.toolCalls === undefined ? undefined : yield* options.toolCalls(story, startedAt)
      const confidence = trailer.confidence === undefined ? {} : { confidence: trailer.confidence }
      if (calls === undefined) {
        yield* lane.publish(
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
      yield* lane.publish(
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
  const notes: ReadonlyArray<string> = evidenceNotes
  return { checkEvidence, notes }
}

/** What a story's task run needs: the story's worktree and seats, its gates, and how a turn is guarded. */
export interface StoryTasksDeps extends Omit<
  AsideTaskDeps,
  "options" | "mergedAside" | "startingCode" | "rootsOf" | "state"
> {
  readonly state: Pick<StoryState, "branch" | "worktree">
  readonly options: StoriesOptions
  readonly files: PlainFileStoreShape
  readonly epicBranch: string
  readonly workspace: StoryWorkspace
  readonly policy: StoryReviewPolicy
  /** The story as its coder is told it. */
  readonly prompt: string
  /** The red tests, once written (ADR 0042): set here by the red phase. */
  readonly redTests: Ref.Ref<RedTests | undefined>
  readonly storyContext: FlowContextShape
  readonly watchedSeats: StorySeats
  readonly system: string
  readonly taskConcurrency: number
  readonly mergeRevisions: number
  /** The epic gates' failures after the story's last merge: run as a revision task. */
  readonly mergeFailure: ReviewResult | undefined
  readonly checkEvidence: (
    task: Task,
    trailer: Trailer,
    startedAt: number
  ) => Effect.Effect<void, FlowError>
  /** Runs an effect; a BLOCKED_ON the plan or the verifier refutes sends the coder back (`StoryTurns`). */
  readonly guarded: <A>(
    effect: Effect.Effect<A, FlowError>,
    resume: Effect.Effect<void, FlowError>
  ) => Effect.Effect<void, FlowError>
  readonly gates: Effect.Effect<ReviewResult, FlowError>
  readonly triage: GateTriageOptions
}

/**
 * A story's tasks, start to finish: the red tests (ADR 0042), the task split
 * within the perimeter, the task loop with its side tasks (ADR 0034), the
 * revision a red epic merge sends back, and the story's gates over tasks
 * that ran side by side. Returns how to add a revision and run the loop
 * again, for the review that follows.
 */
export const runStoryTasks = Effect.fnUntraced(function* (deps: StoryTasksDeps) {
  const {
    story,
    plan,
    state,
    options,
    context,
    roster,
    git,
    lane,
    extra,
    contractProfile,
    gatesAt,
    storyBaseline,
    files,
    epicBranch,
    workspace,
    policy,
    prompt,
    redTests,
    storyContext,
    watchedSeats,
    system,
    taskConcurrency,
    mergeRevisions,
    mergeFailure,
    checkEvidence,
    guarded,
    gates,
    triage
  } = deps
  const { planPath, notesPath, reviewCacheDir, revisionTitle, appendFindings, rootsOf } = workspace
  /** Findings left for a follow-up round (ADR 0031) by the tasks' own reviews. */
  const deferred: Array<string> = []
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

  // Test-first, task by task (ADR 0067): the tests follow the tasks. A story
  // that already holds story-level red tests finishes the way it began.
  const heldAtStart = yield* Ref.get(redTests)
  const perTask =
    options.taskTests?.(story) === true &&
    (heldAtStart === undefined || heldAtStart.tasks !== undefined)
  const taskTests = perTask
    ? makeTaskTests({
        story,
        options,
        worktree: state.worktree,
        git,
        lane,
        files,
        redTests,
        gatesWithoutTests:
          options.gatesWithoutTests === undefined
            ? undefined
            : gatesAt(
                state.worktree,
                git,
                storyGateLogDir(options.stateDir, story.id),
                undefined,
                false
              ),
        appendFindings
      })
    : undefined
  // Test-first per story (ADR 0042): the red tests before any task is planned, once.
  // A story whose task plan exists already ran it, or predates it.
  if (
    !perTask &&
    options.redPhase !== undefined &&
    (yield* Ref.get(redTests)) === undefined &&
    (yield* files.read(planPath(story))) === undefined
  ) {
    const red = yield* stage(
      lane,
      `story ${story.id}: red tests`,
      options.redPhase(story, watchedSeats, state.worktree, system, lane)
    )
    if ((yield* git.uncommittedFiles).length > 0) {
      yield* git.commitAll(`${story.id}: red tests`)
    }
    const written = RedTests.make({
      frozen: [...red.frozen],
      commit: yield* git.checkpoint,
      parked: [...red.parked]
    })
    yield* Ref.set(redTests, written)
    yield* saveVersioned(
      files,
      redTestsPath(options.stateDir, story.id),
      RedTestsVersion,
      RedTests,
      written
    )
  }

  const frozenTests = stillFrozen(yield* Ref.get(redTests))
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
  const mergedAside = yield* Ref.make(0)
  const runAside = asideTaskRunner({
    story,
    plan,
    state,
    options,
    context,
    roster,
    git,
    lane,
    extra,
    contractProfile,
    startingCode,
    gatesAt,
    rootsOf,
    storyBaseline,
    mergedAside
  })
  const implementTasks = implementPlanFlow(storyContext, {
    store: makePlanStore(files),
    planPath: planPath(story),
    plan: planWithinPerimeter(
      plan,
      story,
      (text) => stage(lane, `story ${story.id}: plan tasks`, planTasks(watchedSeats, story, text)),
      [prompt, ...(perTask ? taskTestsNote(story) : redTestsNote(frozenTests))].join("\n"),
      lane
    ),
    system: taskSystem,
    chatPerTask: true,
    ...(taskTests === undefined ? {} : { beforeTask: taskTests.beforeTask }),
    ...(taskConcurrency > 1 ? { parallel: { concurrency: taskConcurrency, aside: runAside } } : {}),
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
  if (taskTests !== undefined) {
    yield* taskTests.noteUncovered
  }
  // Tests released for a rewrite (ADR 0064) are frozen again now that the
  // tasks that could rewrite them are done; one that stopped naming a
  // criterion it named before fails the story.
  const held = yield* Ref.get(redTests)
  if (held !== undefined && (held.released ?? []).length > 0) {
    const refrozen = yield* refreezeReleased(
      {
        files,
        stateDir: options.stateDir,
        story,
        worktree: state.worktree,
        checkpoint: git.checkpoint
      },
      held
    )
    if (refrozen._tag === "Dropped") {
      return yield* failed(
        story,
        "red-phase",
        `a released red test no longer names ${refrozen.tags.join(", ")}: a rewrite may change how a test checks an outcome, never stop checking it`
      )
    }
    yield* Ref.set(redTests, refrozen.red)
    yield* lane.publish(
      Info.make({
        message: `story ${story.id}: ${refrozen.paths.length} released red test(s) frozen again: ${refrozen.paths.join(", ")}`
      })
    )
  }
  // Tasks merged in from beside the held coder were each green alone: the
  // story's gates now run on them together, and red goes back to the
  // story's coder as a revision, as a red epic merge does (ADR 0034).
  for (let revision = 0; (yield* Ref.getAndSet(mergedAside, 0)) > 0; revision += 1) {
    const reported = yield* Ref.make<ReadonlySet<string>>(new Set())
    const together = yield* stage(
      lane,
      `story ${story.id}: gates after parallel tasks`,
      Effect.flatMap(gates, (result) => applyTriage(result, triage, lane, reported))
    )
    if (together.isClean) {
      break
    }
    if (revision >= mergeRevisions) {
      return yield* failed(
        story,
        "gates",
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

  return { appendRevision, runTasks: guarded(implementTasks, implementTasks), deferred }
})
