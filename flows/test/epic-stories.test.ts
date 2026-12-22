import { scripted } from "./support.ts"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "@effect/vitest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { InvalidRequestError } from "@llm4ts/core/Errors"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { ConnectorCapabilities, LlmChunk } from "@llm4ts/core/Models"
import {
  makeFakeProcessExecutor,
  processCommandKey,
  ProcessResult
} from "@llm4ts/core/ProcessExecutor"
import { makeLocalBoardSync } from "@llm4ts/flow/BoardSync"
import { makeRoster } from "@llm4ts/flow/Roster"
import { loadRosterDocument } from "@llm4ts/runner/ExecutorRoster"
import type { FlowContextShape } from "@llm4ts/flow/FlowContext"
import { FlowAborted, type FlowError } from "@llm4ts/flow/FlowError"
import { makeCollectingFlowEvents, makeFlowEventHub } from "@llm4ts/flow/FlowEvents"
import { Committed, type GitToolShape } from "@llm4ts/flow/GitTool"
import type { GitHubToolShape } from "@llm4ts/flow/GitHubTool"
import { makeMemoryPlainFileStore, saveVersioned } from "@llm4ts/flow/Persistence"
import { TranscriptEntry } from "@llm4ts/flow/Transcript"
import { Plan, Task } from "@llm4ts/flow/Plan"
import { ReviewResult } from "@llm4ts/flow/Review"
import {
  StoryState,
  StoryStateVersion,
  deferredPath,
  implementStoriesFlow,
  type StorySeats
} from "@llm4ts/flow/Stories"
import { nodePlainFileStore } from "@llm4ts/runner"
import {
  Story,
  StoryPlan,
  parseStoryPlan,
  storyPlanViolations,
  topologicalWaves
} from "@llm4ts/flow/StoryPlan"
import {
  appDirFor,
  appScripts,
  inAppDir,
  awaitServer,
  chooseEpic,
  epicsDir,
  listEpics,
  renderEpicList,
  type EpicSummary,
  defaultGateCommands,
  epicGateCommands,
  epicIdFor,
  selectedPack,
  gateListMessage,
  fixPromptOptions,
  gateCommands,
  gateTailChars,
  gateTimeoutSeconds,
  reviewFixer,
  reviewVotes,
  stallOptions,
  gatesIn,
  testGateCommand,
  unitStateDirs,
  withoutTestGate,
  judgeStory,
  localCoderServer,
  orientationFor,
  pruneUnknownAnchors,
  compactTranscripts,
  rubricStoryJudge,
  storiesEnvironment,
  storyContextChars,
  deferFindingsEnabled,
  deferredFeedback,
  epicUsage,
  judgeRoundsOption,
  reviewOptions,
  judgeSeverity,
  mergeRevisionsOption,
  taskConcurrencyOption,
  parseEpicArgs,
  serverHealthUrl,
  setupAgentEnabled,
  setupIn,
  epicSettingsOf,
  judgedDimensionsOf,
  storyJudgeQuery,
  generateStoryPlan,
  oversizedStories,
  storyPlanInstructions,
  storySizeOf,
  supervisorFailurePrompt,
  supervisorSlowTurnPrompt,
  supervisorStallPrompt,
  verifyBlockedOn,
  worktreeRootFor,
  worktreeSetupCommand
} from "../lib/epic-stories.ts"
import { unsupportedScoreLabels } from "@llm4ts/core/LabelScoring"

const fixture = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "fixtures",
    "epic-stories",
    "conto-bonifico.md"
  ),
  "utf8"
)

const epicFlowDir = join(dirname(fileURLToPath(import.meta.url)), "..", "lib")
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

// Scoped, and doubling as XDG_CONFIG_HOME so the developer's global kits stay out of the lookup.
const tempRoot = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "llm4ts-epic-gates-"))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }))
)

const writePack = (root: string, name: string, sections: string): void => {
  const directory = join(root, "packs", name)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, "pack.md"),
    [`# Pack: ${name}`, "", "source: soap", "", sections, ""].join("\n")
  )
}

const unused = InvalidRequestError.make({ message: "unused in test" })
const unusedFlow: Effect.Effect<never, FlowError> = Effect.fail(
  FlowAborted.make({ message: "unused in test" })
)

const replying = (reply: string): LlmServiceShape => ({
  executeStream: () => Stream.make(LlmChunk.make({ delta: reply, finishReason: "stop" })),
  executeStreamWithHistory: () =>
    Stream.make(LlmChunk.make({ delta: reply, finishReason: "stop" })),
  executeStructured: () => Effect.fail(unused),
  executeStructuredWithUsage: () => Effect.fail(unused),
  scoreLabels: unsupportedScoreLabels,
  isAvailable: Effect.succeed(true)
})

/** Structured answers decode `value`; used for the review verdicts and the judge scores. */
const structured = (value: unknown): LlmServiceShape => ({
  executeStream: () => Stream.empty,
  executeStreamWithHistory: () => Stream.empty,
  executeStructured: (_prompt, schema) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(Effect.orDie),
  executeStructuredWithUsage: (_prompt, schema) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.orDie,
      Effect.map((decoded) => [decoded, undefined, undefined] as const)
    ),
  scoreLabels: unsupportedScoreLabels,
  isAvailable: Effect.succeed(true)
})

const cleanReview = structured({ issues: [], summary: "clean" })

const hosting: GitHubToolShape = {
  createPr: () => unusedFlow,
  readIssue: () => unusedFlow,
  readIssueComments: () => unusedFlow,
  writeIssueComment: () => unusedFlow,
  editIssueComment: () => unusedFlow,
  writePrComment: () => unusedFlow,
  updatePr: () => unusedFlow,
  prChecks: () => unusedFlow,
  viewOpenPr: unusedFlow,
  mergePr: () => unusedFlow,
  listIssues: () => unusedFlow,
  createIssue: () => unusedFlow,
  editIssueLabels: () => unusedFlow,
  assignIssue: () => unusedFlow,
  closeIssue: () => unusedFlow
}

const gitOver = (log: Ref.Ref<ReadonlyArray<string>>, prefix: string): GitToolShape => {
  const note = (entry: string): Effect.Effect<void> =>
    Ref.update(log, (current) => [...current, `${prefix}${entry}`])
  return {
    init: Effect.void,
    initBare: Effect.void,
    config: () => Effect.void,
    status: Effect.succeed(""),
    uncommittedFiles: Effect.succeed([]),
    currentBranch: Effect.succeed("main"),
    diff: Effect.succeed(""),
    diffAll: Effect.succeed("diff --git a/file b/file\n+work"),
    defaultBase: Effect.succeed("main"),
    diffVsBase: () => Effect.succeed("diff --git a/file b/file\n+story"),
    diffVsBaseScoped: () => Effect.succeed(""),
    listFiles: () => Effect.succeed([]),
    changedFilesVsBase: () => Effect.succeed([]),
    addRemote: () => Effect.void,
    checkout: () => Effect.void,
    checkoutOrCreate: (name) => note(`checkout:${name}`),
    createBranch: () => unusedFlow,
    commitAll: (message) => note(`commit:${message}`).pipe(Effect.as(Committed.make({}))),
    commitPaths: (message) => note(`commit:${message}`).pipe(Effect.as(Committed.make({}))),
    push: () => Effect.void,
    checkpoint: Effect.succeed("head"),
    rollback: () => Effect.void,
    addWorktree: () => Effect.void,
    addWorktreeNewBranch: (_path, branch) => note(`worktree:${branch}`),
    removeWorktree: () => Effect.void,
    moveWorktree: () => Effect.void,
    restorePaths: () => Effect.void,
    mergeNoCommit: () => Effect.succeed([]),
    branchExists: () => Effect.succeed(false),
    deleteBranch: () => Effect.void,
    isAncestor: () => Effect.succeed(false),
    headBlobs: Effect.succeed({}),
    resolveCommit: (revision) => Effect.succeed(revision),
    commitsAhead: () => Effect.succeed(0),
    merge: (branch) => note(`merge:${branch}`)
  }
}

const parsedFixture = Effect.runSync(parseStoryPlan(fixture))

describe("epic-stories deferred findings (ADR 0031)", () => {
  it("grades a judge dimension below the bar: provides and zeros block, partials wait", () => {
    assert.strictEqual(judgeSeverity("provides", 1), "Critical")
    assert.strictEqual(judgeSeverity("tests", 0), "Critical")
    assert.strictEqual(judgeSeverity("tests", 1), "Warning")
    assert.strictEqual(judgeSeverity("house-style", 1), "Warning")
  })

  it.effect("collects every story's deferred findings, in plan order, as round feedback", () =>
    Effect.gen(function* () {
      const memory = yield* makeMemoryPlainFileStore()
      assert.isUndefined(yield* deferredFeedback(memory.store, "/s", parsedFixture))
      const [first, second] = parsedFixture.stories
      if (first === undefined || second === undefined) {
        return assert.fail("the fixture has two stories")
      }
      yield* memory.store.writeAtomic(
        deferredPath("/s", second.id),
        "# Deferred from two\n\n- [Warning] judge round 1 — later\n"
      )
      yield* memory.store.writeAtomic(
        deferredPath("/s", first.id),
        "# Deferred from one\n\n- [Info] review — sooner\n"
      )
      const feedback = (yield* deferredFeedback(memory.store, "/s", parsedFixture)) ?? ""
      assert.include(feedback, "non-blocking")
      assert.isBelow(feedback.indexOf("sooner"), feedback.indexOf("later"))
    })
  )
})

