// @internal: how strictly Stories reviews one story
/**
 * How strictly one story is reviewed (ADR 0031, 0044, 0061), as one value:
 * where the lenses run, which read it, what sends it back for another round,
 * and what becomes of the findings still open when it merges. Pure; built
 * once per story, read by the task loop, the story review, the judge loop
 * and the rescue.
 */
import type { Reviewer } from "./Reviewer.ts"
import { foundationLenses, isBlocking, minimalReviewers, type SettleRule } from "./Review.ts"
import type { ReviewIssue, ReviewResult } from "./ReviewModel.ts"
import type { Story } from "./StoryPlan.ts"

/**
 * What becomes of the findings a story merges with: `defer` writes them for
 * a refine round (ADR 0031); `carry` only logs them (a foundation story);
 * `revise` logs the Info ones and turns the rest into one last revision task
 * (ADR 0061).
 */
export type Leftovers = "defer" | "carry" | "revise"

export interface StoryReviewPolicy {
  /** Where the lenses run: once on the story's diff, or on every task (ADR 0044). */
  readonly at: "story" | "task"
  /** The lenses of the story review. */
  readonly lenses: ReadonlyArray<Reviewer>
  /** The lenses of a task's review; undefined leaves the task loop its own default. */
  readonly taskLenses: ReadonlyArray<Reviewer> | undefined
  /** `blocking`: only a Critical finding sends the story back for another round. */
  readonly settle: SettleRule
  readonly leftovers: Leftovers
}

export interface StoryReviewSettings {
  readonly reviewAt?: "task" | "story" | undefined
  readonly deferNonBlocking?: boolean | undefined
  readonly reviewers?: ReadonlyArray<Reviewer> | undefined
}

export const storyReviewPolicyOf = (
  story: Story,
  settings: StoryReviewSettings
): StoryReviewPolicy => {
  const foundation = story.kind === "foundation"
  const deferring = settings.deferNonBlocking === true
  const roster = settings.reviewers ?? minimalReviewers
  return {
    at: settings.reviewAt === "story" ? "story" : "task",
    lenses: foundation ? foundationLenses(roster) : roster,
    taskLenses: foundation ? foundationLenses(roster) : settings.reviewers,
    settle: deferring || foundation ? "blocking" : "clean",
    leftovers: deferring ? "defer" : foundation ? "carry" : "revise"
  }
}

/** Whether a finding keeps the story from moving on under this policy. */
export const holdsBack = (policy: StoryReviewPolicy, issue: ReviewIssue): boolean =>
  policy.settle === "clean" || isBlocking(issue)

/** Whether a verdict lets the story move on: clean, or nothing in it holds the story back. */
export const clears = (policy: StoryReviewPolicy, verdict: ReviewResult): boolean =>
  verdict.isClean || !verdict.issues.some((issue) => holdsBack(policy, issue))
