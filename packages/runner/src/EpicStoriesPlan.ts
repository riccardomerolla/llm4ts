// @internal: the story planner, for EpicStories
// The story planner: its instructions, its schema, and the plan it returns. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import * as Effect from "effect/Effect"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { type JsonSchema } from "@llm4ts/core/Models"
import { structuredAndPublish } from "@llm4ts/flow/Usage"
import { type FlowError } from "@llm4ts/flow/FlowError"
import { Info, type FlowEventsShape } from "@llm4ts/flow/FlowEvents"
import { testPaths } from "@llm4ts/flow/TestEvidence"
import { type GitToolShape } from "@llm4ts/flow/GitTool"
import { stableHash } from "@llm4ts/flow/Plan"
import { StoryPlan, isSafeAnchor, pruneReadFirst } from "@llm4ts/flow/StoryPlan"
import type { FlowLlmError } from "./index.ts"

/** A readable, stable epic id: the first words of the epic plus a content hash. */
export const epicIdFor = (epic: string): string => {
  const slug = epic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .filter((part) => part.length > 0)
    .slice(0, 4)
    .join("-")
  return `${slug.length === 0 ? "epic" : slug}-${stableHash(epic).slice(0, 6)}`
}

/** One story of the plan as the planner writes it; flows extend its properties (ADR 0042). */
export const storyJsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    description: { type: "string" },
    dependsOn: { type: "array", items: { type: "string" } },
    owned: { type: "array", items: { type: "string" } },
    sharedReadOnly: { type: "array", items: { type: "string" } },
    readFirst: { type: "array", items: { type: "string" } },
    acceptance: { type: "array", items: { type: "string" } },
    provides: { type: "array", items: { type: "string" } },
    testsChange: { type: "boolean" },
    testsDeferred: { type: "string" },
    kind: { type: "string", enum: ["foundation"] }
  },
  required: [
    "id",
    "title",
    "description",
    "dependsOn",
    "owned",
    "sharedReadOnly",
    "readFirst",
    "acceptance",
    "provides"
  ]
} as const satisfies JsonSchema

export const storyPlanJsonSchema: JsonSchema = {
  type: "object",
  properties: {
    epicId: { type: "string" },
    epic: { type: "string" },
    stories: { type: "array", items: storyJsonSchema }
  },
  required: ["epicId", "epic", "stories"]
}

/** The generator's hard constraints — the perimeter rules the executor will enforce. */
/** How big the planner makes a story (ADR 0063): `small` for a coder that struggles with more. */
export type StorySize = "small" | "normal"

/** The most acceptance criteria a story of each size carries. */
export const maxAcceptance: Readonly<Record<StorySize, number>> = { small: 2, normal: 6 }

/** What the planner is told about size beyond the standing rules; nothing for `normal`. */
export const storySizeRules = (size: StorySize): ReadonlyArray<string> =>
  size === "normal"
    ? []
    : [
        "- SMALL stories: the coder that will implement them handles one small change well and a",
        "  large one badly. Every story has ONE or TWO acceptance criteria and changes one file",
        "  and its test, or one behaviour. Split anything larger into stories that depend on each",
        "  other, even when that makes many stories: ten small stories that each pass are worth",
        "  more than three that do not. Keep every other rule; a small story still stands alone."
      ]

/** Stories with more acceptance criteria than their size allows. */
export const oversizedStories = (plan: StoryPlan, size: StorySize): ReadonlyArray<string> =>
  plan.stories
    .filter((story) => story.acceptance.length > maxAcceptance[size])
    .map((story) => story.id)