describe("epic-stories flags and seats", () => {
  it.effect("parses its own flags and leaves the rest for the shared parser", () =>
    Effect.gen(function* () {
      const flags = yield* parseEpicArgs([
        "--plan-only",
        "--concurrency",
        "2",
        "--repo",
        "/repo",
        "--fail-fast",
        "Add Conto"
      ])
      assert.isTrue(flags.planOnly)
      assert.isTrue(flags.failFast)
      assert.strictEqual(flags.concurrency, 2)
      assert.deepStrictEqual(flags.rest, ["--repo", "/repo", "Add Conto"])
      const bad = yield* Effect.flip(parseEpicArgs(["--concurrency", "zero"]))
      assert.strictEqual(bad._tag, "ScriptUsage")
      assert.isUndefined(flags.judgeRounds)
      assert.strictEqual((yield* parseEpicArgs(["--judge-rounds", "4"])).judgeRounds, 4)
      assert.strictEqual((yield* parseEpicArgs(["--judge-rounds=3"])).judgeRounds, 3)
      assert.strictEqual(
        (yield* Effect.flip(parseEpicArgs(["--judge-rounds", "0"])))._tag,
        "ScriptUsage"
      )
      // The flag wins over the environment; a bad environment value is ignored.
      assert.deepStrictEqual(judgeRoundsOption(5, { LLM4TS_JUDGE_ROUNDS: "3" }), {
        judgeRounds: 5
      })
      assert.deepStrictEqual(judgeRoundsOption(undefined, { LLM4TS_JUDGE_ROUNDS: "3" }), {
        judgeRounds: 3
      })
      assert.deepStrictEqual(judgeRoundsOption(undefined, { LLM4TS_JUDGE_ROUNDS: "x" }), {})
      assert.deepStrictEqual(judgeRoundsOption(undefined, {}), {})
      // Story-level review (ADR 0044): the default, --review-at task goes back.
      assert.isUndefined(flags.reviewAt)
      assert.strictEqual((yield* parseEpicArgs(["--review-at", "task"])).reviewAt, "task")
      assert.strictEqual((yield* parseEpicArgs(["--review-at=story"])).reviewAt, "story")
      assert.strictEqual(
        (yield* Effect.flip(parseEpicArgs(["--review-at", "nope"])))._tag,
        "ScriptUsage"
      )
      assert.strictEqual((yield* parseEpicArgs(["--review-rounds", "4"])).reviewRounds, 4)
      assert.strictEqual((yield* parseEpicArgs(["--judge-rounds", "4"])).reviewRounds, 4)
      assert.strictEqual(
        (yield* Effect.flip(parseEpicArgs(["--review-rounds", "0"])))._tag,
        "ScriptUsage"
      )
      assert.deepStrictEqual(reviewOptions(undefined, undefined, {}), { reviewAt: "story" })
      assert.deepStrictEqual(reviewOptions(undefined, 4, {}), {
        reviewAt: "story",
        reviewRounds: 4
      })
      assert.deepStrictEqual(reviewOptions("task", 4, {}), { reviewAt: "task", judgeRounds: 4 })
      assert.deepStrictEqual(reviewOptions(undefined, undefined, { LLM4TS_JUDGE_ROUNDS: "2" }), {
        reviewAt: "story",
        reviewRounds: 2
      })
      assert.include(epicUsage, "--review-at <task|story>")
      assert.include(epicUsage, "--review-rounds <n>")
      assert.isFalse(flags.deferFindings)
      assert.isUndefined(flags.mergeRevisions)
      assert.strictEqual((yield* parseEpicArgs(["--merge-revisions", "0"])).mergeRevisions, 0)
      assert.strictEqual((yield* parseEpicArgs(["--merge-revisions=2"])).mergeRevisions, 2)
      assert.strictEqual(
        (yield* Effect.flip(parseEpicArgs(["--merge-revisions", "-1"])))._tag,
        "ScriptUsage"
      )
      assert.deepStrictEqual(mergeRevisionsOption(0, { LLM4TS_MERGE_REVISIONS: "3" }), {
        mergeRevisions: 0
      })
      assert.deepStrictEqual(mergeRevisionsOption(undefined, { LLM4TS_MERGE_REVISIONS: "3" }), {
        mergeRevisions: 3
      })
      assert.deepStrictEqual(mergeRevisionsOption(undefined, { LLM4TS_MERGE_REVISIONS: "x" }), {})
      // ADR 0034: coders per story.
      assert.isUndefined(flags.taskConcurrency)
      assert.strictEqual((yield* parseEpicArgs(["--task-concurrency", "3"])).taskConcurrency, 3)
      assert.strictEqual((yield* parseEpicArgs(["--task-concurrency=1"])).taskConcurrency, 1)
      assert.strictEqual(
        (yield* Effect.flip(parseEpicArgs(["--task-concurrency", "0"])))._tag,
        "ScriptUsage"
      )
      assert.deepStrictEqual(taskConcurrencyOption(1, { LLM4TS_TASK_CONCURRENCY: "3" }), {
        taskConcurrency: 1
      })
      assert.deepStrictEqual(taskConcurrencyOption(undefined, { LLM4TS_TASK_CONCURRENCY: "3" }), {
        taskConcurrency: 3
      })
      assert.deepStrictEqual(taskConcurrencyOption(undefined, { LLM4TS_TASK_CONCURRENCY: "0" }), {})
      assert.deepStrictEqual(taskConcurrencyOption(undefined, {}), {})
      assert.isTrue((yield* parseEpicArgs(["--defer-findings"])).deferFindings)
      assert.isTrue(deferFindingsEnabled(true, {}))
      assert.isTrue(deferFindingsEnabled(false, { LLM4TS_DEFER_FINDINGS: "on" }))
      assert.isFalse(deferFindingsEnabled(false, { LLM4TS_DEFER_FINDINGS: "0" }))
      assert.isUndefined(flags.land)
      // `--land` lands on main; the epic text after it is not a branch name.
      const land = yield* parseEpicArgs(["--land", "Add Conto"])
      assert.strictEqual(land.land, "main")
      assert.deepStrictEqual(land.rest, ["Add Conto"])
      assert.strictEqual((yield* parseEpicArgs(["--land=develop"])).land, "develop")
      assert.strictEqual((yield* Effect.flip(parseEpicArgs(["--land="])))._tag, "ScriptUsage")
      const picked = yield* parseEpicArgs([
        "--epic",
        "conto-bonifico",
        "--keep-worktrees",
        "--list"
      ])
      assert.strictEqual(picked.epic, "conto-bonifico")
      assert.isTrue(picked.keepWorktrees)
      assert.isTrue(picked.list)
      assert.strictEqual((yield* parseEpicArgs(["--epic=carte"])).epic, "carte")
      assert.strictEqual((yield* Effect.flip(parseEpicArgs(["--epic"])))._tag, "ScriptUsage")
    })
  )

  it("recognises a local single-model server", () => {
    assert.strictEqual(localCoderServer("lmstudio/qwen/qwen3.6-35b-a3b:medium", {}, {}), "lmstudio")
    assert.strictEqual(localCoderServer("ollama/qwen3", {}, {}), "ollama")
    assert.strictEqual(
      localCoderServer(undefined, { config: "model_provider=lmstudio" }, {}),
      "lmstudio"
    )
    assert.strictEqual(
      localCoderServer("qwen/qwen3.6-35b-a3b", {}, { ANTHROPIC_BASE_URL: "http://127.0.0.1:1234" }),
      "local"
    )
    assert.isUndefined(localCoderServer("openai-codex/gpt-6-astra:low", {}, {}))
    assert.isUndefined(
      localCoderServer(undefined, {}, { ANTHROPIC_BASE_URL: "https://api.anthropic.com" })
    )
  })

  // The one way to say "run no gates": an empty value means "not set", and
  // the pack's or the default gates would then run.
  it("a lone ; in LLM4TS_GATES runs no gates, and an empty value is unset", () => {
    const scripts = new Set(["typecheck"])
    assert.deepStrictEqual(gateCommands({ LLM4TS_GATES: ";" }, scripts), [])
    assert.deepStrictEqual(gateCommands({ LLM4TS_GATES: " ; ; " }, scripts), [])
    assert.deepStrictEqual(gateCommands({ LLM4TS_GATES: "" }, scripts), gateCommands({}, scripts))
    assert.isAbove(gateCommands({}, scripts).length, 0)
  })

  it("derives a readable, stable epic id and lists the gates", () => {
    const id = epicIdFor("Add the retail customer's current account (Conto)")
    assert.match(id, /^add-the-retail-customer-[0-9a-f]{6}$/)
    assert.strictEqual(id, epicIdFor("Add the retail customer's current account (Conto)"))
    assert.deepStrictEqual(gateCommands({}), defaultGateCommands)
    assert.deepStrictEqual(gateCommands({ LLM4TS_GATES: "pnpm typecheck; pnpm test" }), [
      ["pnpm", "typecheck"],
      ["pnpm", "test"]
    ])
    assert.include(storyPlanInstructions("conto-bonifico", "rules"), 'epicId: "conto-bonifico"')
    assert.include(storyPlanInstructions("conto-bonifico", "rules"), "pairwise DISJOINT")
    const instructions = storyPlanInstructions(
      "conto-bonifico",
      "rules",
      "## Repository orientation\nsrc/ (3 files)"
    )
    assert.include(instructions, "`readFirst`")
    assert.include(instructions, "`acceptance`")
    assert.include(instructions, '"readFirst":[],"acceptance":[]')
    assert.include(instructions, "## Repository orientation\nsrc/ (3 files)")
    assert.notInclude(storyPlanInstructions("conto-bonifico", "rules"), "Repository layout")
  })

  it.effect("default gates are the ones the app's package.json defines", () =>
    Effect.gen(function* () {
      const memory = yield* makeMemoryPlainFileStore()
      yield* memory.store.writeAtomic(
        "/repo/frontend/package.json",
        JSON.stringify({
          name: "web",
          scripts: { dev: "next dev", build: "next build", lint: "next lint" }
        })
      )
      yield* memory.store.writeAtomic("/repo/broken/package.json", "{ not json")
      const next = yield* appScripts(memory.store, "/repo/frontend")
      assert.deepStrictEqual(gateCommands({}, next), [
        ["pnpm", "lint"],
        ["pnpm", "build"]
      ])
      // The override still wins; a missing or unreadable manifest keeps every default.
      assert.deepStrictEqual(gateCommands({ LLM4TS_GATES: "pnpm vitest run" }, next), [
        ["pnpm", "vitest", "run"]
      ])
      assert.isUndefined(yield* appScripts(memory.store, "/repo/missing"))
      assert.isUndefined(yield* appScripts(memory.store, "/repo/broken"))
      assert.deepStrictEqual(gateCommands({}, undefined), defaultGateCommands)
      assert.deepStrictEqual(gateCommands({}, new Set(["dev"])), [])
    })
  )

  it("keeps an explicit pack gate list, including an empty one, ahead of the defaults", () => {
    const pack = [
      ["bash", "scripts/ace-gates.sh", "build"],
      ["bash", "scripts/ace-gates.sh", "test"]
    ]
    const scripts = new Set(["typecheck", "lint", "test", "build"])
    assert.deepStrictEqual(gateCommands({}, scripts, pack), pack)
    assert.deepStrictEqual(gateCommands({}, new Set(["lint"]), []), [])
    assert.deepStrictEqual(
      gateCommands({ LLM4TS_GATES: "cargo check --workspace" }, scripts, pack),
      [["cargo", "check", "--workspace"]]
    )
    assert.strictEqual(
      gateListMessage({ commands: pack, source: "pack", packName: "ace12-rest" }),
      "gates: bash scripts/ace-gates.sh build · bash scripts/ace-gates.sh test (pack ace12-rest)"
    )
    assert.strictEqual(
      gateListMessage({ commands: [], source: "pack", packName: "ace12-rest" }),
      "gates: none (pack 'ace12-rest' defines none; set LLM4TS_GATES)"
    )
  })

  it.effect("uses the selected pack's gates, not the pnpm defaults", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* tempRoot
        const scripts = new Set(["typecheck", "lint", "test", "build"])
        const environment = { XDG_CONFIG_HOME: root }
        const ace = { ...environment, LLM4TS_PACK: "ace12-rest" }
        const selected = epicGateCommands({
          environment: ace,
          scripts,
          pack: yield* selectedPack({ environment: ace, launchDir: repoRoot, flowDir: epicFlowDir })
        })
        assert.strictEqual(selected.source, "pack")
        assert.strictEqual(selected.packName, "ace12-rest")
        assert.deepStrictEqual(selected.commands, [
          ["bash", "scripts/ace-gates.sh", "build"],
          ["bash", "scripts/ace-gates.sh", "test"]
        ])
        assert.strictEqual(
          gateListMessage(selected),
          "gates: bash scripts/ace-gates.sh build · bash scripts/ace-gates.sh test (pack ace12-rest)"
        )

        writePack(
          root,
          "custom",
          ["## Gates", "", "- zebra: echo zebra", "- 2: echo two", "- alpha: echo alpha"].join("\n")
        )
        const custom = { ...environment, LLM4TS_PACK: "packs/custom" }
        const ordered = epicGateCommands({
          environment: custom,
          // A script filter that would keep only `pnpm lint` must not touch pack gates.
          scripts: new Set(["lint"]),
          pack: yield* selectedPack({ environment: custom, launchDir: root, flowDir: root })
        })
        // Manifest order, though a record would list the integer-like `2` first.
        assert.deepStrictEqual(ordered.commands, [
          ["echo", "zebra"],
          ["echo", "two"],
          ["echo", "alpha"]
        ])
        assert.strictEqual(ordered.source, "pack")

        writePack(root, "empty", "")
        const emptyEnvironment = { ...environment, LLM4TS_PACK: "packs/empty" }
        const empty = epicGateCommands({
          environment: emptyEnvironment,
          scripts,
          pack: yield* selectedPack({
            environment: emptyEnvironment,
            launchDir: root,
            flowDir: root
          })
        })
        assert.deepStrictEqual(empty.commands, [])
        assert.strictEqual(empty.source, "pack")
        assert.strictEqual(
          gateListMessage(empty),
          "gates: none (pack 'empty' defines none; set LLM4TS_GATES)"
        )

        const both = { ...ace, LLM4TS_GATES: "cargo check --workspace" }
        const overridden = epicGateCommands({
          environment: both,
          scripts,
          pack: yield* selectedPack({
            environment: both,
            launchDir: repoRoot,
            flowDir: epicFlowDir
          })
        })
        assert.strictEqual(overridden.source, "override")
        assert.deepStrictEqual(overridden.commands, [["cargo", "check", "--workspace"]])
      })
    )
  )

  it.effect("leaves the pnpm defaults in place when no pack was selected", () =>
    Effect.gen(function* () {
      const pack = yield* selectedPack({
        environment: {},
        launchDir: repoRoot,
        flowDir: epicFlowDir
      })
      assert.isUndefined(pack)
      const resolved = epicGateCommands({
        environment: {},
        scripts: new Set(["lint", "build"]),
        pack
      })
      assert.strictEqual(resolved.source, "defaults")
      assert.isUndefined(resolved.packName)
      assert.deepStrictEqual(resolved.commands, [
        ["pnpm", "lint"],
        ["pnpm", "build"]
      ])
    })
  )

  it.effect("fails when the selected pack cannot be opened, even if LLM4TS_GATES is set", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* tempRoot
        const error = yield* Effect.flip(
          selectedPack({
            environment: {
              XDG_CONFIG_HOME: root,
              LLM4TS_PACK: "no-such-pack",
              LLM4TS_GATES: "cargo test"
            },
            launchDir: root,
            flowDir: root
          })
        )
        assert.include(error.message, "no-such-pack")
      })
    )
  )

  it.effect("gates stop at the first red command", () =>
    Effect.gen(function* () {
      const events = yield* makeFlowEventHub()
      const fake = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["pnpm", "typecheck"]),
            ProcessResult.make({ exitCode: 0, stdout: [], stderr: [] })
          ],
          [
            processCommandKey(["pnpm", "lint"]),
            ProcessResult.make({ exitCode: 1, stdout: ["nope"], stderr: [] })
          ],
          [
            processCommandKey(["pnpm", "test"]),
            ProcessResult.make({ exitCode: 0, stdout: [], stderr: [] })
          ]
        ])
      })
      const result = yield* gatesIn(fake.executor, events, [
        ["pnpm", "typecheck"],
        ["pnpm", "lint"],
        ["pnpm", "test"]
      ])("/wt")
      assert.isFalse(result.isClean)
      const invoked = yield* fake.recorded
      assert.deepStrictEqual(
        invoked.map((call) => call.argv.join(" ")),
        ["pnpm typecheck", "pnpm lint"]
      )
      assert.isTrue(invoked.every((call) => call.cwd === "/wt"))
    })
  )

  it.effect("worktree setup defaults to an offline install and fails typed with the output", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(worktreeSetupCommand({}), ["pnpm", "install", "--offline"])
      assert.isUndefined(worktreeSetupCommand({ LLM4TS_WORKTREE_SETUP: " " }))
      assert.deepStrictEqual(worktreeSetupCommand({ LLM4TS_WORKTREE_SETUP: "npm ci" }), [
        "npm",
        "ci"
      ])
      // A selected pack names its own setup, or none; the variable still wins.
      const ace = {}
      const spa = { setup: ["pnpm", "install", "--offline"] }
      assert.isUndefined(worktreeSetupCommand({}, ace))
      assert.deepStrictEqual(worktreeSetupCommand({}, spa), ["pnpm", "install", "--offline"])
      assert.deepStrictEqual(worktreeSetupCommand({ LLM4TS_WORKTREE_SETUP: "npm ci" }, ace), [
        "npm",
        "ci"
      ])
      assert.isUndefined(worktreeSetupCommand({ LLM4TS_WORKTREE_SETUP: "" }, spa))
      const events = yield* makeFlowEventHub()
      const fake = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["pnpm", "install", "--offline"]),
            ProcessResult.make({ exitCode: 1, stdout: [], stderr: ["ERR_PNPM_NO_OFFLINE_META"] })
          ]
        ])
      })
      const error = yield* Effect.flip(
        setupIn(fake.executor, events, ["pnpm", "install", "--offline"])("/wt")
      )
      assert.include(error.message, "worktree setup failed (pnpm install --offline)")
      assert.include(error.message, "ERR_PNPM_NO_OFFLINE_META")
    })
  )

  it("the setup agent is opt-in", () => {
    assert.isFalse(setupAgentEnabled({}))
    assert.isFalse(setupAgentEnabled({ LLM4TS_SETUP_AGENT: "0" }))
    assert.isTrue(setupAgentEnabled({ LLM4TS_SETUP_AGENT: "1" }))
    assert.isTrue(setupAgentEnabled({ LLM4TS_SETUP_AGENT: " On " }))
  })

  it.effect("a missing root package.json points at LLM4TS_APP_DIR", () =>
    Effect.gen(function* () {
      const events = yield* makeFlowEventHub()
      const fake = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["pnpm", "install", "--offline"]),
            ProcessResult.make({
              exitCode: 1,
              stdout: [],
              stderr: ["[ERR_PNPM_NO_PKG_MANIFEST] No package.json found in /wt"]
            })
          ]
        ])
      })
      const error = yield* Effect.flip(
        setupIn(fake.executor, events, ["pnpm", "install", "--offline"])("/wt")
      )
      assert.include(error.message, "LLM4TS_APP_DIR")
    })
  )

  it.effect("setup and gates run in the app subfolder of each checkout", () =>
    Effect.gen(function* () {
      const events = yield* makeFlowEventHub()
      const fake = yield* makeFakeProcessExecutor({
        responses: new Map([
          [
            processCommandKey(["pnpm", "install", "--offline"]),
            ProcessResult.make({ exitCode: 0, stdout: [], stderr: [] })
          ],
          [
            processCommandKey(["pnpm", "test"]),
            ProcessResult.make({ exitCode: 0, stdout: [], stderr: [] })
          ]
        ])
      })
      yield* inAppDir(
        "frontend",
        setupIn(fake.executor, events, ["pnpm", "install", "--offline"])
      )("/wt")
      yield* inAppDir("frontend", gatesIn(fake.executor, events, [["pnpm", "test"]]))("/wt")
      yield* inAppDir(".", gatesIn(fake.executor, events, [["pnpm", "test"]]))("/epic")
      const invoked = yield* fake.recorded
      assert.deepStrictEqual(
        invoked.map((call) => call.cwd),
        ["/wt/frontend", "/wt/frontend", "/epic"]
      )
    })
  )

  it.effect(
    "the app dir is configured, else the root, else the one subfolder with a package.json",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "llm4ts-appdir-")))
        const write = (path: string) =>
          Effect.promise(async () => {
            await mkdir(dirname(join(root, path)), { recursive: true })
            await writeFile(join(root, path), "{}")
          })
        assert.strictEqual(yield* appDirFor(root, {}), ".")
        yield* write("docs/readme.md")
        yield* write("node_modules/x/package.json")
        yield* write(".llm4ts/package.json")
        yield* write("frontend/package.json")
        assert.strictEqual(yield* appDirFor(root, {}), "frontend")
        yield* write("backend/package.json")
        assert.strictEqual(yield* appDirFor(root, {}), ".")
        assert.strictEqual(yield* appDirFor(root, { LLM4TS_APP_DIR: "apps/web/" }), "apps/web")
        assert.strictEqual(yield* appDirFor(root, { LLM4TS_APP_DIR: "./" }), ".")
        yield* write("package.json")
        assert.strictEqual(yield* appDirFor(root, {}), ".")
        const escaped = yield* Effect.flip(appDirFor(root, { LLM4TS_APP_DIR: "../other" }))
        assert.include(escaped.message, "inside the repository")
        const absolute = yield* Effect.flip(appDirFor(root, { LLM4TS_APP_DIR: "/opt/app" }))
        assert.include(absolute.message, "inside the repository")
        yield* Effect.promise(() => rm(root, { recursive: true, force: true }))
      })
  )

  it.effect(
    "the story judge turns sub-bar dimensions into critical issues and keeps the scores",
    () =>
      Effect.gen(function* () {
        const story = parsedFixture.stories[0]
        if (story === undefined) {
          return yield* FlowAborted.make({ message: "fixture has no stories" })
        }
        const strict = structured({
          scores: [
            { name: "provides", score: 2, reasoning: "" },
            { name: "scope", score: 1, reasoning: "touched the kit" },
            { name: "house-style", score: 2, reasoning: "" },
            { name: "tests", score: 2, reasoning: "" }
          ]
        })
        const verdict = yield* judgeStory(strict, story, "diff", 1000)
        assert.strictEqual(verdict.issues.length, 1)
        assert.include(verdict.issues[0]?.title ?? "", "scope scored 1")
        assert.deepStrictEqual(
          verdict.dimensions.map((dimension) => [dimension.id, dimension.score, dimension.max]),
          [
            ["provides", 2, 2],
            ["scope", 1, 2],
            ["house-style", 2, 2],
            ["tests", 2, 2]
          ]
        )
      })
  )

  it.effect("a story with deferred tests clears with no tests, the score still kept", () =>
    Effect.gen(function* () {
      const story = Story.make({
        id: "esb-flow",
        title: "ESB flow",
        description: "An ACE subflow and its ESQL.",
        owned: ["esb/flows"],
        testsDeferred: "the subflow runs only on an ACE integration server"
      })
      const untested = structured({
        scores: [
          { name: "provides", score: 2, reasoning: "" },
          { name: "scope", score: 2, reasoning: "" },
          { name: "house-style", score: 2, reasoning: "" },
          { name: "tests", score: 0, reasoning: "no tests" }
        ]
      })
      const deferred = yield* judgeStory(untested, story, "diff", 1000)
      assert.isTrue(deferred.isClean)
      assert.deepStrictEqual(
        deferred.dimensions.find((dimension) => dimension.id === "tests")?.score,
        0
      )
      const { testsDeferred: _, ...rest } = story
      const held = yield* judgeStory(untested, Story.make(rest), "diff", 1000)
      assert.deepStrictEqual(
        held.issues.map((issue) => [issue.severity, issue.title]),
        [["Critical", "judge[esb-flow]: tests scored 0"]]
      )
    })
  )

  it.effect("a foundation story is not held to tests, and the judge is told what it is", () =>
    Effect.gen(function* () {
      const story = Story.make({
        id: "scaffold",
        title: "Project scaffold",
        description: "The build, the configuration and the folder layout.",
        owned: ["pom.xml", "src/main/resources"],
        kind: "foundation"
      })
      assert.notInclude(judgedDimensionsOf(story), "tests")
      const query = storyJudgeQuery(story)
      assert.include(query, "This is a foundation story")
      assert.include(query, "No test file is expected")
      const { kind: _, ...rest } = story
      assert.notInclude(storyJudgeQuery(Story.make(rest)), "foundation")
      const untested = structured({
        scores: [
          { name: "provides", score: 2, reasoning: "" },
          { name: "scope", score: 2, reasoning: "" },
          { name: "house-style", score: 1, reasoning: "yaml not in house style" },
          { name: "tests", score: 0, reasoning: "no tests" }
        ]
      })
      const verdict = yield* judgeStory(untested, story, "diff", 1000)
      assert.deepStrictEqual(
        verdict.issues.map((issue) => [issue.severity, issue.title]),
        [["Warning", "judge[scaffold]: house-style scored 1"]]
      )
    })
  )

  it("an argument that is not a flag of ours is passed on, never refused", () => {
    const parsed = Effect.runSync(
      parseEpicArgs(["--repo", "/r", "--unknown", "toString", "--list", "--concurrency=3x", "text"])
    )
    assert.deepStrictEqual(parsed.rest, ["--repo", "/r", "--unknown", "toString", "text"])
    assert.isTrue(parsed.list)
    // The older integer flags read a leading number; the newer ones refuse trailing text.
    assert.strictEqual(parsed.concurrency, 3)
    const strict = Effect.runSync(Effect.flip(parseEpicArgs(["--task-concurrency", "3x"])))
    assert.include(strict.message, "--task-concurrency requires a positive integer")
    const rounds = Effect.runSync(Effect.flip(parseEpicArgs(["--review-rounds=0"])))
    assert.include(rounds.message, "--review-rounds requires a positive integer")
  })

  it("a run's settings are read once, from its flags and its environment", () => {
    const flags = Effect.runSync(
      parseEpicArgs(["--defer-findings", "--review-rounds", "5", "--fail-fast", "an epic"])
    )
    const settings = epicSettingsOf(flags, {
      LLM4TS_REVIEW_VOTES: "3",
      LLM4TS_SETUP_AGENT: "on",
      LLM4TS_GATE_TIMEOUT: "60"
    })
    assert.isTrue(settings.deferring)
    assert.isTrue(settings.setupAgent)
    assert.strictEqual(Duration.toSeconds(settings.gateRun.timeout ?? Duration.zero), 60)
    assert.strictEqual(settings.tuning.votes, 3)
    assert.strictEqual(settings.executor.reviewRounds, 5)
    assert.strictEqual(settings.executor.reviewAt, "story")
    assert.isTrue(settings.executor.deferNonBlocking)
    assert.isTrue(settings.executor.failFast)
    // Unset, nothing is invented: the executor's own defaults apply.
    const plain = epicSettingsOf(Effect.runSync(parseEpicArgs(["an epic"])), {})
    assert.isFalse(plain.deferring)
    assert.isUndefined(plain.tuning.votes)
    assert.isUndefined(plain.executor.deferNonBlocking)
    assert.isUndefined(plain.executor.reviewRounds)
  })

  it("a small story size changes what the planner is told and what it is held to", () => {
    const normal = storyPlanInstructions("e", "rules")
    const small = storyPlanInstructions("e", "rules", undefined, "small")
    assert.include(normal, "`acceptance`: two to six observable outcomes")
    assert.notInclude(normal, "SMALL stories")
    assert.include(small, "`acceptance`: one or two observable outcomes")
    assert.include(small, "SMALL stories")
    const plan = StoryPlan.make({
      epicId: "e",
      epic: "E.",
      stories: [
        Story.make({ id: "a", title: "A", description: "a", owned: ["a"], acceptance: ["1", "2"] }),
        Story.make({
          id: "b",
          title: "B",
          description: "b",
          owned: ["b"],
          acceptance: ["1", "2", "3"]
        })
      ]
    })
    assert.deepStrictEqual(oversizedStories(plan, "small"), ["b"])
    assert.deepStrictEqual(oversizedStories(plan, "normal"), [])
    // The flag wins over the setting; unset, a story is small.
    assert.strictEqual(storySizeOf(undefined, {}), "small")
    assert.strictEqual(storySizeOf(undefined, { LLM4TS_STORY_SIZE: "normal" }), "normal")
    assert.strictEqual(storySizeOf("small", { LLM4TS_STORY_SIZE: "normal" }), "small")
    const flags = Effect.runSync(parseEpicArgs(["--story-size", "small", "an epic"]))
    assert.strictEqual(flags.storySize, "small")
    assert.strictEqual(
      Effect.runSync(parseEpicArgs(["--unfreeze", "conto", "an epic"])).unfreeze,
      "conto"
    )
    assert.include(
      Effect.runSync(Effect.flip(parseEpicArgs(["--unfreeze"]))).message,
      "--unfreeze needs a story id"
    )
    assert.include(
      Effect.runSync(Effect.flip(parseEpicArgs(["--story-size=tiny"]))).message,
      "--story-size takes small or normal"
    )
  })

  it.effect("the planner is asked again when a story is larger than its size allows", () =>
    Effect.gen(function* () {
      const story = (id: string, criteria: number) => ({
        id,
        title: id,
        description: id,
        dependsOn: [],
        owned: [`src/${id}`],
        sharedReadOnly: [],
        readFirst: [],
        acceptance: Array.from({ length: criteria }, (_, index) => `outcome ${index + 1}`),
        provides: []
      })
      const reasoning = yield* scripted([
        { epicId: "x", epic: "x", stories: [story("big", 4)] },
        { epicId: "x", epic: "x", stories: [story("one", 2), story("two", 2)] }
      ])
      const events = yield* makeCollectingFlowEvents
      const plan = yield* generateStoryPlan(
        reasoning.service,
        events,
        "An epic.",
        "e",
        "rules",
        undefined,
        undefined,
        "small"
      )
      assert.deepStrictEqual(
        plan.stories.map((item) => item.id),
        ["one", "two"]
      )
      const asked = yield* reasoning.prompts
      assert.strictEqual(asked.length, 2)
      assert.include(asked[1] ?? "", "more than 2 acceptance criteria: big")
    })
  )

  it("the supervisor is shown the failed story against the whole epic", () => {
    const first = Story.make({
      id: "contract",
      title: "Contract",
      description: "The accounts contract.",
      owned: ["src/contract"],
      provides: ["AccountsContract"]
    })
    const second = Story.make({
      id: "screen",
      title: "Screen",
      description: "The accounts screen.",
      owned: ["src/screen"],
      dependsOn: ["contract"],
      acceptance: ["lists the accounts"]
    })
    const plan = StoryPlan.make({ epicId: "e", epic: "E.", stories: [first, second] })
    const prompt = supervisorFailurePrompt(
      {
        story: second,
        reason: "judge not cleared after 3 story review rounds",
        kind: "judge",
        findings: "## judge round 3 — not cleared",
        frozenTests: ["src/screen/screen.test.ts"],
        epic: [
          { id: "contract", title: "Contract", status: "done" },
          { id: "screen", title: "Screen", status: "running" }
        ]
      },
      plan
    )
    assert.include(prompt, "Story screen: Screen")
    assert.include(prompt, "It failed (judge): judge not cleared after 3 story review rounds")
    assert.include(prompt, "- contract provides: AccountsContract")
    assert.include(prompt, "- screen (running) ← this story")
    assert.include(prompt, "## judge round 3 — not cleared")
    assert.include(prompt, "Frozen red tests:\n- src/screen/screen.test.ts")
    assert.include(prompt, "You may release one, by listing its path in `unfreeze`")
    assert.include(prompt, "Never\n  release a test because the implementation fails it.")
    // Without the power, a frozen test is still off limits and a person decides.
    const bound = supervisorFailurePrompt(
      {
        story: second,
        reason: "failed",
        kind: "judge",
        findings: "",
        frozenTests: ["src/screen/screen.test.ts"],
        epic: []
      },
      plan,
      false
    )
    assert.include(bound, "a test frozen by the red")
    assert.notInclude(bound, "`unfreeze`")
    const stall = supervisorStallPrompt({ story: second, round: 2, findings: "- slow" }, plan)
    assert.include(stall, "after round 2")
    assert.include(stall, "- contract: provides AccountsContract")
    const slow = supervisorSlowTurnPrompt(
      {
        story: second,
        minutes: 15,
        toolCalls: 42,
        activity: "$ bash mvn test\n  (that call failed)",
        findings: "",
        asked: 1
      },
      plan
    )
    assert.include(slow, "for 15 minute(s) and 42 tool call(s)")
    assert.include(slow, "$ bash mvn test")
    assert.include(slow, "- contract: provides AccountsContract")
    assert.include(slow, "shown this story's turns 1 time(s) before")
    assert.include(slow, "do not restart a turn that is merely slow")
  })

  it("the planner is told when a story is a foundation one", () => {
    assert.include(storyPlanInstructions("e", "rules"), '`kind`: "foundation" only for a story')
  })
})

