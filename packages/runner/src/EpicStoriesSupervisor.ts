// @internal: the epic-stories supervisor seat, for EpicStories
/**
 * The supervisor of an epic-stories run (ADR 0063), as a read-only seat: it
 * is shown a failed story against the whole epic and answers with tasks and
 * advice for one retry, or a note for a review that is not converging.
 */
import * as Effect from "effect/Effect"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import type { JsonSchema } from "@llm4ts/core/Models"
import type { FlowEventsShape } from "@llm4ts/flow/FlowEvents"
import {
  SupervisorPlan,
  type StorySupervisorShape,
  type SupervisedFailure,
  type SupervisedSlowTurn,
  type SupervisedStall
} from "@llm4ts/flow/Stories"
import { dependenciesOf, type StoryPlan } from "@llm4ts/flow/StoryPlan"
import { structuredAndPublish } from "@llm4ts/flow/Usage"

export const supervisorPlanJsonSchema: JsonSchema = {
  type: "object",
  properties: {
    diagnosis: { type: "string" },
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: { title: { type: "string" }, description: { type: "string" } },
        required: ["title", "description"]
      }
    },
    advice: { type: "string" },
    unfreeze: { type: "array", items: { type: "string" } },
    needsPerson: { type: "string" }
  },
  required: ["diagnosis", "tasks", "advice"]
}

const epicLines = (failure: SupervisedFailure): ReadonlyArray<string> =>
  failure.epic.map(
    (story) =>
      `- ${story.id} (${story.status})${story.id === failure.story.id ? " ← this story" : ""}${
        story.reason === undefined ? "" : `: ${story.reason.split("\n")[0] ?? ""}`
      }`
  )

/** What the supervisor is asked about a failed story. */
export const supervisorFailurePrompt = (
  failure: SupervisedFailure,
  plan: StoryPlan,
  /** Whether it may release a frozen red test (ADR 0064). */
  mayUnfreeze = true
): string => {
  const story = failure.story
  const dependencies = dependenciesOf(plan, story.id).flatMap((id) => {
    const dependency = plan.story(id)
    return dependency === undefined
      ? []
      : [`- ${id} provides: ${dependency.provides.join("; ") || "(nothing declared)"}`]
  })
  return [
    "You supervise a team of coding agents implementing an epic as parallel stories. Each agent",
    "sees only its own story. You see all of them. One story has just failed after its own",
    "review rounds and rescue. Decide whether one more attempt can succeed, and if so what the",
    "coder must do differently.",
    "",
    "Rules:",
    "- Answer with tasks for the story's own plan and advice for its coder. Each task is one",
    "  small, checkable change inside the story's owned paths, described by its outcome.",
    "- Use what the story's coder could not see: what other stories provide, what failed the",
    "  same way elsewhere, what the findings keep repeating.",
    ...(mayUnfreeze && failure.frozenTests.length > 0
      ? [
          "- The story's red tests were written before its code and are frozen: its coder cannot",
          "  change them. You may release one, by listing its path in `unfreeze`, ONLY when the",
          "  test itself is what is wrong: it reaches its subject by reflection, stubs what it",
          "  never uses, tests the test framework, or forced a hack into production code to pass.",
          "  Then give a task that rewrites that test to check the same outcomes directly, and a",
          "  task that removes what the production code did to satisfy the old test. Never",
          "  release a test because the implementation fails it.",
          "- You cannot change the story plan, another story's files or a review rule. If the",
          "  story can only succeed by changing one of those, give no tasks and say in",
          "  `needsPerson` what a person has to decide."
        ]
      : [
          "- You cannot change the story plan, another story's files, a test frozen by the red",
          "  phase, or a review rule. If the story can only succeed by changing one of those,",
          "  give no tasks and say in `needsPerson` what a person has to decide."
        ]),
    "- If another attempt would repeat the same failure, give no tasks. A wasted retry costs",
    "  more than a failed story.",
    "",
    `Story ${story.id}: ${story.title}`,
    story.description.trim(),
    ...(story.acceptance.length === 0
      ? []
      : ["Done when:", ...story.acceptance.map((line) => `- ${line}`)]),
    `Owned paths: ${story.owned.join(", ")}`,
    ...(failure.frozenTests.length === 0
      ? []
      : ["Frozen red tests:", ...failure.frozenTests.map((path) => `- ${path}`)]),
    ...(dependencies.length === 0 ? [] : ["Depends on:", ...dependencies]),
    "",
    `It failed${failure.kind === undefined ? "" : ` (${failure.kind})`}: ${failure.reason}`,
    "",
    "The epic's stories now:",
    ...epicLines(failure),
    "",
    "The story's findings log (most recent last):",
    failure.findings.trim().length === 0 ? "(empty)" : failure.findings,
    "",
    "Respond only with JSON:",
    '{"diagnosis":"...","tasks":[{"title":"...","description":"..."}],"advice":"...","unfreeze":["..."],"needsPerson":"..."}'
  ].join("\n")
}

