// @internal: a coder turn on a story's worktree and what guards it, for Stories
/**
 * The turns a story's coder takes outside its tasks, and what watches every
 * turn: a BLOCKED_ON claim is checked against the plan and a verifier and
 * pushed back or allowed to stop the story; a fix is committed only on
 * green gates; paths changed outside the perimeter are put back.
 */
import type { GitToolShape } from "./GitTool.ts"
import type { GateTriageOptions, ReviewResult } from "./Review.ts"
import type { FlowEventsShape } from "./FlowEvents.ts"
import type { StoryPlan } from "./StoryPlan.ts"
import type { PerimeterCheck } from "./Perimeter.ts"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Ref from "effect/Ref"
import { makeChat } from "./Chat.ts"
import type { FlowContextShape } from "./FlowContext.ts"
import { MissingDependency, PerimeterViolation, type FlowError } from "./FlowError.ts"
import { Info } from "./FlowEvents.ts"
import { withTimedRole } from "./Timing.ts"
import { isWithinPerimeter } from "./Perimeter.ts"
import { applyTriage } from "./Review.ts"
import { type Story } from "./StoryPlan.ts"
import type { StoryState } from "./StoriesModel.ts"
import {
  blockedOnSentinel,
  blockedRebuttal,
  issueLines,
  failed,
  type StorySeats,
  type StoriesOptions
} from "./StoriesModel.ts"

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