describe("--defer-tests judge bar (ADR 0045)", () => {
  const story = Story.make({
    id: "conto",
    title: "Current account",
    description: "Balance.",
    owned: ["src/conto"],
    acceptance: ["shows the balance"]
  })
  const untested = () =>
    structured({
      scores: [
        { name: "provides", score: 2, reasoning: "" },
        { name: "scope", score: 2, reasoning: "" },
        { name: "house-style", score: 1, reasoning: "names drift" },
        { name: "tests", score: 0, reasoning: "no test covers the balance" }
      ]
    })

  it.effect("tests at 0 is excused, not a finding, its reasoning kept", () =>
    Effect.gen(function* () {
      const verdict = yield* judgeStory(untested(), story, "diff", 1000, undefined, "diff", {
        deferTests: true
      })
      assert.deepStrictEqual(
        verdict.issues.map((issue) => issue.title),
        ["judge[conto]: house-style scored 1"]
      )
      assert.deepStrictEqual(verdict.excused, [
        { id: "tests", score: 0, max: 2, reasoning: "no test covers the balance" }
      ])
      assert.strictEqual(verdict.dimensions.find((dimension) => dimension.id === "tests")?.score, 0)
    })
  )

  it.effect("without the bar, tests at 0 still fails and nothing is excused", () =>
    Effect.gen(function* () {
      const verdict = yield* judgeStory(untested(), story, "diff", 1000)
      assert.include(
        verdict.issues.map((issue) => `${issue.severity} ${issue.title}`),
        "Critical judge[conto]: tests scored 0"
      )
      assert.isUndefined(verdict.excused)
    })
  )

  it("tells the judge tests may wait, without saying none are expected", () => {
    const query = storyJudgeQuery(story, undefined, "diff", { deferTests: true })
    assert.include(query, "Tests may be deferred to a later round")
    assert.include(query, "do not mark any other dimension down")
    assert.notInclude(query, "No test file is expected")
    assert.notInclude(storyJudgeQuery(story), "Tests may be deferred")
  })
})

