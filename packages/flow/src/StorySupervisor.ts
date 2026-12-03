// @internal: the epic's supervisor, for Stories
/**
 * The supervisor of a run of stories (ADR 0063). A story's coder, reviewers
 * and judge see one story; the supervisor sees the epic. When a story fails
 * it says what to add to that story's plan before one retry, and when a
 * story's review is not converging it gives the next fix turn one note.
 * It never changes the story plan itself, a test, or a rule: tasks and
 * advice only.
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
   * Set when the story cannot be fixed inside it (a frozen test that is
   * wrong, a contract another story owns): what a person has to decide.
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
  readonly epic: ReadonlyArray<EpicStanding>
}

export interface SupervisedStall {
  readonly story: Story
  /** The review round whose findings did not shrink. */
  readonly round: number
  /** The findings still open, one per line. */
  readonly findings: string
}

export interface StorySupervisorShape {
  /** A story failed: what to add to its plan before one retry; undefined leaves it failed. */
  readonly onFailure: (
    failure: SupervisedFailure
  ) => Effect.Effect<SupervisorPlan | undefined, FlowError>
  /** A review round left as many findings as the one before: one note for the next fix turn. */
  readonly onStalledReview: (stall: SupervisedStall) => Effect.Effect<string | undefined, FlowError>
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

/** The tasks as they go on the story's plan: titled as the supervisor's, the advice with each. */
export const supervisorTasks = (
  plan: SupervisorPlan
): ReadonlyArray<{ readonly title: string; readonly description: string }> =>
  plan.tasks.map((task, index) => ({
    title: `Supervisor ${index + 1}: ${task.title}`,
    description: [
      task.description.trim(),
      ...(plan.advice.trim().length === 0
        ? []
        : ["", "From the epic's supervisor, who sees every story:", plan.advice.trim()]),
      "",
      "Stay inside your owned paths, weaken no test, and leave a frozen red test as it is."
    ].join("\n")
  }))
