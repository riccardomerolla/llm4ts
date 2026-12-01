// @internal: the story judge, for EpicStories
// The story judge: its rubric, what it is told about a story, and its verdict. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import * as Effect from "effect/Effect"
import { Dimension, Sample, type EvalResult } from "@llm4ts/core/eval/Eval"
import { judge } from "@llm4ts/core/eval/Judge"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { cap } from "@llm4ts/flow/Context"
import { type FlowError } from "@llm4ts/flow/FlowError"
import { StoryVerdict } from "@llm4ts/flow/Stories"
import { ReviewIssue, reviewRulesPreamble } from "@llm4ts/flow/Review"
import type { StoryPlan } from "@llm4ts/flow/StoryPlan"
import { dependenciesOf, type Story } from "@llm4ts/flow/StoryPlan"
import { testsExcuseOf } from "@llm4ts/flow/StoryPlan"
import { FlowLlmError, ReviewResult } from "./index.ts"

export const storyDimensions: ReadonlyArray<Dimension> = [
  Dimension.make({
    name: "provides",
    rubric:
      "Everything the story promised to provide (routes, exports, contracts) exists in the diff and is complete enough for a dependent story to use, and every acceptance criterion listed under 'Done when' is observably met. 2 = all present, complete, every criterion met; 1 = present but partial, or a criterion unmet; 0 = missing."
  }),
  Dimension.make({
    name: "scope",
    rubric:
      "The diff does only what the story describes, inside its owned paths, and does not reimplement what the shared kit already offers. 2 = focused; 1 = minor drift; 0 = unrelated or duplicated work."
  }),
  Dimension.make({
    name: "house-style",
    rubric:
      "The code follows the target's house rules: kit components and hooks only, per-feature messages in both languages, contract-first domains, tests beside the feature. 2 = follows them; 1 = mostly; 0 = ignores them."
  }),
  Dimension.make({
    name: "tests",
    rubric:
      "The story ships deterministic tests in the house style covering its screens or contract. 2 = yes; 1 = thin; 0 = none."
  })
]

/**
 * How much a dimension below the bar blocks (ADR 0031): `provides` short of
 * full always does, since dependents build on it; any dimension at 0 does;
 * a partial score elsewhere is a Warning a follow-up round can close.
 */
export const judgeSeverity = (name: string, score: number): "Critical" | "Warning" =>
  name === "provides" || score <= 0 ? "Critical" : "Warning"

/** What a run holds its stories to beyond the plan: `--defer-tests` excuses `tests` (ADR 0045). */
export interface JudgeBar {
  readonly deferTests?: boolean
}

/**
 * The dimensions a story is held to: all of them, less `tests` when the plan
 * deferred them or the run's bar does.
 */
export const judgedDimensionsOf = (story: Story, bar: JudgeBar = {}): ReadonlyArray<string> =>
  storyDimensions
    .map((dimension) => dimension.name)
    .filter(
      (name) => name !== "tests" || (testsExcuseOf(story) === undefined && bar.deferTests !== true)
    )

const maxScoreOf = (name: string): number =>
  storyDimensions.find((dimension) => dimension.name === name)?.maxScore ?? 2

const subBar = (scored: EvalResult, story: Story, bar: JudgeBar): ReviewResult =>
  ReviewResult.make({
    issues: scored.scores
      .filter(
        (score) =>
          judgedDimensionsOf(story, bar).includes(score.name) &&
          score.score < maxScoreOf(score.name)
      )
      .map((score) =>
        ReviewIssue.make({
          severity: judgeSeverity(score.name, score.score),
          title: `judge[${story.id}]: ${score.name} scored ${score.score}`,
          description: score.reasoning
        })
      ),
    summary: `judge:${story.id}`
  })

/** What a judge is told about a story the plan exempted from tests; nothing otherwise. */
export const testsDeferredLines = (reason: string | undefined): ReadonlyArray<string> =>
  reason === undefined
    ? []
    : [
        `Tests deferred by the plan: ${reason}`,
        "No test file is expected; do not mark any dimension down for its absence."
      ]