describe("epic-stories worktrees, outages and blocked claims", () => {
  it("puts worktrees beside the repository and finds a local engine's health URL", () => {
    assert.strictEqual(
      worktreeRootFor("/Users/me/demo/portal/", "conto-bonifico", {}),
      "/Users/me/demo/portal.worktrees/conto-bonifico"
    )
    assert.strictEqual(
      worktreeRootFor("/Users/me/demo/portal", "e", { LLM4TS_WORKTREE_ROOT: "/tmp/trees" }),
      "/tmp/trees/e"
    )
    assert.strictEqual(serverHealthUrl("lmstudio", {}), "http://127.0.0.1:1234/v1/models")
    assert.strictEqual(serverHealthUrl("ollama", {}), "http://127.0.0.1:11434/api/tags")
    assert.strictEqual(
      serverHealthUrl("local", { ANTHROPIC_BASE_URL: "http://127.0.0.1:1234/v1/" }),
      "http://127.0.0.1:1234/v1/models"
    )
    assert.strictEqual(
      serverHealthUrl(undefined, { LLM4TS_CODER_HEALTH_URL: "http://gpu:8080/health" }),
      "http://gpu:8080/health"
    )
    assert.isUndefined(serverHealthUrl(undefined, {}))
  })

  it.effect("waits until the engine answers, and gives up typed when it never does", () =>
    Effect.gen(function* () {
      const events = yield* makeFlowEventHub()
      const probes = yield* Ref.make(0)
      const timing = { interval: "0 millis", attempts: 5, grace: "0 millis" } as const
      const upOnThird = Effect.map(
        Ref.updateAndGet(probes, (n) => n + 1),
        (n) => n >= 3
      )
      yield* awaitServer(upOnThird, events, timing)("engine is recovering")
      assert.strictEqual(yield* Ref.get(probes), 3)

      const never = yield* Effect.flip(
        awaitServer(Effect.succeed(false), events, timing)("engine is recovering")
      )
      assert.include(never.message, "did not answer after 5 probes")
    })
  )

  it.effect("the verifier reads the named files from the story's worktree", () =>
    Effect.gen(function* () {
      const events = yield* makeFlowEventHub()
      const memory = yield* makeMemoryPlainFileStore()
      yield* memory.store.writeAtomic(
        "/trees/conto-movimenti/src/contracts/accounts.fake.ts",
        "export const accountsDomain = domain(routes, connect)"
      )
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const reasoning: LlmServiceShape = {
        ...structured({ real: false, reason: "accountsDomain is in accounts.fake.ts" }),
        executeStructured: (prompt, schema) =>
          Ref.update(prompts, (all) => [...all, prompt]).pipe(
            Effect.andThen(
              Schema.decodeUnknownEffect(schema)({
                real: false,
                reason: "accountsDomain is in accounts.fake.ts"
              }).pipe(Effect.orDie)
            )
          ),
        executeStructuredWithUsage: (prompt, schema) =>
          Ref.update(prompts, (all) => [...all, prompt]).pipe(
            Effect.andThen(
              Schema.decodeUnknownEffect(schema)({
                real: false,
                reason: "accountsDomain is in accounts.fake.ts"
              }).pipe(Effect.orDie)
            ),
            Effect.map((decoded) => [decoded, undefined, undefined] as const)
          )
      }
      const movimenti = parsedFixture.story("conto-movimenti")
      if (movimenti === undefined) {
        throw new Error("conto-movimenti")
      }
      const verdict = yield* verifyBlockedOn(
        reasoning,
        events,
        memory.store,
        parsedFixture
      )(
        movimenti,
        "src/contracts/accounts.fake.ts must export accountsDomain; src/features/conta/ContoScreen.tsx",
        "/trees/conto-movimenti"
      )
      assert.isFalse(verdict.real)
      const asked = (yield* Ref.get(prompts)).join("\n")
      assert.include(asked, "export const accountsDomain = domain(routes, connect)")
      assert.include(
        asked,
        "### src/features/conta/ContoScreen.tsx\n(does not exist in the working tree)"
      )
      assert.include(asked, "- home (depends on: conto-overview")
    })
  )
})

