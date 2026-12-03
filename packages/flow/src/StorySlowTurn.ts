// @internal: a coder turn that runs long is shown to the supervisor, for Stories
/**
 * A watch on a story's coder seat (ADR 0065). A headless coding agent
 * cannot be spoken to in the middle of a turn, so a turn that has run for
 * `after` is shown to whoever `onSlow` asks, with what the agent did last.
 * No answer lets the turn run on, and it is shown again after another
 * `after`. An answer ends the turn where it stands and starts it again with
 * the same prompt and that advice: the agent's work so far is in its
 * working tree, so nothing but the turn is lost.
 */
import * as Clock from "effect/Clock"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Stream from "effect/Stream"
import type { LlmError } from "@llm4ts/core/Errors"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { Message, type LlmChunk } from "@llm4ts/core/Models"
import { toolUseFrom } from "./Activity.ts"
import type { FlowError } from "./FlowError.ts"
import { Info, SupervisorActed, type FlowEventsShape } from "./FlowEvents.ts"
import type { Story } from "./StoryPlan.ts"
import {
  slowTurnAdvicePerStory,
  slowTurnChecksPerStory,
  type StorySupervisorShape
} from "./StorySupervisor.ts"

/** A turn that has run long, as it is shown to whoever may advise it. */
export interface SlowTurn {
  /** How long this turn has run. */
  readonly minutes: number
  /** Tool calls the turn made so far. */
  readonly toolCalls: number
  /** What the agent did and said last, oldest first. */
  readonly activity: string
}

export interface SlowTurnOptions {
  /** A turn is shown when it has run this long, and again each time as long passes. */
  readonly after: Duration.Duration
  /** Advice restarts the turn with it; undefined lets the turn run on. */
  readonly onSlow: (turn: SlowTurn) => Effect.Effect<string | undefined>
}

/** How many of the agent's last steps a slow turn shows. */
export const slowTurnSteps = 40
const stepChars = 300
const activityChars = 6_000

/** The steps after one chunk: a tool call is a line, text joins the line of text before it. */
export const nextSteps = (steps: ReadonlyArray<string>, chunk: LlmChunk): ReadonlyArray<string> => {
  const tool = toolUseFrom(chunk)
  if (tool !== undefined) {
    return [...steps, `$ ${tool.tool} ${tool.args}`.trim().slice(0, stepChars)].slice(
      -slowTurnSteps
    )
  }
  if (chunk.metadata.event === "tool_result") {
    const failed = chunk.metadata.tool_failed === "true" || chunk.metadata.tool_status === "error"
    return failed ? [...steps, "  (that call failed)"].slice(-slowTurnSteps) : steps
  }
  if (chunk.delta.length === 0) {
    return steps
  }
  const last = steps.at(-1)
  return last !== undefined && last.startsWith("> ")
    ? [...steps.slice(0, -1), `> ${`${last.slice(2)}${chunk.delta}`.slice(-stepChars)}`]
    : [...steps, `> ${chunk.delta.slice(-stepChars)}`].slice(-slowTurnSteps)
}

/** What opens the turn that follows an advised one. */
export const slowTurnNote = (minutes: number, advice: string): string =>
  [
    `(This turn was stopped after ${minutes} minute(s) without finishing. Everything you changed`,
    "is still in the working tree: look at it first and continue from there, do not start over.)",
    "",
    "From the epic's supervisor, who watched what you were doing and sees every story:",
    advice.trim(),
    "",
    "Do the smallest thing that completes what you were asked, then stop."
  ].join("\n")

const watched = <I>(
  run: (input: I) => Stream.Stream<LlmChunk, LlmError>,
  advised: (input: I, note: string) => I,
  options: SlowTurnOptions
) => {
  const turn = (input: I): Stream.Stream<LlmChunk, LlmError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const steps = yield* Ref.make<ReadonlyArray<string>>([])
        const calls = yield* Ref.make(0)
        const note = yield* Ref.make<string | undefined>(undefined)
        const started = yield* Clock.currentTimeMillis
        // Ends only with advice: until then the turn runs on and is shown again.
        const watch: Effect.Effect<void> = Effect.gen(function* () {
          for (;;) {
            yield* Effect.sleep(options.after)
            const minutes = Math.max(
              1,
              Math.round(((yield* Clock.currentTimeMillis) - started) / 60_000)
            )
            const advice = yield* options.onSlow({
              minutes,
              toolCalls: yield* Ref.get(calls),
              activity: (yield* Ref.get(steps)).join("\n").slice(-activityChars)
            })
            if (advice !== undefined && advice.trim().length > 0) {
              return yield* Ref.set(note, slowTurnNote(minutes, advice))
            }
          }
        })
        return Stream.concat(
          run(input).pipe(
            Stream.tap((chunk) =>
              Effect.andThen(
                Ref.update(steps, (before) => nextSteps(before, chunk)),
                chunk.metadata.event === "tool_use"
                  ? Ref.update(calls, (count) => count + 1)
                  : Effect.void
              )
            ),
            Stream.interruptWhen(watch)
          ),
          Stream.unwrap(
            Effect.map(Ref.get(note), (given) =>
              given === undefined ? Stream.empty : turn(advised(input, given))
            )
          )
        )
      })
    )
  return turn
}

