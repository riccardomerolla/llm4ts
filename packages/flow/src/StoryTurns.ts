// @internal: a coder turn on a story's worktree and what guards it, for Stories
/**
 * The turns a story's coder takes outside its tasks, and what watches every
 * turn: a BLOCKED_ON claim is checked against the plan and a verifier and
 * pushed back or allowed to stop the story; a fix is committed only on
 * green gates; paths changed outside the perimeter are put back.
 */
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Exit from "effect/Exit"
import { type FlowContextShape } from "./FlowContext.ts"
import { type FlowError, MissingDependency, PerimeterViolation } from "./FlowError.ts"
import { Info, type FlowEventsShape } from "./FlowEvents.ts"
import { type PerimeterCheck, isWithinPerimeter } from "./Perimeter.ts"
import { saveVersioned, type PlainFileStoreShape } from "./Persistence.ts"
import { stage } from "./PlanExecution.ts"
import { type ReviewResult, type GateTriageOptions, applyTriage } from "./Review.ts"
import { withContract, type ContractProfile } from "./AutonomyContract.ts"
import { type Story, type StoryPlan } from "./StoryPlan.ts"
import { isOutageMessage } from "./TransientRetry.ts"
import {
  StoryStateVersion,
  StoryState,
  perimeterRules,
  gateRules,
  watchForBlockedOn,
  issueLines,
  failed,
  type StorySeats,
  type StoriesOptions,
  setupRecoveryPrompt,
  blockedOnSentinel,
  blockedRebuttal
} from "./StoriesModel.ts"
import { type LlmServiceShape } from "@llm4ts/core/LlmService"
import { makeChat } from "./Chat.ts"
import { type GitToolShape } from "./GitTool.ts"
import { withTimedRole } from "./Timing.ts"
import { superviseSlowTurns, type SlowTurnOptions } from "./StorySlowTurn.ts"

export interface StoryTurnsDeps {
  readonly story: Story
  readonly plan: StoryPlan
  readonly state: Pick<StoryState, "worktree">
  readonly options: Pick<StoriesOptions, "verifyBlocked">
  /** The story's worktree. */
  readonly git: GitToolShape
  readonly epicBranch: string
  readonly gates: Effect.Effect<ReviewResult, FlowError>
  readonly triage: GateTriageOptions
  readonly lane: FlowEventsShape
  readonly perimeterNow: (
    story: Story,
    git: GitToolShape
  ) => Effect.Effect<PerimeterCheck, FlowError>
  readonly storyContext: FlowContextShape
  readonly watchedSeats: StorySeats
  readonly system: string
  readonly events: FlowEventsShape
  /** What the coder last said it is blocked on; set by the watched coder seat. */
  readonly blocked: Ref.Ref<string | undefined>
  /** How many BLOCKED_ON claims were pushed back so far. */
  readonly pushbacks: Ref.Ref<number>
}