export const storyPlanInstructions = (
  epicId: string,
  guidance: string,
  /** The repository digest (`orientationOf`): the paths the planner may name. */
  orientation?: string,
  size: StorySize = "normal"
): string =>
  [
    "You are the orchestrator of a parallel implementation. Split the epic below into stories",
    "that independent coding agents will implement AT THE SAME TIME, each in its own git worktree,",
    "each confined to the paths it owns. Dependencies are declared here and never discovered later.",
    "",
    "Rules (violations are rejected mechanically):",
    "- Every story has a kebab-case id, a title, a description precise enough to implement alone,",
    "  `dependsOn` (ids it must wait for), `owned` (repo-relative path prefixes it may create or",
    "  change), `sharedReadOnly` (prefixes it may read but never change), `readFirst`, `acceptance`,",
    "  and `provides` (routes, exports, contracts other stories may rely on).",
    "- `readFirst`: one to four EXISTING repo-relative paths (files or folders) the coder must read",
    "  before touching anything — the exemplar feature to imitate, the contract the story extends,",
    "  the kit component to reuse. Name them from the repository layout below; a path that does",
    "  not exist there is dropped.",
    `- \`acceptance\`: ${size === "small" ? "one or two" : "two to six"} observable outcomes that make the story done, each checkable from`,
    "  the diff by a reviewer who will not run the app (a route that answers, a screen that shows",
    "  X, a test file beside the feature that covers Y). The coder plans its tasks against them",
    "  and the judge scores against them.",
    "- `testsChange`: true only for a story whose job includes deleting, skipping or rewriting",
    "  existing tests (a migration of a test suite, a removed feature). Every other story leaves",
    "  it out: the gates fail a story that deletes a test file or adds a skip marker.",
    "- `testsDeferred`: only for a story whose code runs nowhere but a live runtime the repository",
    "  cannot host in a test (IBM ACE message flows and ESQL, a mainframe transaction): one",
    "  sentence naming that runtime. The judge then does not ask it for tests. Never set it because",
    "  tests are hard to write; every other story leaves it out and owns its test files.",
    '- `kind`: "foundation" only for a story that scaffolds the project and holds NO business',
    "  logic: build and package files, configuration (YAML, JSON, XML, properties), CI, folder",
    "  layout, empty wiring. Its acceptance criteria are what a build shows (the project installs,",
    "  compiles, starts; a file exists with a setting). It is not written test-first and is",
    "  reviewed lightly, so never set it on a story with behaviour of its own; every other story",
    "  leaves it out.",
    "- `owned` sets are pairwise DISJOINT: no path prefix appears under two stories.",
    "- Shared surfaces (the kit, the theme, house rules) are never edited by a feature story. A new",
    "  shared component is its own story, and every story using it depends on it.",
    "- Every new service domain is its own contract story (contract + fake routes) that the pages",
    "  depend on.",
    "- Exactly ONE story owns the composition point (`src/App.tsx`): the fan-in that depends on",
    "  every screen story and wires them in.",
    "- A story fits one agent session: one screen, one contract, or one component.",
    ...storySizeRules(size),
    "- Every story OWNS the test files it must write (the judge asks for tests): list them",
    "  in `owned` explicitly — a story cannot add a test outside its owned paths.",
    "- No story only writes tests: each story writes the tests of its own behaviour, and the",
    '  composition story tests only its wiring. Never plan a last story that "writes the tests"',
    '  or "tests and integrates" what other stories built.',
    `- Use exactly this epicId: "${epicId}". Copy the epic text into "epic".`,
    "",
    "Respond only with JSON:",
    '{"epicId":"...","epic":"...","stories":[{"id":"...","title":"...","description":"...",',
    '"dependsOn":[],"owned":[],"sharedReadOnly":[],"readFirst":[],"acceptance":[],"provides":[]}]}',
    "",
    "Target repository guidance (house rules and layout — the vocabulary to use):",
    guidance,
    ...orientationBlock(orientation)
  ].join("\n")

/** The repository digest as every planner prompt ends: nothing when there is none. */
export const orientationBlock = (orientation: string | undefined): ReadonlyArray<string> =>
  orientation === undefined
    ? []
    : ["", "Repository layout (tracked files per folder, scripts, where tests live):", orientation]