describe("choosing the epic", () => {
  const summary = (epicId: string, landed?: string, merged = 8): EpicSummary => ({
    dir: `${epicId}-abc123`,
    stateDir: `/repo/.llm4ts/epics/${epicId}-abc123`,
    epicId,
    epic: `Epic ${epicId}`,
    stories: 8,
    merged,
    landed,
    rounds: []
  })
  const choose = (text: string, epic: string | undefined, epics: ReadonlyArray<EpicSummary>) =>
    chooseEpic({ text, epic, epics, defaultEpic: "the demo epic" })

  it.effect("text wins, --epic picks by id or folder, otherwise the one open epic", () =>
    Effect.gen(function* () {
      const bank = summary("conto-bonifico", "main")
      const cards = summary("carte", undefined, 3)
      assert.deepStrictEqual(yield* choose("Add cards", undefined, [bank, cards]), {
        _tag: "Text",
        prompt: "Add cards"
      })
      const byId = yield* choose("", "conto-bonifico", [bank, cards])
      assert.strictEqual(byId._tag === "Existing" ? byId.epic.epicId : "", "conto-bonifico")
      const byDir = yield* choose("", "carte-abc123", [bank, cards])
      assert.strictEqual(byDir._tag === "Existing" ? byDir.epic.epicId : "", "carte")
      // Only one epic is not landed: no text needed.
      const open = yield* choose("", undefined, [bank, cards])
      assert.strictEqual(open._tag === "Existing" ? open.epic.epicId : "", "carte")
      // A fresh repository keeps the demo default.
      assert.deepStrictEqual(yield* choose("", undefined, []), {
        _tag: "Text",
        prompt: "the demo epic"
      })
    })
  )

  it.effect("never guesses: several open epics, none left, or an unknown id stop the run", () =>
    Effect.gen(function* () {
      const several = yield* Effect.flip(
        choose("", undefined, [summary("carte"), summary("mutui", undefined, 2)])
      )
      assert.include(several.message, "several epics are open here")
      assert.include(several.message, "--epic carte")
      const allLanded = yield* Effect.flip(choose("", undefined, [summary("carte", "main")]))
      assert.include(allLanded.message, "every epic here has landed")
      const unknown = yield* Effect.flip(choose("", "nope", [summary("carte")]))
      assert.include(unknown.message, "no epic 'nope'")
      // --land with no text picks the finished epic that has not landed yet.
      const land = yield* choose("", undefined, [
        summary("conto-bonifico"),
        summary("carte", "main")
      ])
      assert.strictEqual(land._tag === "Existing" ? land.epic.epicId : "", "conto-bonifico")
    })
  )

  it.effect("lists a repository's epics from their state folders", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "llm4ts-epics-"))),
          (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }))
        )
        const stateDir = join(epicsDir(root), "add-the-retail-customer-2e41f4")
        yield* Effect.promise(() => mkdir(join(stateDir, "stories"), { recursive: true }))
        yield* nodePlainFileStore.writeAtomic(join(stateDir, "plan.md"), fixture)
        for (const id of ["accounts-contract", "payments-contract"]) {
          yield* saveVersioned(
            nodePlainFileStore,
            join(stateDir, "stories", `${id}.json`),
            StoryStateVersion,
            StoryState,
            StoryState.make({
              id,
              hash: "h",
              branch: `story/x/${id}`,
              worktree: "/wt",
              status: "merged"
            })
          )
        }
        yield* Effect.promise(() => mkdir(join(epicsDir(root), "not-an-epic"), { recursive: true }))
        const epics = yield* listEpics(nodePlainFileStore, root)
        assert.deepStrictEqual(
          epics.map((epic) => [epic.epicId, epic.merged, epic.stories, epic.landed]),
          [["conto-bonifico", 2, 8, undefined]]
        )
        const listed = renderEpicList(epics)
        assert.include(
          listed,
          "- conto-bonifico · 2/8 stories merged · in progress  (--epic conto-bonifico)"
        )
        assert.include(renderEpicList([]), "no epics in this repository yet")
      })
    )
  )
})

