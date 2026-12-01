// @internal: refine rounds, for EpicStories
// Refine rounds (ADR 0021): follow-up stories planned from feedback on a finished epic. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { structuredAndPublish } from "@llm4ts/flow/Usage"
import { LandingFailed, RefineRefused, type FlowError } from "@llm4ts/flow/FlowError"
import { type FlowEventsShape } from "@llm4ts/flow/FlowEvents"
import { type GitToolShape } from "@llm4ts/flow/GitTool"
import {
  RefineProposal,
  assembleRound,
  earlierStories,
  refineProposalJsonSchema,
  renderNotPlanned,
  roundPrefix,
  roundRepair,
  type EarlierStory,
  type NotPlanned
} from "@llm4ts/flow/RefineRound"
import { type PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import type { StoryPlan } from "@llm4ts/flow/StoryPlan"
import { makeStoryPlanStore } from "@llm4ts/flow/StoryPlan"
import { validateStoryPlan } from "@llm4ts/flow/StoryPlan"
import type { FlowLlmError } from "./index.ts"
import { ScriptUsage } from "./index.ts"

import type { EpicChoice, EpicSummary, RoundOnDisk } from "./EpicStoriesEpics.ts"
import { roundDir } from "./EpicStoriesEpics.ts"
import { epicUsage } from "./EpicStoriesFlags.ts"
import { epicIdFor, orientationBlock, pruneUnknownAnchors } from "./EpicStoriesPlan.ts"

export interface RefinePlanInputs {
  readonly epicId: string
  readonly round: number
  readonly guidance: string
  /** Every story merged before this round: what was built, and where. */
  readonly earlier: ReadonlyArray<EarlierStory>
  /** The epic's brief, when it has one. */
  readonly brief?: string
  /** The previous round's not-planned list. */
  readonly openItems?: string
  /** The repository digest (`orientationFor`), so stories can name real paths. */
  readonly orientation?: string
}

/** The round planner's constraints: the story planner's, for feedback on finished work. */
export const refinePlanInstructions = (inputs: RefinePlanInputs): string =>
  [
    "You are the orchestrator of a parallel implementation. The epic below is finished: every",
    "story is merged into the epic branch, which is checked out in front of you. A person tried",
    "it and gave the feedback at the end of this message. Turn the feedback into follow-up",
    "stories that independent coding agents will implement AT THE SAME TIME, each in its own git",
    "worktree, each confined to the paths it owns. Read the code before you answer.",
    "",
    "Rules (violations are rejected mechanically):",
    "- Every story has a kebab-case id, a title, a description precise enough to implement alone,",
    "  `dependsOn`, `owned` (repo-relative paths it may create or change), `sharedReadOnly`",
    "  (prefixes it may read but never change), and `provides`.",
    "- One story per feedback item, or per group of items that change the same files. The",
    "  description quotes the feedback items it answers, word for word.",
    "- `owned` lists the files the story will change, existing files included: name them from the",
    "  code. The earlier stories below are merged, so their paths are free to claim.",
    "- `owned` sets are pairwise DISJOINT within this round: items that need the same file go",
    "  into ONE story.",
    "- `dependsOn` names stories of THIS round only, and only when one needs the other's result.",
    "- `provides` says what the person who gave the feedback will see changed.",
    "- `readFirst` names one to four existing paths the coder reads before changing anything;",
    "  `acceptance` lists two to six observable outcomes a reviewer can check from the diff.",
    "- Tests that cover the changed behaviour are updated in the same story, and the test files",
    "  are in its `owned`.",
    "- Shared surfaces (the kit, the theme, house rules) are owned only by a story the feedback",
    "  asks to change them.",
    "- An item that is unclear, contradicts another item, or cannot be tied to a file is NOT",
    "  guessed: it goes to `notPlanned` with the question whose answer would make it plannable.",
    `- Ids are short; each is prefixed \`${roundPrefix(inputs.round)}\` for you (round ${inputs.round} of epic "${inputs.epicId}").`,
    "",
    "Respond only with JSON:",
    '{"stories":[{"id":"...","title":"...","description":"...","dependsOn":[],"owned":[],',
    '"sharedReadOnly":[],"readFirst":[],"acceptance":[],"provides":[]}],',
    '"notPlanned":[{"item":"...","reason":"..."}]}',
    "",
    "Earlier stories (merged: what was built, and where):",
    ...(inputs.earlier.length === 0
      ? ["(none)"]
      : inputs.earlier.map(
          (story) =>
            `- ${story.id}: ${story.title} — owns: ${story.owned.join(", ")} — provides: ${story.provides.join("; ")}`
        )),
    ...(inputs.brief === undefined ? [] : ["", "The epic's approved brief:", inputs.brief]),
    ...(inputs.openItems === undefined
      ? []
      : [
          "",
          "Left unplanned in the previous round (the new feedback may answer these):",
          inputs.openItems
        ]),
    "",
    "Target repository guidance (house rules and layout — the vocabulary to use):",
    inputs.guidance,
    ...orientationBlock(inputs.orientation)
  ].join("\n")

export const generateRefineProposal = (
  reasoning: LlmServiceShape,
  events: FlowEventsShape,
  inputs: RefinePlanInputs & { readonly feedback: string }
): Effect.Effect<RefineProposal, FlowLlmError> =>
  structuredAndPublish(
    reasoning,
    events,
    `${refinePlanInstructions(inputs)}\n\nFeedback:\n${inputs.feedback}`,
    RefineProposal,
    refineProposalJsonSchema
  )

export interface PlanRoundDeps {
  readonly files: PlainFileStoreShape
  readonly reasoning: LlmServiceShape
  readonly events: FlowEventsShape
  /** The epic's state folder. */
  readonly stateDir: string
  readonly epicId: string
  readonly round: number
  readonly feedback: string
  readonly guidance: string
  /** The epic's plan and every earlier round's. */
  readonly plans: ReadonlyArray<StoryPlan>
  readonly brief?: string
  readonly orientation?: string
  /** The epic checkout, to prune `readFirst` anchors to paths that exist. */
  readonly git?: Pick<GitToolShape, "listFiles">
}

const bulletLines = (markdown: string): string =>
  markdown
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .join("\n")

/**
 * Plans a round from feedback and writes it: `feedback.md`, `plan.md`, and
 * `not-planned.md` when something was left out. Nothing is written unless the
 * plan is valid, and no round is created when no story could be planned.
 */
export const planRound = Effect.fn("flows/epic-stories.planRound")(function* (
  deps: PlanRoundDeps
): Effect.fn.Return<
  { readonly plan: StoryPlan | undefined; readonly notPlanned: ReadonlyArray<NotPlanned> },
  FlowError
> {
  const open =
    deps.round > 1
      ? bulletLines(
          (yield* deps.files.read(
            join(roundDir(deps.stateDir, deps.round - 1), "not-planned.md")
          )) ?? ""
        )
      : ""
  const earlier = earlierStories(deps.plans)
  const proposal = yield* generateRefineProposal(deps.reasoning, deps.events, {
    epicId: deps.epicId,
    round: deps.round,
    guidance: deps.guidance,
    earlier,
    feedback: deps.feedback,
    ...(deps.brief === undefined ? {} : { brief: deps.brief }),
    ...(deps.orientation === undefined ? {} : { orientation: deps.orientation }),
    ...(open.length === 0 ? {} : { openItems: open })
  })
  if (proposal.stories.length === 0) {
    return { plan: undefined, notPlanned: proposal.notPlanned }
  }
  const assembled = assembleRound({
    epicId: deps.epicId,
    round: deps.round,
    feedback: deps.feedback,
    proposal,
    earlier: earlier.map((story) => story.id)
  })
  const plan = yield* validateStoryPlan(
    deps.git === undefined
      ? assembled
      : yield* pruneUnknownAnchors(assembled, deps.git, deps.events)
  )
  const dir = roundDir(deps.stateDir, deps.round)
  yield* deps.files.writeAtomic(join(dir, "feedback.md"), `${deps.feedback}\n`)
  // Always written: a reused folder must not keep an older round's list.
  yield* deps.files.writeAtomic(
    join(dir, "not-planned.md"),
    renderNotPlanned(deps.round, proposal.notPlanned)
  )
  // The plan goes last: it is what makes the folder a round.
  yield* makeStoryPlanStore(deps.files).save(join(dir, "plan.md"), plan)
  return { plan, notPlanned: proposal.notPlanned }
})

/**
 * The epic a `--refine` run works on. The text on the command line is
 * feedback, so it never names or creates an epic: only one with a story plan
 * can take a round.
 */
export const refineEpic = (
  choice: EpicChoice
): Effect.Effect<EpicSummary, RefineRefused | ScriptUsage> =>
  choice._tag === "Existing"
    ? Effect.succeed(choice.epic)
    : choice._tag === "Brief"
      ? Effect.fail(
          RefineRefused.make({
            epicId: choice.dir,
            reason: "it has no story plan yet: run the epic first"
          })
        )
      : Effect.fail(
          ScriptUsage.make({
            message: `--refine needs a finished epic, and this repository has none to pick: run an epic first, or name one with --epic <id>\n${epicUsage}`
          })
        )

/**
 * The planned epic a choice lands on: the one picked, or the one whose folder
 * the given text derives (an epic rerun by its text is still that epic).
 */
export const epicOnDisk = (
  choice: EpicChoice,
  epics: ReadonlyArray<EpicSummary>
): EpicSummary | undefined =>
  choice._tag === "Existing"
    ? choice.epic
    : choice._tag === "Text"
      ? epics.find((epic) => epic.dir === epicIdFor(choice.prompt))
      : undefined

/** The rounds as the landing takes them; one whose plan cannot be read stops it. */
export const landRounds = (
  epicId: string,
  target: string,
  rounds: ReadonlyArray<RoundOnDisk>
): Effect.Effect<
  ReadonlyArray<{ readonly plan: StoryPlan; readonly stateDir: string }>,
  LandingFailed
> =>
  Effect.forEach(rounds, (round) =>
    round.plan === undefined
      ? Effect.fail(
          LandingFailed.make({
            epicBranch: `epic/${epicId}`,
            target,
            reason: `round ${round.round}'s plan cannot be read (${round.unreadable ?? ""}); ${roundRepair(round.round)}`
          })
        )
      : Effect.succeed({ plan: round.plan, stateDir: round.stateDir })
  )