/** What the supervisor is asked about a review that is not converging. */
export const supervisorStallPrompt = (stall: SupervisedStall, plan: StoryPlan): string =>
  [
    "You supervise a team of coding agents implementing an epic as parallel stories. One story's",
    `review left as many findings after round ${stall.round} as the round before: its coder is not`,
    "closing them. In at most five sentences, tell the coder what to do differently in the next",
    "fix turn: which finding to settle first, what the findings have in common, what another",
    "story already provides. Do not restate the findings.",
    "",
    `Story ${stall.story.id}: ${stall.story.title}`,
    stall.story.description.trim(),
    `Owned paths: ${stall.story.owned.join(", ")}`,
    "",
    "The epic's other stories:",
    ...plan.stories
      .filter((other) => other.id !== stall.story.id)
      .map(
        (other) => `- ${other.id}: provides ${other.provides.join("; ") || "(nothing declared)"}`
      ),
    "",
    "Findings still open:",
    stall.findings
  ].join("\n")

/** What the supervisor is asked about a coder turn that has run long (ADR 0065). */
export const supervisorSlowTurnPrompt = (slow: SupervisedSlowTurn, plan: StoryPlan): string => {
  const story = slow.story
  return [
    "You supervise a team of coding agents implementing an epic as parallel stories. One story's",
    `coder has been inside a single turn for ${slow.minutes} minute(s) and ${slow.toolCalls} tool call(s) without`,
    "finishing it. You cannot talk to it while it works. You can end the turn and start it again",
    "with your advice; what it changed stays in its working tree.",
    "",
    "Read what it did last and decide:",
    "- If it is making steady progress toward the story (new files, tests going from red to",
    "  green, a different step each time), leave `advice` empty. Restarting costs it its train",
    "  of thought, so do not restart a turn that is merely slow.",
    "- If it is stuck (the same failure again and again, exploring without editing, fighting its",
    "  tools or the environment, working outside the story, rebuilding what another story",
    "  provides), write `advice`: at most six sentences saying what it is doing wrong and the",
    "  next concrete step to take instead. Name files and commands. Do not restate the story.",
    ...(slow.asked === 0
      ? []
      : [
          `You were shown this story's turns ${slow.asked} time(s) before; do not repeat yourself.`
        ]),
    "",
    `Story ${story.id}: ${story.title}`,
    story.description.trim(),
    ...(story.acceptance.length === 0
      ? []
      : ["Done when:", ...story.acceptance.map((line) => `- ${line}`)]),
    `Owned paths: ${story.owned.join(", ")}`,
    "",
    "The epic's other stories:",
    ...plan.stories
      .filter((other) => other.id !== story.id)
      .map(
        (other) => `- ${other.id}: provides ${other.provides.join("; ") || "(nothing declared)"}`
      ),
    "",
    "What the coder did and said last in this turn (`$` a tool call, `>` its own words):",
    slow.activity.trim().length === 0 ? "(nothing: no output at all)" : slow.activity,
    "",
    "The story's findings log (most recent last):",
    slow.findings.trim().length === 0 ? "(empty)" : slow.findings,
    "",
    'Respond only with JSON: {"diagnosis":"<what the coder is doing>","tasks":[],"advice":"<your advice, or empty>"}'
  ].join("\n")
}

/** The supervisor over one unit's plan, asked through a read-only seat. */
export const storySupervisor = (deps: {
  readonly seat: LlmServiceShape
  readonly events: FlowEventsShape
  readonly plan: StoryPlan
  /** Whether it may release a frozen red test (ADR 0064); default true. */
  readonly mayUnfreeze?: boolean
}): StorySupervisorShape => ({
  onFailure: (failure) =>
    Effect.map(
      structuredAndPublish(
        deps.seat,
        deps.events,
        supervisorFailurePrompt(failure, deps.plan, deps.mayUnfreeze !== false),
        SupervisorPlan,
        supervisorPlanJsonSchema
      ),
      // A supervisor without the power releases nothing, whatever it answered.
      (answer) =>
        deps.mayUnfreeze === false && answer.unfreeze !== undefined
          ? SupervisorPlan.make({
              diagnosis: answer.diagnosis,
              tasks: answer.tasks,
              advice: answer.advice,
              ...(answer.needsPerson === undefined ? {} : { needsPerson: answer.needsPerson })
            })
          : answer
    ),
  onStalledReview: (stall) =>
    Effect.map(
      structuredAndPublish(
        deps.seat,
        deps.events,
        [
          supervisorStallPrompt(stall, deps.plan),
          "",
          'Respond only with JSON: {"diagnosis":"","tasks":[],"advice":"<your note>"}'
        ].join("\n"),
        SupervisorPlan,
        supervisorPlanJsonSchema
      ),
      (answer) => (answer.advice.trim().length === 0 ? undefined : answer.advice)
    ),
  onSlowTurn: (slow) =>
    Effect.map(
      structuredAndPublish(
        deps.seat,
        deps.events,
        supervisorSlowTurnPrompt(slow, deps.plan),
        SupervisorPlan,
        supervisorPlanJsonSchema
      ),
      (answer) => (answer.advice.trim().length === 0 ? undefined : answer.advice)
    )
})