describe("the story judge", () => {
  it("reads what the story's dependencies provide, and that using it is correct", () => {
    const list = parsedFixture.story("bonifici-list")
    const home = parsedFixture.story("home")
    if (list === undefined || home === undefined) {
      throw new Error("fixture")
    }
    const query = storyJudgeQuery(list, parsedFixture)
    assert.include(query, "- payments-contract: paymentsDomain from src/contracts/payments.fake.ts")
    assert.include(query, "never a house-style or scope problem")
    assert.notInclude(query, "accounts-contract")
    // Transitive: home sees the contracts behind the screens it composes.
    assert.include(storyJudgeQuery(home, parsedFixture), "- accounts-contract: accountsDomain from")
    // Without a plan, the query is the story alone.
    assert.notInclude(storyJudgeQuery(list), "Already merged")
    // A branch with no changes: the judge reads the code, asked whether it is all there.
    assert.notInclude(query, "already in place")
    assert.include(
      storyJudgeQuery(list, parsedFixture, "code"),
      "The story's branch has no changes. Below is the current code of its owned paths"
    )
  })
})

describe("compactTranscripts", () => {
  it.effect("keeps the shape of the named runs' transcripts and removes their content", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "llm4ts-transcripts-")))
      const dir = (run: string) => join(root, ".llm4ts", "transcripts", run)
      const entries = [
        {
          _tag: "Call",
          at: 1,
          call: "call-1",
          role: "coder",
          executor: "gemini",
          system: "rules",
          input: "do it"
        },
        { _tag: "Tool", at: 2, call: "call-1", tool: "grep", args: "-r secret src" },
        { _tag: "ToolResult", at: 3, call: "call-1", output: "src/a.ts: const secret = 1" },
        { _tag: "Reply", at: 4, call: "call-1", text: "I changed src/a.ts" },
        { _tag: "End", at: 5, call: "call-1", ms: 4 }
      ]
      for (const run of ["run-1", "run-2"]) {
        yield* Effect.promise(() => mkdir(dir(run), { recursive: true }))
        yield* Effect.promise(() =>
          writeFile(
            join(dir(run), "home.jsonl"),
            [...entries.map((entry) => JSON.stringify(entry)), "{not json, a torn write"].join(
              "\n"
            ) + "\n"
          )
        )
      }
      const compacted = yield* compactTranscripts(root, ["run-1", "missing"])
      assert.deepStrictEqual(compacted, { runs: 1, unreadable: 1 })
      const text = yield* Effect.promise(() => readFile(join(dir("run-1"), "home.jsonl"), "utf8"))
      const decode = Schema.decodeUnknownSync(Schema.fromJsonString(TranscriptEntry))
      const lines = text
        .trim()
        .split("\n")
        .map((line) => decode(line))
      assert.deepStrictEqual(
        lines.map((line) => line._tag),
        ["Call", "Tool", "ToolResult", "End"]
      )
      const [call, tool, result, end] = lines
      assert.isTrue(
        call?._tag === "Call" &&
          call.input === "" &&
          call.system === undefined &&
          call.role === "coder"
      )
      assert.isTrue(tool?._tag === "Tool" && tool.tool === "grep" && tool.args === "")
      assert.isTrue(result?._tag === "ToolResult" && result.output === "")
      assert.isTrue(end?._tag === "End" && end.ms === 4)
      assert.notInclude(text, "secret")
      // the other run is untouched
      const other = yield* Effect.promise(() => readFile(join(dir("run-2"), "home.jsonl"), "utf8"))
      assert.include(other, "secret")
      yield* Effect.promise(() => rm(root, { recursive: true, force: true }))
    })
  )
})

