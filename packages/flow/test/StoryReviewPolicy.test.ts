import { assert, describe, it } from "@effect/vitest"
import {
  adversarialReviewer,
  correctnessReviewer,
  minimalReviewers,
  ReviewIssue,
  ReviewResult
} from "@llm4ts/flow/Review"
import { Story } from "@llm4ts/flow/StoryPlan"
import { clears, holdsBack, storyReviewPolicyOf } from "@llm4ts/flow/StoryReviewPolicy"

const plain = Story.make({ id: "a", title: "A", description: "a", owned: ["src/a"] })
const foundation = Story.make({ ...plain, kind: "foundation" })

const issue = (severity: "Critical" | "Warning" | "Info") =>
  ReviewIssue.make({ severity, title: severity, description: "" })

describe("StoryReviewPolicy", () => {
  it("is one row per kind of story and of run", () => {
    const rows = [
      { story: plain, deferring: false, settle: "clean", leftovers: "revise" },
      { story: plain, deferring: true, settle: "blocking", leftovers: "defer" },
      { story: foundation, deferring: false, settle: "blocking", leftovers: "carry" },
      // Deferring wins over the kind: the findings wait for the refine round.
      { story: foundation, deferring: true, settle: "blocking", leftovers: "defer" }
    ] as const
    for (const row of rows) {
      for (const reviewAt of ["story", "task", undefined] as const) {
        const policy = storyReviewPolicyOf(row.story, {
          reviewAt,
          deferNonBlocking: row.deferring
        })
        assert.strictEqual(policy.at, reviewAt === "story" ? "story" : "task")
        assert.strictEqual(policy.settle, row.settle)
        assert.strictEqual(policy.leftovers, row.leftovers)
      }
    }
  })

  it("a story is read by the configured lenses; a foundation one by correctness alone", () => {
    assert.deepStrictEqual(storyReviewPolicyOf(plain, {}).lenses, minimalReviewers)
    // Unset, a task's review keeps the task loop's own default.
    assert.isUndefined(storyReviewPolicyOf(plain, {}).taskLenses)
    const configured = [adversarialReviewer, correctnessReviewer]
    assert.deepStrictEqual(
      storyReviewPolicyOf(plain, { reviewers: configured }).taskLenses,
      configured
    )
    for (const reviewers of [undefined, configured]) {
      const policy = storyReviewPolicyOf(foundation, { reviewers })
      assert.deepStrictEqual(policy.lenses, [correctnessReviewer])
      assert.deepStrictEqual(policy.taskLenses, [correctnessReviewer])
    }
    // A roster without the correctness lens leaves a foundation story to its gates and judge.
    assert.deepStrictEqual(
      storyReviewPolicyOf(foundation, { reviewers: [adversarialReviewer] }).lenses,
      []
    )
  })

  it("under `clean` every finding holds the story back; under `blocking` only a Critical one", () => {
    const strict = storyReviewPolicyOf(plain, {})
    const lenient = storyReviewPolicyOf(foundation, {})
    for (const severity of ["Critical", "Warning", "Info"] as const) {
      assert.isTrue(holdsBack(strict, issue(severity)))
      assert.strictEqual(holdsBack(lenient, issue(severity)), severity === "Critical")
    }
    const none = ReviewResult.make({ issues: [] })
    const warned = ReviewResult.make({ issues: [issue("Warning"), issue("Info")] })
    const blocked = ReviewResult.make({ issues: [issue("Warning"), issue("Critical")] })
    assert.isTrue(clears(strict, none))
    assert.isFalse(clears(strict, warned))
    assert.isTrue(clears(lenient, none))
    assert.isTrue(clears(lenient, warned))
    assert.isFalse(clears(lenient, blocked))
  })
})