export const generateStoryPlan = (
  reasoning: LlmServiceShape,
  events: FlowEventsShape,
  epic: string,
  epicId: string,
  guidance: string,
  /** An approved epic brief (`epic-design`): what the planner reads in place of the sentence. */
  brief?: string,
  /** The repository digest (`orientationFor`), so stories can name real paths. */
  orientation?: string,
  size: StorySize = "normal"
): Effect.Effect<StoryPlan, FlowLlmError> =>
  Effect.gen(function* () {
    const prompt = `${storyPlanInstructions(epicId, guidance, orientation, size)}\n\nEpic:\n${brief ?? epic}`
    const ask = (text: string) =>
      structuredAndPublish(reasoning, events, text, StoryPlan, storyPlanJsonSchema).pipe(
        // The id and the epic text are ours, whatever the model echoed back.
        Effect.map((plan) => StoryPlan.make({ ...plan, epicId, epic }))
      )
    /** What a plan has to change, as the planner is told it; empty when nothing. */
    const objections = (plan: StoryPlan): ReadonlyArray<string> => {
      const testOnly = testOnlyStories(plan)
      const oversized = oversizedStories(plan, size)
      return [
        ...(testOnly.length === 0
          ? []
          : [
              `Your previous plan had stories that only write tests: ${testOnly.join(", ")}.`,
              "Plan again: move each test into the story whose behaviour it covers."
            ]),
        ...(oversized.length === 0
          ? []
          : [
              `Your previous plan had stories with more than ${maxAcceptance[size]} acceptance criteria: ${oversized.join(", ")}.`,
              "Plan again: split each into smaller stories that depend on each other."
            ])
      ]
    }
    const first = yield* ask(prompt)
    const asked = objections(first)
    if (asked.length === 0) {
      return first
    }
    // Asked once more; a plan that keeps a problem is the operator's to edit (ADR 0053).
    const second = yield* ask([prompt, "", ...asked].join("\n"))
    const still = testOnlyStories(second)
    if (still.length > 0) {
      yield* events.publish(
        Info.make({
          message: `story plan: ${still.join(", ")} only write tests; move them into the stories they cover before running (edit plan.md)`
        })
      )
    }
    const large = oversizedStories(second, size)
    if (large.length > 0) {
      yield* events.publish(
        Info.make({
          message: `story plan: ${large.join(", ")} carry more than ${maxAcceptance[size]} acceptance criteria; split them before running (edit plan.md)`
        })
      )
    }
    return second
  })

/**
 * Stories that own nothing but test files and are not test migrations: the
 * catch-all "write the tests" story that test-first rules out (ADR 0053).
 */
export const testOnlyStories = (plan: StoryPlan): ReadonlyArray<string> =>
  plan.stories
    .filter(
      (story) =>
        !story.testsChange &&
        story.owned.length > 0 &&
        testPaths(story.owned).length === story.owned.length
    )
    .map((story) => story.id)

/**
 * The plan with every `readFirst` anchor that is not in the checkout removed
 * (`pruneReadFirst` over `git ls-files`), the drops named in an Info note.
 */
export const pruneUnknownAnchors = (
  plan: StoryPlan,
  git: Pick<GitToolShape, "listFiles">,
  events: FlowEventsShape
): Effect.Effect<StoryPlan, FlowError> =>
  Effect.gen(function* () {
    // Only anchors git can answer are looked up; `git ls-files -- ../x` is fatal.
    const wanted = [
      ...new Set(plan.stories.flatMap((story) => story.readFirst.filter(isSafeAnchor)))
    ]
    const known = new Set(wanted.length === 0 ? [] : yield* git.listFiles(wanted))
    const { plan: pruned, dropped } = pruneReadFirst(plan, known)
    if (dropped.length > 0) {
      yield* events.publish(
        Info.make({
          message: `story plan: dropped ${dropped.length} readFirst path(s) that are not in the repository: ${dropped
            .map((drop) => `${drop.story}: ${drop.path}`)
            .join(", ")}`
        })
      )
    }
    return pruned
  })