describe("storiesEnvironment", () => {
  it("turns transcripts on unless the environment says otherwise", () => {
    assert.strictEqual(storiesEnvironment({}).LLM4TS_TRANSCRIPT, "on")
    assert.strictEqual(storiesEnvironment({ LLM4TS_TRANSCRIPT: "off" }).LLM4TS_TRANSCRIPT, "off")
    assert.strictEqual(storiesEnvironment({ LLM4TS_TRANSCRIPT: "on" }).LLM4TS_TRANSCRIPT, "on")
    assert.strictEqual(storiesEnvironment({ HOME: "/x" }).HOME, "/x")
  })
})

describe("storyContextChars", () => {
  it("reads LLM4TS_STORY_CONTEXT_CHARS, and leaves the default to the executor otherwise", () => {
    assert.deepStrictEqual(storyContextChars({}), {})
    assert.deepStrictEqual(storyContextChars({ LLM4TS_STORY_CONTEXT_CHARS: "0" }), {
      contextChars: 0
    })
    assert.deepStrictEqual(storyContextChars({ LLM4TS_STORY_CONTEXT_CHARS: "80000" }), {
      contextChars: 80_000
    })
    assert.deepStrictEqual(storyContextChars({ LLM4TS_STORY_CONTEXT_CHARS: "lots" }), {})
    assert.deepStrictEqual(storyContextChars({ LLM4TS_STORY_CONTEXT_CHARS: "" }), {})
  })
})

describe("the demo roster", () => {
  it.effect("loads and validates, with the agreed coder order and reasoning order", () =>
    Effect.gen(function* () {
      const text = readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "..",
          "..",
          "examples",
          "internet-banking",
          "roster.example.json"
        ),
        "utf8"
      )
      const memory = yield* makeMemoryPlainFileStore()
      yield* memory.store.writeAtomic("/cfg/roster.json", text)
      const document = yield* loadRosterDocument({
        files: memory.store,
        environment: { HOME: "/home/me", LLM4TS_ROSTER: "/cfg/roster.json" },
        workDir: "/repo"
      })
      assert.isDefined(document)
      const events = yield* makeFlowEventHub()
      const roster = yield* Effect.scoped(
        Effect.gen(function* () {
          const made = yield* makeRoster({ executors: document?.executors ?? [], events })
          const coders: Array<string> = []
          for (let index = 0; index < 5; index += 1) {
            coders.push((yield* made.lease("coder")).executor.id)
          }
          const judge = (yield* made.lease("judge")).executor.id
          const planner = (yield* made.lease("planner")).executor.id
          return { coders, judge, planner, slots: made.slots("coder") }
        })
      )
      // The self-hosted models first, taking turns; then codex; then claude.
      assert.deepStrictEqual(roster.coders, [
        "pi-lmstudio",
        "lemonade-ornith",
        "lemonade-deepseek",
        "codex",
        "claude"
      ])
      assert.strictEqual(roster.slots, 1 + 1 + 1 + 1 + 2)
      assert.strictEqual(roster.judge, "claude")
      assert.strictEqual(roster.planner, "claude")
    })
  )
})

describe("epic-stories demo plan", () => {
  it("the committed Conto e Bonifico plan is valid and splits into three waves", () => {
    assert.strictEqual(parsedFixture.epicId, "conto-bonifico")
    assert.strictEqual(parsedFixture.stories.length, 8)
    assert.deepStrictEqual(storyPlanViolations(parsedFixture), [])
    assert.deepStrictEqual(topologicalWaves(parsedFixture), [
      ["accounts-contract", "payments-contract", "iban-field"],
      ["conto-overview", "conto-movimenti", "bonifico-form", "bonifici-list"],
      ["home"]
    ])
    const home = parsedFixture.story("home")
    assert.include(home?.owned ?? [], "src/App.tsx")
    // The composition point belongs to the fan-in alone.
    assert.deepStrictEqual(
      parsedFixture.stories.filter((story) => story.owned.includes("src/App.tsx")).map((s) => s.id),
      ["home"]
    )
  })

  it.effect(
    "drives the executor with fakes: every story merges, dependents after their predecessors",
    () =>
      Effect.gen(function* () {
        const events = yield* makeFlowEventHub()
        const log = yield* Ref.make<ReadonlyArray<string>>([])
        const memory = yield* makeMemoryPlainFileStore()
        const plan: StoryPlan = parsedFixture
        const context: FlowContextShape = {
          reasoning: cleanReview,
          coder: replying("done"),
          git: gitOver(log, ""),
          hosting,
          events,
          reviewers: [cleanReview],
          coderCapabilities: ConnectorCapabilities.make({}),
          userPrompt: plan.epic,
          workDir: "/repo",
          workspace: "/repo"
        }
        const stateDir = "/repo/.llm4ts/epics/conto-bonifico"
        const report = yield* implementStoriesFlow(context, {
          plan,
          files: memory.store,
          stateDir,
          worktreeRoot: "/repo/.llm4ts/worktrees",
          board: makeLocalBoardSync(memory.store, stateDir, "Epic: conto-bonifico"),
          contextFor: (workDir) =>
            Effect.succeed<StorySeats>({
              context: {
                ...context,
                git: {
                  ...gitOver(log, `${workDir.split("/").at(-1) ?? ""}:`),
                  listFiles: () => Effect.succeed([]),
                  changedFilesVsBase: () =>
                    Effect.succeed(
                      (plan.story(workDir.split("/").at(-1) ?? "")?.owned ?? []).map((path) =>
                        path.endsWith(".ts") || path.endsWith(".json") || path.endsWith(".tsx")
                          ? path
                          : `${path}/index.ts`
                      )
                    )
                },
                workDir
              }
            }),
          gates: () => Effect.succeed(ReviewResult.make({ issues: [], summary: "green" })),
          planTasks: (_seats, story: Story) =>
            Effect.succeed(
              Plan.make({
                epicId: story.id,
                tasks: [Task.make({ title: `${story.id} task`, description: story.description })]
              })
            ),
          concurrency: 3
        })

        assert.strictEqual(report.count("done"), 8)
        const entries = yield* Ref.get(log)
        const at = (entry: string): number => entries.indexOf(entry)
        assert.isAbove(
          at("worktree:story/conto-bonifico/home"),
          at("merge:story/conto-bonifico/bonifico-form")
        )
        assert.isAbove(
          at("worktree:story/conto-bonifico/home"),
          at("merge:story/conto-bonifico/conto-movimenti")
        )
        assert.isAbove(
          at("worktree:story/conto-bonifico/bonifico-form"),
          at("merge:story/conto-bonifico/iban-field")
        )
        const files = yield* memory.files
        assert.include(files[`${stateDir}/report.md`] ?? "", "| home | done |")
        assert.include(files[`${stateDir}/board.md`] ?? "", "done: 8")
      })
  )
})