/** What a judge is told about a foundation story (ADR 0061); nothing for any other. */
export const foundationLines = (kind: Story["kind"]): ReadonlyArray<string> =>
  kind !== "foundation"
    ? []
    : [
        "This is a foundation story: it scaffolds and configures the project and holds no business",
        "logic. Score `provides` on whether what it promised exists and is wired so a build would",
        "pick it up. Hold configuration and build files (YAML, JSON, XML, properties, lockfiles) to",
        "being correct and consistent with each other, not to the house rules written for source",
        "code, and do not ask for abstractions, messages or structure a later story will add."
      ]

/** What a judge is told under `--defer-tests` (ADR 0045): score tests, hold nothing else to them. */
export const deferTestsLines: ReadonlyArray<string> = [
  "Tests may be deferred to a later round: score `tests` on what the diff shows,",
  "but do not mark any other dimension down because tests are missing."
]

/**
 * What the story judge reads beside the diff: the story, and what every
 * story it depends on provides. Without the dependencies the judge cannot
 * tell the house pattern from a mistake — it once failed a screen for
 * importing `paymentsDomain` from `payments.fake.ts`, exactly where the
 * payments contract story declared it.
 */
export const storyJudgeQuery = (
  story: Story,
  plan?: StoryPlan,
  subject: "diff" | "code" = "diff",
  bar: JudgeBar = {}
): string => {
  const dependencies =
    plan === undefined
      ? []
      : dependenciesOf(plan, story.id).flatMap((id) => {
          const dependency = plan.story(id)
          return dependency === undefined
            ? []
            : [`- ${dependency.id}: ${dependency.provides.join("; ") || "(nothing declared)"}`]
        })
  return [
    `Story: ${story.title}`,
    story.description,
    ...(story.acceptance.length === 0
      ? []
      : [
          "",
          "Done when (the story's acceptance criteria — `provides` is scored against them too):",
          ...story.acceptance.map((criterion, index) => `${index + 1}. ${criterion}`)
        ]),
    "",
    `Provides: ${story.provides.join(", ") || "(none)"}`,
    `Owned paths: ${story.owned.join(", ")}`,
    `Shared read-only: ${story.sharedReadOnly.join(", ") || "(none)"}`,
    ...testsDeferredLines(testsExcuseOf(story)),
    ...foundationLines(story.kind),
    ...(testsExcuseOf(story) === undefined && bar.deferTests === true ? deferTestsLines : []),
    ...(dependencies.length === 0
      ? []
      : [
          "",
          "Already merged, from the stories this one depends on (their declared interface):",
          ...dependencies,
          "Using these exactly as declared (the same module, the same export) is correct and is",
          "never a house-style or scope problem, even where the module is a fake transport."
        ]),
    ...(subject === "code"
      ? [
          "",
          "The story's branch has no changes. Below is the current code of its owned paths on",
          "the epic branch, shown as additions: judge whether the story is already in place —",
          "everything it provides exists and is tested — not the diff's size or novelty."
        ]
      : []),
    "",
    reviewRulesPreamble,
    "",
    "The response holds the complete subject. Judge what it shows; do not explore the",
    "repository, read other files, or run anything."
  ].join("\n")
}

/** The story-level judge over the branch diff, bounded by the character budget. */
export const judgeStory = (
  reasoning: LlmServiceShape,
  story: Story,
  diff: string,
  budget: number,
  plan?: StoryPlan,
  subject: "diff" | "code" = "diff",
  bar: JudgeBar = {}
): Effect.Effect<StoryVerdict, FlowError> =>
  judge(reasoning, storyDimensions)
    .evaluate(
      Sample.make({
        query: storyJudgeQuery(story, plan, subject, bar),
        response: cap(diff, budget).text
      })
    )
    .pipe(
      Effect.mapError(FlowLlmError.from),
      Effect.map((scored) => {
        // Below the bar but not held to it: kept, with why, for the debt (ADR 0045).
        const excused = scored.scores
          .filter(
            (score) =>
              !judgedDimensionsOf(story, bar).includes(score.name) &&
              score.score < maxScoreOf(score.name)
          )
          .map((score) => ({
            id: score.name,
            score: score.score,
            max: maxScoreOf(score.name),
            reasoning: score.reasoning
          }))
        return StoryVerdict.make({
          ...subBar(scored, story, bar),
          dimensions: scored.scores.map((score) => ({
            id: score.name,
            score: score.score,
            max: maxScoreOf(score.name)
          })),
          ...(excused.length === 0 ? {} : { excused })
        })
      })
    )
