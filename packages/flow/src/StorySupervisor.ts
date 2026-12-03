// @internal: the epic's supervisor, for Stories
/**
 * The supervisor of a run of stories (ADR 0063). A story's coder, reviewers
 * and judge see one story; the supervisor sees the epic. When a story fails
 * it says what to add to that story's plan before one retry, and when a
 * story's review is not converging it gives the next fix turn one note.
 * When a coder turn runs long it reads what the coder is doing and may
 * restart the turn with advice (ADR 0065).
 * It never changes the story plan itself or a rule. It may release a red
 * test the red phase froze, when the test is what is wrong (ADR 0064): the
 * retry may then rewrite it, and it is frozen again afterwards.
 */
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { FlowError, StoryFailureKind } from "./FlowError.ts"
import type { OutcomeStatus } from "./StoriesModel.ts"
import type { Story } from "./StoryPlan.ts"

/** One task the supervisor adds to a failed story's plan. */
export class SupervisorTask extends Schema.Class<SupervisorTask>("SupervisorTask")({
  title: Schema.String,
  description: Schema.String
}) {}

/** What the supervisor decides for a failed story. */
export class SupervisorPlan extends Schema.Class<SupervisorPlan>("SupervisorPlan")({
  /** Why the story failed, in a sentence or two, for the findings log and the report. */
  diagnosis: Schema.String,
  /** Tasks for the story's own plan, run by its task loop on the retry. Empty: no retry. */
  tasks: Schema.Array(SupervisorTask),
  /** What the retry's coder should know that the story alone does not show. */
  advice: Schema.String,
  /**
   * Frozen red tests the retry may rewrite (ADR 0064), by path: only when
   * the test itself is what is wrong. Each must keep naming the acceptance
   * criteria it names, and is frozen again when the retry's tasks finish.
   */
  unfreeze: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Set when the story cannot be fixed inside it (a contract another story
   * owns, a plan that is wrong): what a person has to decide.
   */
  needsPerson: Schema.optionalKey(Schema.String)
}) {}

/** Where every story of the epic stands, as the supervisor is shown it. */
export interface EpicStanding {
  readonly id: string
  readonly title: string
  readonly status: OutcomeStatus | "running" | "planned"
  readonly reason?: string
}

export interface SupervisedFailure {
  readonly story: Story
  readonly reason: string
  readonly kind: StoryFailureKind | undefined
  /** The tail of the story's findings log: review rounds, judge verdicts, gate failures. */
  readonly findings: string
  /** The red tests the story may not change: what `unfreeze` can release. */
  readonly frozenTests: ReadonlyArray<string>
  readonly epic: ReadonlyArray<EpicStanding>
}

export interface SupervisedStall {
  readonly story: Story
  /** The review round whose findings did not shrink. */
  readonly round: number
  /** The findings still open, one per line. */
  readonly findings: string
}

/** A coder turn that has run long (ADR 0065), as the supervisor is shown it. */
export interface SupervisedSlowTurn {
  readonly story: Story
  /** How long the turn has run. */
  readonly minutes: number
  /** Tool calls the turn made so far. */
  readonly toolCalls: number
  /** What the coder did and said last, oldest first. */
  readonly activity: string
  /** The tail of the story's findings log. */
  readonly findings: string
  /** How many times this story's turns were shown before this one. */
  readonly asked: number
}

export interface StorySupervisorShape {
  /** A story failed: what to add to its plan before one retry; undefined leaves it failed. */
  readonly onFailure: (
    failure: SupervisedFailure
  ) => Effect.Effect<SupervisorPlan | undefined, FlowError>
  /** A review round left as many findings as the one before: one note for the next fix turn. */
  readonly onStalledReview: (stall: SupervisedStall) => Effect.Effect<string | undefined, FlowError>
  /**
   * A coder turn has run long (ADR 0065): advice ends the turn and starts it
   * again with that advice; undefined lets it run on. A supervisor without
   * this is never asked.
   */
  readonly onSlowTurn?: (slow: SupervisedSlowTurn) => Effect.Effect<string | undefined, FlowError>
}

export class StorySupervisor extends Context.Service<StorySupervisor, StorySupervisorShape>()(
  "@llm4ts/flow/Stories/StorySupervisor"
) {}

export const StorySupervisorLive = (supervisor: StorySupervisorShape) =>
  Layer.succeed(StorySupervisor)(supervisor)

/** How many times the supervisor may send one story back. */
export const supervisedRetriesPerStory = 1

/** How many supervised retries one run of `stories` stories may spend in all. */
export const supervisedRetriesPerRun = (stories: number): number =>
  Math.max(2, Math.ceil(stories / 3))

/** How many times one story's slow turns are shown to the supervisor. */
export const slowTurnChecksPerStory = 3

/** How many of one story's turns the supervisor may end and restart with advice. */
export const slowTurnAdvicePerStory = 2

/** The tasks as they go on the story's plan: titled as the supervisor's, the advice with each. */
export const supervisorTasks = (
  plan: SupervisorPlan,
  /** The frozen tests this retry may rewrite: the ones the supervisor released. */
  released: ReadonlyArray<string> = []
): ReadonlyArray<{ readonly title: string; readonly description: string }> =>
  plan.tasks.map((task, index) => ({
    title: `Supervisor ${index + 1}: ${task.title}`,
    description: [
      task.description.trim(),
      ...(plan.advice.trim().length === 0
        ? []
        : ["", "From the epic's supervisor, who sees every story:", plan.advice.trim()]),
      "",
      ...(released.length === 0
        ? ["Stay inside your owned paths, weaken no test, and leave a frozen red test as it is."]
        : [
            "The supervisor released these red tests for a rewrite; you may change them now:",
            ...released.map((path) => `- ${path}`),
            "Keep every `[story#n]` tag they carry in a test name: a rewrite may change how an",
            "outcome is checked, never stop checking it. They are frozen again when your tasks",
            "finish. Stay inside your owned paths and leave every other frozen test as it is."
          ])
    ].join("\n")
  }))
