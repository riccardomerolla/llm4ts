// @internal: which stories run when, for Stories
/**
 * The scheduler of the story executor (ADR 0013, 0019, 0057): launches every
 * story whose dependencies have merged, up to the concurrency and the
 * roster's coder capacity, applies the control inbox between completions,
 * holds the dependents of a failed story, and stops launching on an outage
 * or a halt. Returns every story's outcome.
 */
import {
  supervisedRetriesPerRun,
  supervisedRetriesPerStory,
  type EpicStanding,
  type StorySupervisorShape,
  type SupervisorPlan
} from "./StorySupervisor.ts"
import type { StoryPlan } from "./StoryPlan.ts"
import type { BoardSyncShape } from "./BoardSync.ts"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Ref from "effect/Ref"
import type { FlowContextShape } from "./FlowContext.ts"
import { describeFlowError, StoryFailed, storyFailureReason, type FlowError } from "./FlowError.ts"
import { Info, type FlowEventsShape, SupervisorActed } from "./FlowEvents.ts"
import { ControlApplied, ControlRefused } from "./FlowEvents.ts"
import { decideControl, waitingFor } from "./Control.ts"
import { dependentsOf, readyStories, type Story } from "./StoryPlan.ts"
import type { OutcomeStatus } from "./StoriesModel.ts"
import {
  StoryOutcome,
  launchSummary,
  type StoriesOptions,
  type Completion
} from "./StoriesModel.ts"

/** What the scheduler needs from the executor: the plan, and how one story is run. */
export interface StorySchedulerDeps {
  readonly plan: StoryPlan
  readonly options: Pick<
    StoriesOptions,
    "awaitRecovery" | "control" | "controlEpic" | "controlPollMs" | "failFast"
  >
  readonly context: Pick<FlowContextShape, "roster" | "trace">
  readonly events: FlowEventsShape
  readonly board: BoardSyncShape
  readonly concurrency: number
  readonly laneOf: (story: Story) => FlowEventsShape
  /** One story from worktree to merge; never fails, its outcome says how it ended. */
  readonly attempt: (story: Story) => Effect.Effect<Completion>
  /** The epic's supervisor (ADR 0063), when the caller provided one. */
  readonly supervisor: StorySupervisorShape | undefined
  /** The tail of a story's findings log, for the supervisor. */
  readonly findingsOf: (story: Story) => Effect.Effect<string, FlowError>
  /** The red tests a story may not change, for the supervisor. */
  readonly frozenOf: (story: Story) => Effect.Effect<ReadonlyArray<string>, FlowError>
  /** Puts the supervisor's tasks on the story's plan; false when the story has no plan to add to. */
  readonly supervise: (story: Story, plan: SupervisorPlan) => Effect.Effect<boolean, FlowError>
}

export const scheduleStories = Effect.fnUntraced(function* (
  deps: StorySchedulerDeps
): Effect.fn.Return<ReadonlyArray<StoryOutcome>, FlowError> {
  const { plan, options, context, events, board, concurrency, laneOf, attempt } = deps
  const { supervisor, findingsOf, frozenOf, supervise } = deps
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
  /** Supervised retries spent, per story and in all (ADR 0063). */
  const supervised = new Map<string, number>()
  const supervisedBudget = supervisedRetriesPerRun(plan.stories.length)
  let supervisedSpent = 0

  if (supervisor !== undefined) {
    // Said once, so a view shows the seat and its budget before anything fails.
    yield* events.publish(
      SupervisorActed.make({
        lane: "",
        action: "watching",
        note: "",
        tasks: 0,
        spent: 0,
        budget: supervisedBudget
      })
    )
  }

  /** Where every story stands, as the supervisor is shown it. */
  const standing = Effect.gen(function* () {
    const known = yield* Ref.get(outcomes)
    const live = yield* Ref.get(running)
    return plan.stories.map((story): EpicStanding => {
      const outcome = known.find((candidate) => candidate.id === story.id)
      return {
        id: story.id,
        title: story.title,
        status: outcome?.status ?? (live.has(story.id) ? "running" : "planned"),
        ...(outcome?.reason === undefined ? {} : { reason: outcome.reason })
      }
    })
  })

  /**
   * A failed story, shown to the supervisor (ADR 0063). `retried` when its
   * tasks went on the story's plan and the story is ready again; otherwise
   * what the supervisor said, for the story's recorded reason.
   */
  const superviseFailure = (
    completion: Completion
  ): Effect.Effect<{ readonly retried: boolean; readonly note?: string }, FlowError> =>
    Effect.gen(function* () {
      const story = completion.story
      const spent = supervised.get(story.id) ?? 0
      if (
        supervisor === undefined ||
        spent >= supervisedRetriesPerStory ||
        supervisedSpent >= supervisedBudget
      ) {
        return { retried: false }
      }
      const lane = laneOf(story)
      const decided = yield* supervisor
        .onFailure({
          story,
          reason: completion.outcome.reason ?? "failed",
          kind: completion.outcome.failure,
          findings: yield* findingsOf(story),
          frozenTests: yield* frozenOf(story),
          epic: yield* standing
        })
        .pipe(
          // A supervisor that cannot answer leaves the story as it failed.
          Effect.catch((error) =>
            Effect.as(
              lane.publish(
                Info.make({
                  message: `story ${story.id}: the supervisor could not read the failure (${describeFlowError(error)})`
                })
              ),
              undefined
            )
          )
        )
      if (decided === undefined) {
        return { retried: false }
      }
      const person =
        decided.needsPerson === undefined ? "" : `; needs a person: ${decided.needsPerson.trim()}`
      const note = `${decided.diagnosis.trim()}${person}`
      const acted = {
        lane: story.id,
        note: decided.diagnosis.trim(),
        budget: supervisedBudget,
        ...(decided.needsPerson === undefined ? {} : { needsPerson: decided.needsPerson.trim() })
      }
      if (decided.tasks.length === 0 || !(yield* supervise(story, decided))) {
        yield* lane.publish(
          SupervisorActed.make({ ...acted, action: "declined", tasks: 0, spent: supervisedSpent })
        )
        yield* lane.publish(
          Info.make({ message: `story ${story.id}: supervisor — ${note}; not retried` })
        )
        return { retried: false, note }
      }
      supervised.set(story.id, spent + 1)
      supervisedSpent += 1
      yield* lane.publish(
        SupervisorActed.make({
          ...acted,
          action: "retried",
          tasks: decided.tasks.length,
          spent: supervisedSpent
        })
      )
      yield* lane.publish(
        Info.make({
          message: `story ${story.id}: supervisor — ${note}; retrying with ${decided.tasks.length} task(s)`
        })
      )
      return { retried: true }
    })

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
        // A story that failed on its own, with the run still going, goes to
        // the supervisor before it is recorded (ADR 0063).
        const overseen =
          completion.outcome.status === "failed" &&
          completion.interruption === undefined &&
          halted === undefined &&
          options.failFast !== true
            ? yield* superviseFailure(completion)
            : { retried: false }
        if (overseen.retried) {
          // Not recorded: the story is ready again and relaunches.
          continue
        }
        const outcome =
          overseen.note === undefined
            ? completion.outcome
            : StoryOutcome.make({
                ...completion.outcome,
                reason: `${completion.outcome.reason ?? "failed"}\nsupervisor: ${overseen.note}`
              })
        yield* record(outcome)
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
              reason: storyFailureReason(outcome.failure, outcome.reason ?? "failed")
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

  return yield* Ref.get(outcomes)
})