/** The seat, with every turn of it watched for running long. */
export const superviseSlowTurns = (
  service: LlmServiceShape,
  options: SlowTurnOptions
): LlmServiceShape => ({
  ...service,
  executeStream: watched(
    (prompt: string) => service.executeStream(prompt),
    (prompt, note) => `${prompt}\n\n${note}`,
    options
  ),
  executeStreamWithHistory: watched(
    (messages: ReadonlyArray<Message>) => service.executeStreamWithHistory(messages),
    (messages, note) => {
      // The advice joins the turn's own prompt: a harness is given one user turn, not two.
      const last = messages.at(-1)
      return last !== undefined && last.role === "User"
        ? [
            ...messages.slice(0, -1),
            Message.make({ role: "User", content: `${last.content}\n\n${note}` })
          ]
        : [...messages, Message.make({ role: "User", content: note })]
    },
    options
  )
})

export interface SupervisedSlowTurnsDeps {
  readonly story: Story
  readonly supervisor: StorySupervisorShape | undefined
  /** When a turn is shown; absent: no turn is watched. */
  readonly after: Duration.Duration | undefined
  readonly lane: FlowEventsShape
  /** The tail of the story's findings log. */
  readonly findings: Effect.Effect<string, FlowError>
  /** Writes the supervisor's advice to the story's findings log. */
  readonly record: (note: string) => Effect.Effect<void, FlowError>
}

/**
 * The watch for one story's coder, asking the epic's supervisor: shown at
 * most `slowTurnChecksPerStory` times, restarted with advice at most
 * `slowTurnAdvicePerStory` times, so a story cannot be advised in a loop.
 * A supervisor that fails to answer lets the turn run on.
 */
export const supervisedSlowTurns = Effect.fnUntraced(function* (deps: SupervisedSlowTurnsDeps) {
  const { story, supervisor, after, lane } = deps
  const ask = supervisor?.onSlowTurn
  if (ask === undefined || after === undefined) {
    return undefined
  }
  const asked = yield* Ref.make(0)
  const advised = yield* Ref.make(0)
  const options: SlowTurnOptions = {
    after,
    onSlow: (turn) =>
      Effect.gen(function* () {
        const before = yield* Ref.get(asked)
        if (
          before >= slowTurnChecksPerStory ||
          (yield* Ref.get(advised)) >= slowTurnAdvicePerStory
        ) {
          return undefined
        }
        yield* Ref.set(asked, before + 1)
        yield* lane.publish(
          Info.make({
            message: `story ${story.id}: a coder turn has run ${turn.minutes}m (${turn.toolCalls} tool call(s)); the supervisor is reading it`
          })
        )
        const advice = yield* ask({ ...turn, story, findings: yield* deps.findings, asked: before })
        if (advice === undefined || advice.trim().length === 0) {
          yield* lane.publish(
            Info.make({ message: `story ${story.id}: supervisor — the turn is left to run` })
          )
          return undefined
        }
        yield* Ref.update(advised, (count) => count + 1)
        yield* lane.publish(
          SupervisorActed.make({
            lane: story.id,
            action: "advised",
            note: `turn restarted after ${turn.minutes}m: ${advice.trim()}`,
            tasks: 0
          })
        )
        yield* lane.publish(
          Info.make({
            message: `story ${story.id}: supervisor — coder turn restarted after ${turn.minutes}m with advice: ${advice.trim()}`
          })
        )
        yield* deps.record(
          `supervisor advice to a coder turn that ran ${turn.minutes}m: ${advice.trim()}`
        )
        return advice
      }).pipe(Effect.catch(() => Effect.succeed(undefined)))
  }
  return options
})