export const makeStoryTurns = (deps: StoryTurnsDeps) => {
  const {
    story,
    plan,
    state,
    options,
    git,
    epicBranch,
    gates,
    triage,
    lane,
    perimeterNow,
    storyContext,
    watchedSeats,
    system,
    events,
    blocked,
    pushbacks
  } = deps
  const coderTurn = (text: string): Effect.Effect<string, FlowError> =>
    Effect.flatMap(makeChat(storyContext.coder, { system, events, agent: "coder" }), (chat) =>
      chat.ask(text)
    )

  const commitGreen = (message: string, why: string): Effect.Effect<void, FlowError> =>
    Effect.gen(function* () {
      const reported = yield* Ref.make<ReadonlySet<string>>(new Set())
      const regated = yield* applyTriage(yield* gates, triage, lane, reported)
      if (!regated.isClean) {
        return yield* failed(story, "gates", `gates broke ${why}:\n${issueLines(regated)}`)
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
      yield* lane.publish(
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
      yield* lane.publish(
        Info.make({
          message: `story ${story.id}: restored ${stray.length} path(s) outside its perimeter from ${epicBranch}: ${stray.join(", ")}`
        })
      )
    }
    yield* git.commitAll(`${story.id}: put paths outside the perimeter back`)
  })

  return { coderTurn, guarded, repairPerimeter }
}

export interface WorktreeSetupDeps {
  readonly story: Story
  readonly options: Pick<StoriesOptions, "setup" | "setupAgent">
  readonly worktree: string
  readonly lane: FlowEventsShape
  /** The story's coder, for the one turn a failed setup gets under `setupAgent`. */
  readonly coder: LlmServiceShape
  readonly system: string
}

/**
 * Makes a story's worktree ready (the flow's `setup`). Under `setupAgent`, a
 * setup that fails for a reason other than an outage gets one coder turn,
 * then runs again as the check; still failing, the story fails.
 */
export const setUpWorktree = Effect.fnUntraced(function* (deps: WorktreeSetupDeps) {
  const { story, options, worktree, lane, coder, system } = deps
  if (options.setup !== undefined) {
    const setup = options.setup(worktree, lane)
    yield* stage(
      lane,
      `story ${story.id}: setup`,
      options.setupAgent !== true
        ? setup
        : setup.pipe(
            Effect.catch((error) =>
              isOutageMessage(error.message)
                ? Effect.fail(error)
                : Effect.gen(function* () {
                    yield* lane.publish(
                      Info.make({
                        message: `story ${story.id}: setup failed; the coder gets one turn to make the worktree ready`
                      })
                    )
                    const chat = yield* makeChat(coder, {
                      system,
                      events: lane,
                      agent: "coder"
                    })
                    yield* chat.ask(setupRecoveryPrompt(error.message))
                    yield* setup.pipe(
                      Effect.catch((again) =>
                        Effect.fail(
                          failed(
                            story,
                            "setup",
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
})

export interface StorySeatsDeps {
  readonly story: Story
  readonly plan: StoryPlan
  readonly state: StoryState
  readonly options: Pick<StoriesOptions, "contextFor" | "system" | "contract">
  readonly files: PlainFileStoreShape
  /** Where the story's state is kept, to record the executor coding it. */
  readonly statePath: string
  /** The epic checkout, named in the perimeter rules. */
  readonly epicCheckout: string
  /** Who is shown a coder turn that runs long (ADR 0065); absent: nobody. */
  readonly slow?: SlowTurnOptions
}

/**
 * Seats a story in its worktree: the seats bound to it, the coder watched
 * for a BLOCKED_ON claim, and the system text every turn of the story
 * starts from (its perimeter, the gate rules, the flow's own text, under
 * the coder's autonomy contract).
 */
export const seatStory = Effect.fnUntraced(function* (deps: StorySeatsDeps) {
  const { story, plan, state, options, files, statePath, epicCheckout } = deps
  const seats = yield* options.contextFor(state.worktree, {
    label: story.id,
    ...(state.executor === undefined ? {} : { prefer: state.executor })
  })
  const roster = seats.context.roster
  const coderExecutor = roster === undefined ? undefined : yield* roster.executor
  if (coderExecutor !== undefined && coderExecutor !== state.executor) {
    yield* saveVersioned(
      files,
      statePath,
      StoryStateVersion,
      StoryState,
      StoryState.make({ ...state, executor: coderExecutor })
    )
  }
  const blocked = yield* Ref.make<string | undefined>(undefined)
  const pushbacks = yield* Ref.make(0)
  const storyContext: FlowContextShape = {
    ...seats.context,
    coder: watchForBlockedOn(
      deps.slow === undefined
        ? seats.context.coder
        : superviseSlowTurns(seats.context.coder, deps.slow),
      blocked
    )
  }
  const git = storyContext.git
  const watchedSeats: StorySeats = { ...seats, context: storyContext }
  const extra = options.system === undefined ? undefined : yield* options.system(story)
  const contractProfile: ContractProfile =
    options.contract ??
    (coderExecutor === undefined ? undefined : roster?.contractOf?.(coderExecutor)) ??
    "full"
  const system = withContract(
    [perimeterRules(story, { plan, worktree: state.worktree, epicCheckout }), gateRules, extra]
      .filter((part): part is string => part !== undefined && part.trim().length > 0)
      .join("\n\n"),
    contractProfile
  )
  return {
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
  }
})