describe("story judge factories", () => {
  it.effect("rubricStoryJudge asks the context's judge seat, not the writing reasoner", () =>
    Effect.gen(function* () {
      const story = parsedFixture.stories[0]
      if (story === undefined) {
        return yield* FlowAborted.make({ message: "fixture has no stories" })
      }
      const events = yield* makeFlowEventHub()
      const memory = yield* makeMemoryPlainFileStore()
      const scores = (score: number) => ({
        scores: [
          { name: "provides", score, reasoning: "" },
          { name: "scope", score, reasoning: "" },
          { name: "house-style", score, reasoning: "" },
          { name: "tests", score, reasoning: "" }
        ]
      })
      const judgeSeat = structured(scores(2))
      const reasoning = structured(scores(0))
      const judge = rubricStoryJudge({
        plan: parsedFixture,
        budget: 1000,
        reasoning,
        events,
        files: memory.store,
        houseRules: "rules"
      })
      const context: FlowContextShape = {
        reasoning,
        judge: judgeSeat,
        coder: replying("done"),
        git: gitOver(yield* Ref.make<ReadonlyArray<string>>([]), ""),
        hosting,
        events,
        reviewers: [reasoning],
        coderCapabilities: ConnectorCapabilities.make({}),
        userPrompt: parsedFixture.epic,
        workDir: "/repo",
        workspace: "/repo"
      }
      const verdict = yield* judge(story, "diff", { context })
      assert.isTrue(verdict.isClean)
    })
  )

  it.effect("rubricStoryJudge judges with today's rubric judge and clears a clean review", () =>
    Effect.gen(function* () {
      const story = parsedFixture.stories[0]
      if (story === undefined) {
        return yield* FlowAborted.make({ message: "fixture has no stories" })
      }
      const events = yield* makeFlowEventHub()
      const memory = yield* makeMemoryPlainFileStore()
      const scored = structured({
        scores: [
          { name: "provides", score: 2, reasoning: "" },
          { name: "scope", score: 2, reasoning: "" },
          { name: "house-style", score: 2, reasoning: "" },
          { name: "tests", score: 2, reasoning: "" }
        ]
      })
      const judge = rubricStoryJudge({
        plan: parsedFixture,
        budget: 1000,
        reasoning: scored,
        events,
        files: memory.store,
        houseRules: "rules"
      })
      const context: FlowContextShape = {
        reasoning: scored,
        coder: replying("done"),
        git: gitOver(yield* Ref.make<ReadonlyArray<string>>([]), ""),
        hosting,
        events,
        reviewers: [scored],
        coderCapabilities: ConnectorCapabilities.make({}),
        userPrompt: parsedFixture.epic,
        workDir: "/repo",
        workspace: "/repo"
      }
      const verdict = yield* judge(story, "diff", { context })
      assert.isTrue(verdict.isClean)
    })
  )
})

describe("pruneUnknownAnchors", () => {
  const plan = StoryPlan.make({
    epicId: "p",
    epic: "P.",
    stories: [
      Story.make({
        id: "a",
        title: "A",
        description: "Do a.",
        owned: ["src/a"],
        readFirst: ["src/features/exemplar", "src/ghost.ts"],
        acceptance: ["GET /a answers 200"]
      })
    ]
  })
  const gitListing = (known: ReadonlyArray<string>) =>
    Effect.map(Ref.make<ReadonlyArray<string>>([]), (log): GitToolShape => ({
      ...gitOver(log, ""),
      listFiles: (paths) =>
        Effect.succeed(known.filter((file) => paths.some((prefix) => file.startsWith(prefix))))
    }))

  it.effect("drops anchors no tracked file lies under and says so", () =>
    Effect.gen(function* () {
      const events = yield* makeCollectingFlowEvents
      const git = yield* gitListing(["src/features/exemplar/page.tsx"])
      const pruned = yield* pruneUnknownAnchors(plan, git, events)
      assert.deepStrictEqual(pruned.stories[0]?.readFirst, ["src/features/exemplar"])
      const notes = (yield* events.recorded).flatMap((event) =>
        event._tag === "Info" ? [event.message] : []
      )
      assert.include(notes.join("\n"), "a: src/ghost.ts")
    })
  )
})

describe("orientationFor", () => {
  it.effect(
    "digests the tracked files and the app's package.json, within LLM4TS_ORIENTATION_CHARS",
    () =>
      Effect.gen(function* () {
        const memory = yield* makeMemoryPlainFileStore({
          "/repo/frontend/package.json": JSON.stringify({ scripts: { test: "vitest run" } })
        })
        const log = yield* Ref.make<ReadonlyArray<string>>([])
        const git: GitToolShape = {
          ...gitOver(log, ""),
          listFiles: () => Effect.succeed(["frontend/package.json", "frontend/src/App.tsx"])
        }
        const text = yield* orientationFor(git, memory.store, "/repo", "frontend", {})
        assert.include(text ?? "", "frontend/src/ (1 file)")
        assert.include(text ?? "", "Scripts (package.json): test: vitest run")
        const off = yield* orientationFor(git, memory.store, "/repo", "frontend", {
          LLM4TS_ORIENTATION_CHARS: "0"
        })
        assert.isUndefined(off)
      })
  )
})

describe("storyJudgeQuery with acceptance criteria", () => {
  it("lists the acceptance criteria the judge scores against", () => {
    const specified = Story.make({
      id: "a",
      title: "A",
      description: "Do a.",
      owned: ["src/a"],
      acceptance: ["GET /a answers 200"]
    })
    const query = storyJudgeQuery(specified)
    assert.include(query, "Done when (the story's acceptance criteria")
    assert.include(query, "1. GET /a answers 200")
    assert.notInclude(query, "Tests deferred")
  })

  it("tells the judge why a story's tests are deferred", () => {
    const deferred = Story.make({
      id: "a",
      title: "A",
      description: "Do a.",
      owned: ["src/a"],
      testsDeferred: "runs only on an ACE server"
    })
    assert.include(
      storyJudgeQuery(deferred),
      "Tests deferred by the plan: runs only on an ACE server"
    )
  })
})

describe("gate knobs (ADR 0027)", () => {
  it("reads the gate timeout in seconds with a 20-minute default", () => {
    assert.strictEqual(gateTimeoutSeconds({}), 1200)
    assert.strictEqual(gateTimeoutSeconds({ LLM4TS_GATE_TIMEOUT: "90" }), 90)
    assert.strictEqual(gateTimeoutSeconds({ LLM4TS_GATE_TIMEOUT: "" }), 1200)
    assert.strictEqual(gateTimeoutSeconds({ LLM4TS_GATE_TIMEOUT: "soon" }), 1200)
    assert.strictEqual(gateTimeoutSeconds({ LLM4TS_GATE_TIMEOUT: "-5" }), 1200)
  })

  it("reads the fix prompt's gate tail with a 4000-character default, paths shown", () => {
    assert.strictEqual(gateTailChars({}), 4000)
    assert.strictEqual(gateTailChars({ LLM4TS_GATE_TAIL_CHARS: "500" }), 500)
    assert.deepStrictEqual(fixPromptOptions({}), { tailChars: 4000, showPaths: true })
  })

  it("finds the test gate among the commands, whatever the script is called", () => {
    assert.deepStrictEqual(
      testGateCommand([
        ["pnpm", "typecheck"],
        ["pnpm", "test"]
      ]),
      ["pnpm", "test"]
    )
    assert.deepStrictEqual(testGateCommand([["pnpm", "vitest", "run"]]), ["pnpm", "vitest", "run"])
    assert.deepStrictEqual(testGateCommand([["npm", "run", "test:unit"]]), [
      "npm",
      "run",
      "test:unit"
    ])
    assert.isUndefined(
      testGateCommand([
        ["pnpm", "lint"],
        ["pnpm", "build"]
      ])
    )
  })

  it.effect("inAppDir forwards the arguments after the work dir", () =>
    Effect.gen(function* () {
      const seen: Array<ReadonlyArray<unknown>> = []
      const step = (workDir: string, lane?: string, log?: { dir: string }) => {
        seen.push([workDir, lane, log])
        return Effect.void
      }
      yield* inAppDir("frontend", step)("/wt", "lane-a", { dir: "/state/gates" })
      assert.deepStrictEqual(seen, [["/wt/frontend", "lane-a", { dir: "/state/gates" }]])
    })
  )
})

describe("review and stall knobs (ADR 0027)", () => {
  it("reads votes, the fixer and the stall options from the environment", () => {
    assert.deepStrictEqual(reviewVotes({}), {})
    assert.deepStrictEqual(reviewVotes({ LLM4TS_REVIEW_VOTES: "1" }), {})
    assert.deepStrictEqual(reviewVotes({ LLM4TS_REVIEW_VOTES: "2" }), { votes: 2 })
    assert.deepStrictEqual(reviewFixer({}), {})
    assert.deepStrictEqual(reviewFixer({ LLM4TS_REVIEW_FIXER: "Separate" }), { fixer: "separate" })
    assert.deepStrictEqual(stallOptions({}), { repeats: 5 })
    assert.deepStrictEqual(stallOptions({ LLM4TS_STALL_REPEATS: "1" }), { repeats: 5 })
    const timed = stallOptions({ LLM4TS_STALL_REPEATS: "7", LLM4TS_STALL_MINUTES: "20" })
    assert.strictEqual(timed.repeats, 7)
    assert.isDefined(timed.silence)
  })
})

describe("draft seams (ADR 0043)", () => {
  it("withoutTestGate drops the test command and says which", () => {
    const picked = withoutTestGate([
      ["pnpm", "typecheck"],
      ["pnpm", "test"],
      ["pnpm", "build"]
    ])
    assert.deepStrictEqual(picked.commands, [
      ["pnpm", "typecheck"],
      ["pnpm", "build"]
    ])
    assert.strictEqual(picked.note, "test gate deferred: pnpm test")
  })

  it("keeps every gate when no test command is found", () => {
    const picked = withoutTestGate([["mvn", "verify"]])
    assert.deepStrictEqual(picked.commands, [["mvn", "verify"]])
    assert.strictEqual(picked.note, "test gate: none recognised, every gate kept")
  })

  it.effect("unitStateDirs lists the epic folder, then each round that has a plan", () =>
    Effect.gen(function* () {
      const memory = yield* makeMemoryPlainFileStore()
      yield* memory.store.writeAtomic("/e/plan.md", "plan")
      yield* memory.store.writeAtomic("/e/rounds/1/plan.md", "round")
      yield* memory.store.writeAtomic("/e/rounds/3/plan.md", "gap")
      assert.deepStrictEqual(yield* unitStateDirs(memory.store, "/e"), ["/e", "/e/rounds/1"])
    })
  )
})
