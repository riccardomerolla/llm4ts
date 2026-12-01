// @internal: the BLOCKED_ON second opinion, for EpicStories
// The second opinion on a coder's BLOCKED_ON claim. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { type JsonSchema } from "@llm4ts/core/Models"
import { cap } from "@llm4ts/flow/Context"
import { structuredAndPublish } from "@llm4ts/flow/Usage"
import { type FlowError } from "@llm4ts/flow/FlowError"
import { type FlowEventsShape } from "@llm4ts/flow/FlowEvents"
import { type PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { BlockedVerdict } from "@llm4ts/flow/Stories"
import type { StoryPlan } from "@llm4ts/flow/StoryPlan"
import { pathsNamedIn, type Story } from "@llm4ts/flow/StoryPlan"

export const blockedVerdictJsonSchema: JsonSchema = {
  type: "object",
  properties: {
    real: { type: "boolean" },
    reason: { type: "string" }
  },
  required: ["real", "reason"]
}

const excerptLimit = 6_000

/**
 * The executor's `verifyBlocked`: the reasoning seat reads the claim, the
 * plan, and the named files as they are in the story's worktree, and decides
 * whether the plan really has a gap. Only claims the plan alone cannot
 * settle reach it.
 */
export const verifyBlockedOn =
  (
    reasoning: LlmServiceShape,
    events: FlowEventsShape,
    files: PlainFileStoreShape,
    plan: StoryPlan
  ) =>
  (story: Story, need: string, workDir: string): Effect.Effect<BlockedVerdict, FlowError> =>
    Effect.gen(function* () {
      const excerpts: Array<string> = []
      for (const path of pathsNamedIn(plan, need).slice(0, 4)) {
        const text = yield* files
          .read(join(workDir, path))
          .pipe(Effect.catch(() => Effect.succeed("(a directory, or unreadable)")))
        excerpts.push(
          `### ${path}`,
          text === undefined ? "(does not exist in the working tree)" : cap(text, excerptLimit).text
        )
      }
      const others = plan.stories
        .filter((other) => other.id !== story.id)
        .map(
          (other) =>
            `- ${other.id} (depends on: ${other.dependsOn.join(", ") || "nothing"}) owns ${other.owned.join(", ")}; provides ${other.provides.join("; ")}`
        )
      const prompt = [
        "A coding agent implementing ONE story of a parallel epic stopped and claimed it is blocked",
        "on work another story owns. Decide whether the claim is REAL.",
        "",
        "It is real only when the needed work is absent from the agent's working tree, is not",
        "within its own owned paths, and no story it depends on provides it: the plan has a gap.",
        "It is NOT real when the thing exists (perhaps in another file or under another name), when",
        "the agent can build it inside its owned paths, when a later story owns it, or when the",
        "problem is tooling or a type error the agent can fix itself.",
        "",
        `Story ${story.id}: ${story.title}`,
        story.description,
        `Depends on: ${story.dependsOn.join(", ") || "nothing"}`,
        `Owns: ${story.owned.join(", ")}`,
        `Reads: ${story.sharedReadOnly.join(", ") || "nothing"}`,
        "",
        "The other stories:",
        ...others,
        "",
        `The claim: BLOCKED_ON: ${need}`,
        "",
        "The paths the claim names, as they are in the agent's working tree:",
        ...(excerpts.length === 0 ? ["(the claim names no repository path)"] : excerpts),
        "",
        'Respond only with JSON: {"real": true|false, "reason": "..."}. The reason is shown to the',
        "agent when the claim is rejected: say concretely where to look or what to do."
      ].join("\n")
      return yield* structuredAndPublish(
        reasoning,
        events,
        prompt,
        BlockedVerdict,
        blockedVerdictJsonSchema
      )
    })
