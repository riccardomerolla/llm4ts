import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import {
  makeMemoryControlInbox,
  RetryStory,
  SkipStory,
  type ControlInboxShape
} from "@llm4ts/flow/Control"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { InvalidRequestError } from "@llm4ts/core/Errors"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { ConnectorCapabilities, LlmChunk, TokenUsage } from "@llm4ts/core/Models"
import { makeLocalBoardSync, type BoardStatus } from "@llm4ts/flow/BoardSync"
import type { FlowContextShape } from "@llm4ts/flow/FlowContext"
import type { RosterView } from "@llm4ts/flow/RosterSeats"
import { FlowAborted, MergeConflict, RosterExhausted, type FlowError } from "@llm4ts/flow/FlowError"
import { makeCollectingFlowEvents, makeFlowEventHub } from "@llm4ts/flow/FlowEvents"
import { Committed, type GitToolShape } from "@llm4ts/flow/GitTool"
import type { GitHubToolShape } from "@llm4ts/flow/GitHubTool"
import { makeMemoryPlainFileStore, saveVersioned } from "@llm4ts/flow/Persistence"
import { Plan, Task } from "@llm4ts/flow/Plan"
import {
  adversarialReviewer,
  correctnessReviewer,
  ReviewIssue,
  ReviewResult
} from "@llm4ts/flow/Review"
import { Reviewer } from "@llm4ts/flow/Reviewer"
import { ReviewMemory, diffChunks, remember } from "@llm4ts/flow/Recheck"
import {
  BlockedVerdict,
  StoryState,
  StoryVerdict,
  StoryStateVersion,
  blockedOnIn,
  blockedRebuttal,
  deferredPath,
  reviewStatePath,
  frozenTestsGate,
  implementStoriesFlow,
  redTestsPath,
  RedTests,
  RedTestsVersion,
  taskTestsOf,
  launchSummary,
  setupRecoveryPrompt,
  perimeterRules,
  renderEpicReport,
  startingCodeOf,
  storyPrompt,
  frozenTestsLead,
  redTestsNote,
  storyTaskPlanInstructions,
  type StoriesOptions,
  type StorySeats,
  type SupervisedFailure,
  type SupervisedStall,
  storiesOptions,
  StorySupervisorLive,
  SupervisorPlan,
  supervisedRetriesPerStory,
  StoryGateRunnerLive,
  StoryJudgeLive,
  StoryTuning
} from "@llm4ts/flow/Stories"
import { Story, StoryPlan, storyHash } from "@llm4ts/flow/StoryPlan"
import { timedSeat } from "@llm4ts/flow/Timing"
import { unsupportedScoreLabels } from "@llm4ts/core/LabelScoring"
import { attr, kindAttribute } from "@llm4ts/flow/Spans"
import { recordingTracer } from "./support/RecordingTracer.ts"

// ---- Fakes -------------------------------------------------------------------

const unused = InvalidRequestError.make({ message: "unused in test" })
const unusedFlow: Effect.Effect<never, FlowError> = Effect.fail(
  FlowAborted.make({ message: "unused in test" })
)

const clean = ReviewResult.make({ issues: [], summary: "clean" })
const red = (title: string): ReviewResult =>
  ReviewResult.make({
    issues: [ReviewIssue.make({ severity: "Critical", title, description: "" })],
    summary: "red"
  })

/** A reasoning seat whose structured answer is always "ok". */
const reasoner: LlmServiceShape = {
  executeStream: (_prompt) => Stream.empty,
  executeStreamWithHistory: (_messages) => Stream.empty,
  executeStructured: <A, E, RD, RE>(
    _prompt: string,
    schema: Schema.ConstraintCodec<A, E, RD, RE>
  ) => Schema.decodeUnknownEffect(schema)("ok").pipe(Effect.mapError(() => unused)),
  executeStructuredWithUsage: (_prompt, _schema, _jsonSchema) => Effect.fail(unused),
  scoreLabels: unsupportedScoreLabels,
  isAvailable: Effect.succeed(true)
}

/** A coder that replies `reply` to every chat turn. */
const coder = (reply: string): LlmServiceShape => ({
  executeStream: (_prompt) => Stream.make(LlmChunk.make({ delta: reply, finishReason: "stop" })),
  executeStreamWithHistory: (_messages) =>
    Stream.make(LlmChunk.make({ delta: reply, finishReason: "stop" })),
  executeStructured: (_prompt, _schema, _jsonSchema) => Effect.fail(unused),
  executeStructuredWithUsage: (_prompt, _schema, _jsonSchema) => Effect.fail(unused),
  scoreLabels: unsupportedScoreLabels,
  isAvailable: Effect.succeed(true)
})

/** A coder whose reply depends on how many turns it has taken and on the prompt. */
const scriptedCoder = (
  turns: Ref.Ref<number>,
  reply: (turn: number, prompt: string) => string
): LlmServiceShape => {
  const answer = (prompt: string) =>
    Stream.unwrap(
      Effect.map(
        Ref.updateAndGet(turns, (n) => n + 1),
        (turn) => Stream.make(LlmChunk.make({ delta: reply(turn, prompt), finishReason: "stop" }))
      )
    )
  return {
    ...coder("done"),
    executeStream: answer,
    executeStreamWithHistory: (messages) => answer(messages.at(-1)?.content ?? "")
  }
}

/** A reasoning seat whose structured answers are always the clean review. */
const cleanReviewer: LlmServiceShape = {
  executeStream: (_prompt) => Stream.empty,
  executeStreamWithHistory: (_messages) => Stream.empty,
  executeStructured: (_prompt, schema, _jsonSchema) =>
    Schema.decodeUnknownEffect(schema)({ issues: [], summary: "clean" }).pipe(Effect.orDie),
  executeStructuredWithUsage: (_prompt, schema, _jsonSchema) =>
    Schema.decodeUnknownEffect(schema)({ issues: [], summary: "clean" }).pipe(
      Effect.orDie,
      Effect.map((value) => [value, undefined, undefined] as const)
    ),
  scoreLabels: unsupportedScoreLabels,
  isAvailable: Effect.succeed(true)
}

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

interface Harness {
  /** Every notable git and lifecycle step, in order. */
  readonly log: Ref.Ref<ReadonlyArray<string>>
  /** Branches known to the epic checkout. */
  readonly branches: Ref.Ref<ReadonlySet<string>>
  /** Story branches whose merge conflicts. */
  readonly conflicting: ReadonlySet<string>
  /** Directories whose gates fail (a worktree or the epic checkout). */
  readonly redGates: Ref.Ref<ReadonlySet<string>>
  /** Changed files a story's worktree reports vs the epic branch. */
  readonly changedFor: (story: Story) => ReadonlyArray<string>
  /** What the coder replies inside a given worktree. */
  readonly replyFor: (workDir: string) => string
  /** Latches a story's seats wait on before implementing; absent = no wait. */
  readonly latches: ReadonlyMap<string, Deferred.Deferred<void>>
  /** `git status --short` of the epic checkout, given the log so far. */
  readonly epicStatus: (log: ReadonlyArray<string>) => string
  /** Whether story branches already contain the epic head (no catch-up merge). */
  readonly upToDate: boolean
  /** A story branch's diff against the epic, given the log so far. */
  readonly branchDiff: (story: Story, log: ReadonlyArray<string>) => string
}

const record = (harness: Harness, entry: string): Effect.Effect<void> =>
  Ref.update(harness.log, (current) => [...current, entry])

const baseGit: GitToolShape = {
  init: Effect.void,
  initBare: Effect.void,
  config: () => Effect.void,
  status: Effect.succeed(""),
  uncommittedFiles: Effect.succeed([]),
  currentBranch: Effect.succeed("main"),
  diff: Effect.succeed(""),
  diffAll: Effect.succeed("diff --git a/file b/file\n+new content"),
  defaultBase: Effect.succeed("main"),
  diffVsBase: () => Effect.succeed("diff --git a/file b/file\n+story work"),
  diffVsBaseScoped: () => Effect.succeed(""),
  listFiles: () => Effect.succeed([]),
  changedFilesVsBase: () => Effect.succeed([]),
  addRemote: () => Effect.void,
  checkout: () => Effect.void,
  checkoutOrCreate: () => Effect.void,
  createBranch: () => unusedFlow,
  commitAll: () => Effect.succeed(Committed.make({})),
  commitPaths: () => Effect.succeed(Committed.make({})),
  push: () => Effect.void,
  checkpoint: Effect.succeed("checkpoint"),
  rollback: () => Effect.void,
  addWorktree: () => Effect.void,
  addWorktreeNewBranch: () => Effect.void,
  removeWorktree: () => Effect.void,
  moveWorktree: () => Effect.void,
  restorePaths: () => Effect.void,
  headBlobs: Effect.succeed({}),
  resolveCommit: (revision) => Effect.succeed(revision),
  commitsAhead: () => Effect.succeed(0),
  mergeNoCommit: () => Effect.succeed([]),
  branchExists: () => Effect.succeed(false),
  deleteBranch: () => Effect.void,
  isAncestor: () => Effect.succeed(false),
  merge: () => Effect.void
}

/** The epic checkout's git: branches, worktrees, merges, rollbacks are logged. */
const epicGit = (harness: Harness): GitToolShape => ({
  ...baseGit,
  status: Effect.map(Ref.get(harness.log), harness.epicStatus),
  moveWorktree: (from, to) => record(harness, `worktree-move:${from}->${to}`),
  checkoutOrCreate: (name) => record(harness, `checkout:${name}`),
  addWorktreeNewBranch: (path, branch, start) =>
    Ref.update(harness.branches, (set) => new Set([...set, branch])).pipe(
      Effect.andThen(record(harness, `worktree-new:${branch}@${start}->${path}`))
    ),
  addWorktree: (path, branch) => record(harness, `worktree-existing:${branch}->${path}`),
  removeWorktree: (path, force) =>
    record(harness, `worktree-remove:${path}${force ? ":force" : ""}`),
  branchExists: (name) => Effect.map(Ref.get(harness.branches), (set) => set.has(name)),
  deleteBranch: (name) =>
    Ref.update(harness.branches, (set) => {
      const next = new Set(set)
      next.delete(name)
      return next
    }).pipe(Effect.andThen(record(harness, `branch-delete:${name}`))),
  merge: (branch, _message) =>
    harness.conflicting.has(branch)
      ? Effect.fail(MergeConflict.make({ branch, into: "epic", paths: ["src/App.tsx"] }))
      : record(harness, `merge:${branch}`),
  rollback: (checkpoint) => record(harness, `rollback:${checkpoint}`)
})

/** A story worktree's git: commits are logged per directory. */
const worktreeGit = (harness: Harness, workDir: string, story: Story): GitToolShape => ({
  ...baseGit,
  commitAll: (message) =>
    record(harness, `commit:${workDir}:${message}`).pipe(Effect.as(Committed.make({}))),
  changedFilesVsBase: () => Effect.succeed(harness.changedFor(story)),
  diffVsBase: () => Effect.map(Ref.get(harness.log), (log) => harness.branchDiff(story, log)),
  // The owned paths' code against the empty tree: the story's code as it stands.
  diffVsBaseScoped: (_base, paths) =>
    Effect.succeed(`owned code of ${story.id}: ${paths.join(",")}`),
  isAncestor: () => Effect.succeed(harness.upToDate),
  merge: (branch, _message, options) =>
    record(
      harness,
      `catch-up:${workDir}:${branch}:${options?.preferIncoming === true ? "theirs" : "plain"}`
    )
})

const storyOf = (plan: StoryPlan, workDir: string): Story => {
  const id = workDir.split("/").at(-1) ?? ""
  const found = plan.story(id)
  if (found === undefined) {
    throw new Error(`no story for worktree ${workDir}`)
  }
  return found
}

const memories = new WeakMap<StoriesOptions, Effect.Effect<Readonly<Record<string, string>>>>()
const memoryFilesOf = (options: StoriesOptions): Effect.Effect<Readonly<Record<string, string>>> =>
  memories.get(options) ?? Effect.succeed({})

const makeOptions = (
  harness: Harness,
  plan: StoryPlan,
  context: FlowContextShape,
  overrides: Partial<StoriesOptions> = {}
): Effect.Effect<StoriesOptions> =>
  Effect.gen(function* () {
    const memory = yield* makeMemoryPlainFileStore()
    const built: StoriesOptions = {
      plan,
      files: memory.store,
      stateDir: "/repo/.llm4ts/epics/" + plan.epicId,
      worktreeRoot: "/repo/.llm4ts/worktrees",
      board: makeLocalBoardSync(memory.store, "/repo/.llm4ts/epics/" + plan.epicId, plan.epicId),
      contextFor: (workDir) =>
        Effect.gen(function* () {
          const story = storyOf(plan, workDir)
          yield* record(harness, `seats:${story.id}`)
          const latch = harness.latches.get(story.id)
          if (latch !== undefined) {
            yield* Deferred.await(latch)
          }
          const seats: StorySeats = {
            context: {
              ...context,
              coder: coder(harness.replyFor(workDir)),
              git: worktreeGit(harness, workDir, story),
              workDir
            },
            totals: Effect.succeed(
              TokenUsage.make({ prompt: 100, completion: 20, total: 120, costUsd: 0.01 })
            )
          }
          return seats
        }),
      gates: (workDir) =>
        Effect.map(Ref.get(harness.redGates), (set) =>
          set.has(workDir) ? red(`gates failed in ${workDir}`) : clean
        ),
      planTasks: (_seats, story, _prompt) =>
        Effect.succeed(
          Plan.make({
            epicId: story.id,
            tasks: [Task.make({ title: `${story.id} task`, description: story.description })]
          })
        ),
      ...overrides
    }
    memories.set(built, memory.files)
    return built
  })

const makeHarness = (
  overrides: Partial<Omit<Harness, "log" | "branches" | "redGates">> & {
    readonly redGates?: ReadonlyArray<string>
  } = {}
): Effect.Effect<Harness> =>
  Effect.gen(function* () {
    const log = yield* Ref.make<ReadonlyArray<string>>([])
    const branches = yield* Ref.make<ReadonlySet<string>>(new Set())
    const redGates = yield* Ref.make<ReadonlySet<string>>(new Set(overrides.redGates ?? []))
    return {
      log,
      branches,
      redGates,
      conflicting: overrides.conflicting ?? new Set(),
      changedFor: overrides.changedFor ?? ((story) => [`${story.owned[0] ?? ""}/index.ts`]),
      replyFor: overrides.replyFor ?? (() => "done"),
      latches: overrides.latches ?? new Map(),
      epicStatus: overrides.epicStatus ?? (() => ""),
      upToDate: overrides.upToDate ?? false,
      branchDiff: overrides.branchDiff ?? (() => "diff --git a/file b/file\n+story work")
    }
  })

const makeContext = (harness: Harness) =>
  Effect.map(makeFlowEventHub(), (events): FlowContextShape => ({
    reasoning: cleanReviewer,
    coder: coder("done"),
    git: epicGit(harness),
    hosting,
    events,
    reviewers: [cleanReviewer],
    coderCapabilities: ConnectorCapabilities.make({}),
    userPrompt: "epic",
    workDir: "/repo",
    workspace: "/repo"
  }))

const story = (id: string, dependsOn: ReadonlyArray<string> = []): Story =>
  Story.make({
    id,
    title: `Story ${id}`,
    description: `Implement ${id}.`,
    dependsOn,
    owned: [`src/features/${id}`],
    sharedReadOnly: ["src/kit"],
    provides: [`route /${id}`]
  })

const single = StoryPlan.make({
  epicId: "single",
  epic: "One story.",
  stories: [story("a")]
})

// a and b independent, c needs a, d needs b and c (the fan-in).
const diamond = StoryPlan.make({
  epicId: "diamond",
  epic: "A diamond of four stories.",
  stories: [story("a"), story("b"), story("c", ["a"]), story("d", ["b", "c"])]
})

const statusOf = (
  options: StoriesOptions
): Effect.Effect<ReadonlyMap<string, BoardStatus>, FlowError> =>
  Effect.map(
    options.board.snapshot,
    (board) => new Map(board.items.map((item) => [item.id, item.status] as const))
  )

/** Spin the cooperative scheduler until `condition` holds, or give up loudly. */
const settle = (
  condition: Effect.Effect<boolean, FlowError>,
  what: string
): Effect.Effect<void, FlowError> =>
  Effect.gen(function* () {
    for (let round = 0; round < 500; round += 1) {
      if (yield* condition) {
        return
      }
      yield* Effect.yieldNow
    }
    return yield* FlowAborted.make({ message: `never settled: ${what}` })
  })

// ---- Tests --------------------------------------------------------------------

describe("Stories executor", () => {
  it.effect("merges every story in dependency order and reports estimates", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context)

      const report = yield* implementStoriesFlow(context, options)

      assert.strictEqual(report.epicBranch, "epic/diamond")
      assert.isTrue(report.estimated)
      assert.deepStrictEqual(
        report.stories.map((outcome) => [outcome.id, outcome.status]),
        [
          ["a", "done"],
          ["b", "done"],
          ["c", "done"],
          ["d", "done"]
        ]
      )
      assert.strictEqual(report.stories[0]?.estimatedTokens, 120)
      assert.strictEqual(report.stories[0]?.branch, "story/diamond/a")

      const log = yield* Ref.get(harness.log)
      const at = (entry: string): number => log.indexOf(entry)
      assert.strictEqual(log[0], "checkout:epic/diamond")
      // A dependent's worktree is created only after its predecessors merged.
      assert.isAbove(
        at("worktree-new:story/diamond/c@epic/diamond->/repo/.llm4ts/worktrees/c"),
        at("merge:story/diamond/a")
      )
      assert.isAbove(
        at("worktree-new:story/diamond/d@epic/diamond->/repo/.llm4ts/worktrees/d"),
        at("merge:story/diamond/b")
      )
      assert.isAbove(
        at("worktree-new:story/diamond/d@epic/diamond->/repo/.llm4ts/worktrees/d"),
        at("merge:story/diamond/c")
      )
      assert.include(log, "commit:/repo/.llm4ts/worktrees/a:a: a task")

      const statuses = yield* statusOf(options)
      assert.deepStrictEqual([...statuses.values()], ["done", "done", "done", "done"])

      const markdown = renderEpicReport(report)
      assert.include(markdown, "ESTIMATES")
      assert.include(markdown, "| a | done | `story/diamond/a` | ~120 | ~$0.01 |")
      assert.include(markdown, "- Estimated tokens: ~480")
    })
  )

  it.effect(
    "respects the concurrency cap and starts a dependent only after its predecessors merged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const latchA = yield* Deferred.make<void>()
          const latchB = yield* Deferred.make<void>()
          const harness = yield* makeHarness({
            latches: new Map([
              ["a", latchA],
              ["b", latchB]
            ])
          })
          const context = yield* makeContext(harness)
          const options = yield* makeOptions(harness, diamond, context, { concurrency: 2 })

          const fiber = yield* Effect.forkScoped(implementStoriesFlow(context, options))

          yield* settle(
            Effect.map(
              statusOf(options),
              (status) => status.get("a") === "active" && status.get("b") === "active"
            ),
            "a and b active"
          )
          const early = yield* statusOf(options)
          assert.strictEqual(early.get("c"), "planned")
          assert.strictEqual(early.get("d"), "planned")

          yield* Deferred.succeed(latchA, undefined)
          yield* settle(
            Effect.map(statusOf(options), (status) => status.get("c") === "active"),
            "c active"
          )
          const mid = yield* statusOf(options)
          assert.strictEqual(mid.get("a"), "done")
          assert.strictEqual(mid.get("b"), "active")
          // d needs b, still running under its latch.
          assert.strictEqual(mid.get("d"), "planned")

          yield* Deferred.succeed(latchB, undefined)
          const report = yield* Fiber.join(fiber)
          assert.strictEqual(report.count("done"), 4)
        })
      )
  )

  it.effect(
    "a failed story puts its transitive dependents on hold and independent stories finish",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ redGates: ["/repo/.llm4ts/worktrees/a"] })
        const context = yield* makeContext(harness)
        const options = yield* makeOptions(harness, diamond, context)

        const report = yield* implementStoriesFlow(context, options)

        assert.deepStrictEqual(
          report.stories.map((outcome) => [outcome.id, outcome.status]),
          [
            ["a", "failed"],
            ["b", "done"],
            ["c", "waiting"],
            ["d", "waiting"]
          ]
        )
        assert.include(report.stories[0]?.reason ?? "", "gates failed in /repo/.llm4ts/worktrees/a")
        assert.strictEqual(report.stories[2]?.reason, "waiting for a")
        const statuses = yield* statusOf(options)
        assert.strictEqual(statuses.get("c"), "waiting")
        assert.strictEqual(statuses.get("b"), "done")
        const log = yield* Ref.get(harness.log)
        assert.notInclude(log, "merge:story/diamond/a")
        assert.include(log, "merge:story/diamond/b")
      })
  )

  describe("gate baselines (ADR 0027)", () => {
    const redLint = (output: string): ReviewResult =>
      ReviewResult.make({
        issues: [
          ReviewIssue.make({
            severity: "Critical",
            title: "lint failed: pnpm test",
            description: output
          })
        ],
        summary: "lint failed"
      })
    /** Gates whose output depends on the directory they run in; clean elsewhere. */
    const gatesByDir =
      (outputs: Readonly<Record<string, string>>): StoriesOptions["gates"] =>
      (workDir) => {
        const output = outputs[workDir]
        return Effect.succeed(output === undefined ? clean : redLint(output))
      }
    const worktreeA = "/repo/.llm4ts/worktrees/a"

    it.effect(
      "a red base lets a story that did not touch it merge, lists the red once, and records a baseline",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness()
          const context = yield* makeContext(harness)
          const options = yield* makeOptions(harness, single, context, {
            gateCommands: [["pnpm", "test"]],
            gates: gatesByDir({
              "/repo": "FAIL old.test.ts > old",
              [worktreeA]: "FAIL old.test.ts > old"
            })
          })

          const report = yield* implementStoriesFlow(context, options)

          assert.strictEqual(report.stories[0]?.status, "done")
          assert.deepStrictEqual(report.stories[0]?.inherited, ["FAIL old.test.ts > old"])
          const files = yield* memoryFilesOf(options)
          assert.isDefined(files[`${options.stateDir}/gates/baselines.json`])
          assert.include(files[`${options.stateDir}/report.md`] ?? "", "## Inherited gate failures")
          assert.include(
            files[`${options.stateDir}/stories/a.findings.md`] ?? "",
            "inherited from the base"
          )
          const log = yield* Ref.get(harness.log)
          assert.include(log, "merge:story/single/a")
          assert.notInclude(log, "rollback:checkpoint")
        })
    )

    it.effect("a story that breaks a second test is blocked on that test only", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const options = yield* makeOptions(harness, single, context, {
          gateCommands: [["pnpm", "test"]],
          maxRounds: 1,
          gates: gatesByDir({
            "/repo": "FAIL old.test.ts > old",
            [worktreeA]: "FAIL old.test.ts > old\nFAIL new.test.ts > new"
          })
        })

        const report = yield* implementStoriesFlow(context, options)

        assert.strictEqual(report.stories[0]?.status, "failed")
        assert.include(report.stories[0]?.reason ?? "", "new.test.ts")
        assert.notInclude(report.stories[0]?.reason ?? "", "old.test.ts")
      })
    )

    for (const rerun of ["green", "red"] as const) {
      it.effect(
        `a new red line after the merge is rerun once: ${rerun} on rerun ${rerun === "green" ? "merges" : "fails, naming the log"}`,
        () =>
          Effect.gen(function* () {
            const harness = yield* makeHarness()
            const context = yield* makeContext(harness)
            const epicRuns = yield* Ref.make(0)
            const reruns = yield* Ref.make(0)
            const options = yield* makeOptions(harness, single, context, {
              gateCommands: [["pnpm", "test"]],
              mergeRevisions: 0,
              // The epic head is green at the start; the gate after the merge is red.
              gates: (workDir, _events, log) =>
                workDir !== "/repo"
                  ? Effect.succeed(clean)
                  : Effect.map(
                      Ref.getAndUpdate(epicRuns, (n) => n + 1),
                      (n) =>
                        n === 0
                          ? clean
                          : ReviewResult.make({
                              issues: [
                                ReviewIssue.make({
                                  severity: "Critical",
                                  title: "gate failed: pnpm test",
                                  description: "FAIL box.test.tsx > keeps the attribute",
                                  ...(log === undefined
                                    ? {}
                                    : { logPath: `${log.dir}/0-pnpm-test.log` })
                                })
                              ],
                              summary: "gate failed"
                            })
                    ),
              testGate: (workDir) =>
                Effect.map(
                  Ref.updateAndGet(reruns, (n) => (workDir === "/repo" ? n + 1 : n)),
                  () =>
                    rerun === "green" ? clean : redLint("FAIL box.test.tsx > keeps the attribute")
                )
            })

            const report = yield* implementStoriesFlow(context, options)

            assert.strictEqual(yield* Ref.get(reruns), 1)
            if (rerun === "green") {
              assert.strictEqual(report.stories[0]?.status, "done")
            } else {
              assert.strictEqual(report.stories[0]?.status, "failed")
              assert.include(
                report.stories[0]?.reason ?? "",
                `full output: ${options.stateDir}/stories/a/gates/merge/0-pnpm-test.log`
              )
            }
          })
      )
    }

    const deletesTest = [
      "diff --git a/src/features/a/a.test.ts b/src/features/a/a.test.ts",
      "deleted file mode 100644",
      "--- a/src/features/a/a.test.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-it('a', () => {})"
    ].join("\n")

    it.effect(
      "a story that deletes a test file is blocked by the oracle guard; declared, it merges",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({ branchDiff: () => deletesTest })
          const context = yield* makeContext(harness)
          const options = yield* makeOptions(harness, single, context, { maxRounds: 1 })
          const report = yield* implementStoriesFlow(context, options)
          assert.strictEqual(report.stories[0]?.status, "failed")
          assert.include(report.stories[0]?.reason ?? "", "oracle: test file deleted")

          const declaredPlan = StoryPlan.make({
            ...single,
            stories: [Story.make({ ...story("a"), testsChange: true })]
          })
          const again = yield* makeHarness({ branchDiff: () => deletesTest })
          const againContext = yield* makeContext(again)
          const againOptions = yield* makeOptions(again, declaredPlan, againContext, {
            maxRounds: 1
          })
          const declared = yield* implementStoriesFlow(againContext, againOptions)
          assert.strictEqual(declared.stories[0]?.status, "done")
        })
    )

    it.effect(
      "a task that claims a command no tool call ran is a fabricated-status finding; no transcript means unchecked",
      () =>
        Effect.gen(function* () {
          const reply = [
            "done",
            "",
            "## Findings",
            "- verified: pnpm test",
            "- confidence: low"
          ].join("\n")
          const harness = yield* makeHarness({ replyFor: () => reply })
          const context = yield* makeContext(harness)
          const options = yield* makeOptions(harness, single, context, {
            toolCalls: () => Effect.succeed(["ls -la", "cat src/features/a/index.ts"])
          })
          yield* implementStoriesFlow(context, options)
          const files = yield* memoryFilesOf(options)
          const findings = files[`${options.stateDir}/stories/a.findings.md`] ?? ""
          assert.include(findings, "fabricated status: claimed `pnpm test`")

          const unchecked = yield* makeHarness({ replyFor: () => reply })
          const uncheckedContext = yield* makeContext(unchecked)
          const uncheckedOptions = yield* makeOptions(unchecked, single, uncheckedContext, {
            toolCalls: () => Effect.succeed(undefined)
          })
          yield* implementStoriesFlow(uncheckedContext, uncheckedOptions)
          const uncheckedFiles = yield* memoryFilesOf(uncheckedOptions)
          assert.notInclude(
            uncheckedFiles[`${uncheckedOptions.stateDir}/stories/a.findings.md`] ?? "",
            "fabricated status"
          )
        })
    )

    it.effect(
      "the coder's system prompt carries the autonomy contract unless the profile is off",
      () =>
        Effect.gen(function* () {
          const seen: Array<string> = []
          const harness = yield* makeHarness()
          const context = yield* makeContext(harness)
          const options = yield* makeOptions(harness, single, context, {
            system: (story) => Effect.succeed(`extra for ${story.id}`)
          })
          const spyingOptions: StoriesOptions = {
            ...options,
            contextFor: (workDir, contextOptions) =>
              Effect.map(options.contextFor(workDir, contextOptions), (seats) => ({
                ...seats,
                context: {
                  ...seats.context,
                  coder: {
                    ...seats.context.coder,
                    executeStreamWithHistory: (messages) => {
                      const system = messages.find((message) => message.role === "System")
                      if (system !== undefined) seen.push(system.content)
                      return seats.context.coder.executeStreamWithHistory(messages)
                    }
                  }
                }
              }))
          }
          yield* implementStoriesFlow(context, spyingOptions)
          // The chat's git-ownership line comes first; the contract opens the flow's own prompt.
          assert.isTrue(seen.some((system) => system.includes("Nobody is watching this run")))
          assert.isTrue(seen.some((system) => system.includes("extra for a")))

          const off = yield* makeHarness()
          const offContext = yield* makeContext(off)
          const offOptions = yield* makeOptions(off, single, offContext, { contract: "off" })
          const offSeen: Array<string> = []
          yield* implementStoriesFlow(offContext, {
            ...offOptions,
            contextFor: (workDir, contextOptions) =>
              Effect.map(offOptions.contextFor(workDir, contextOptions), (seats) => ({
                ...seats,
                context: {
                  ...seats.context,
                  coder: {
                    ...seats.context.coder,
                    executeStreamWithHistory: (messages) => {
                      const system = messages.find((message) => message.role === "System")
                      if (system !== undefined) offSeen.push(system.content)
                      return seats.context.coder.executeStreamWithHistory(messages)
                    }
                  }
                }
              }))
          })
          assert.isTrue(offSeen.length > 0)
          assert.isFalse(offSeen.some((system) => system.includes("Nobody is watching")))
        })
    )

    it.effect("without gate commands a red base still fails the story, as before", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const options = yield* makeOptions(harness, single, context, {
          gates: gatesByDir({ [worktreeA]: "FAIL old.test.ts > old" })
        })

        const report = yield* implementStoriesFlow(context, options)

        assert.strictEqual(report.stories[0]?.status, "failed")
        assert.isUndefined(report.stories[0]?.inherited)
        const files = yield* memoryFilesOf(options)
        assert.isUndefined(files[`${options.stateDir}/gates/baselines.json`])
      })
    )
  })

  it.effect("fail-fast stops the epic with a typed StoryFailed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ redGates: ["/repo/.llm4ts/worktrees/a"] })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context, {
        failFast: true,
        concurrency: 1
      })
      const error = yield* Effect.flip(implementStoriesFlow(context, options))
      assert.strictEqual(error._tag, "StoryFailed")
      assert.include(error.message, "story 'a' failed")
    })
  )

  it.effect("a merge conflict fails the story typed and never reaches the epic gates", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ conflicting: new Set(["story/diamond/b"]) })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context)
      const report = yield* implementStoriesFlow(context, options)
      const b = report.stories.find((outcome) => outcome.id === "b")
      assert.strictEqual(b?.status, "failed")
      assert.include(b?.reason ?? "", "conflicted: src/App.tsx")
      assert.strictEqual(report.stories.find((outcome) => outcome.id === "d")?.status, "waiting")
    })
  )

  it.effect("red epic gates after a merge roll the merge back and fail the story", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        mergeRevisions: 0,
        gates: (workDir) =>
          workDir === "/repo"
            ? Effect.map(Ref.get(harness.log), (log) =>
                log.includes("merge:story/diamond/a") && !log.includes("rollback:checkpoint")
                  ? red("epic typecheck")
                  : clean
              )
            : Effect.succeed(clean)
      })
      const report = yield* implementStoriesFlow(context, options)
      const a = report.stories.find((outcome) => outcome.id === "a")
      assert.strictEqual(a?.status, "failed")
      assert.include(a?.reason ?? "", "epic gates failed after merging; merge undone")
      const log = yield* Ref.get(harness.log)
      assert.include(log, "rollback:checkpoint")
      // b merged fine afterwards: the epic head was restored.
      assert.strictEqual(report.stories.find((outcome) => outcome.id === "b")?.status, "done")
    })
  )

  it.effect(
    "red epic gates after a merge send the story back once: it catches up, revises, merges",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const options = yield* makeOptions(harness, diamond, context, {
          concurrency: 1,
          // The epic head is red after a's first merge only.
          gates: (workDir) =>
            workDir === "/repo"
              ? Effect.map(Ref.get(harness.log), (log) =>
                  log.filter((line) => line === "merge:story/diamond/a").length === 1 &&
                  !log.includes("rollback:checkpoint")
                    ? red("FAIL box.test.tsx > keeps the attribute")
                    : clean
                )
              : Effect.succeed(clean)
        })
        const report = yield* implementStoriesFlow(context, options)
        const a = report.stories.find((outcome) => outcome.id === "a")
        assert.strictEqual(a?.status, "done")
        const log = yield* Ref.get(harness.log)
        assert.include(log, "rollback:checkpoint")
        assert.include(
          log,
          "commit:/repo/.llm4ts/worktrees/a:a: Revision 1: make the epic gates green after merging"
        )
        assert.strictEqual(log.filter((line) => line === "merge:story/diamond/a").length, 2)
        const plan = yield* options.files.read(`${options.stateDir}/stories/a.plan.md`)
        assert.include(plan ?? "", "box.test.tsx")
        const findings = yield* options.files.read(`${options.stateDir}/stories/a.findings.md`)
        assert.include(findings ?? "", "epic gates after merging — red, merge undone; revising")
      })
  )

  it.effect("a story still red after its merge revisions fails, saying how many it had", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, single, context, {
        mergeRevisions: 2,
        gates: (workDir) =>
          Effect.map(Ref.get(harness.log), (log) =>
            workDir === "/repo" && log.includes("merge:story/single/a")
              ? red("FAIL box.test.tsx > keeps the attribute")
              : clean
          )
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "failed")
      assert.include(
        report.stories[0]?.reason ?? "",
        "epic gates failed after merging (after 2 merge revisions); merge undone"
      )
      const log = yield* Ref.get(harness.log)
      assert.strictEqual(log.filter((line) => line === "merge:story/single/a").length, 3)
    })
  )

  it.effect("a perimeter violation fails the story before it merges", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        changedFor: (item) =>
          item.id === "a"
            ? ["src/features/a/index.ts", "src/kit/components.tsx"]
            : [`src/features/${item.id}/x.ts`]
      })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context)
      const report = yield* implementStoriesFlow(context, options)
      const a = report.stories.find((outcome) => outcome.id === "a")
      assert.strictEqual(a?.status, "failed")
      assert.include(a?.reason ?? "", "src/kit/components.tsx (shared read-only")
      const log = yield* Ref.get(harness.log)
      assert.notInclude(log, "merge:story/diamond/a")
    })
  )

  it.effect("BLOCKED_ON from the coder becomes a typed missing dependency", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        blockedOnIn("I cannot continue.\nBLOCKED_ON: src/kit/iban-field.tsx from story iban-field"),
        "src/kit/iban-field.tsx from story iban-field"
      )
      assert.isUndefined(blockedOnIn("done"))
      // A sentinel followed by more work is not a stop.
      assert.isUndefined(
        blockedOnIn("BLOCKED_ON: reference repo\nCarrying on with node_modules instead.\nDone.")
      )
      assert.strictEqual(
        blockedOnIn("Nothing to do.\n\n`BLOCKED_ON: src/kit/x.tsx` \n"),
        "src/kit/x.tsx"
      )
      const harness = yield* makeHarness({
        replyFor: (workDir) =>
          workDir.endsWith("/a")
            ? "BLOCKED_ON: the accounts contract (src/contracts/accounts.ts)"
            : "done"
      })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context)
      const report = yield* implementStoriesFlow(context, options)
      const a = report.stories.find((outcome) => outcome.id === "a")
      assert.strictEqual(a?.status, "failed")
      assert.include(a?.reason ?? "", "blocked on unplanned work: the accounts contract")
    })
  )

  it.effect("task mode: out of revisions, a rescue clears the story (ADR 0054)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const turns = yield* Ref.make(0)
      const rescuer = scriptedCoder(turns, () => "fixed")
      const context = { ...(yield* makeContext(harness)), rescuer }
      const options = yield* makeOptions(harness, single, context, {
        rescue: true,
        judge: () => Effect.map(Ref.get(turns), (n) => (n === 0 ? red("never good enough") : clean))
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      assert.strictEqual(report.stories[0]?.judge, "judge cleared after a rescue (round 3)")
    })
  )

  it.effect("judge feedback gets one revision task, then the story fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const verdicts = yield* Ref.make(0)
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        judge: (item, _diff) =>
          item.id === "a"
            ? Effect.map(
                Ref.getAndUpdate(verdicts, (n) => n + 1),
                (n) => (n === 0 ? red("missing test") : clean)
              )
            : item.id === "b"
              ? Effect.succeed(red("never good enough"))
              : Effect.succeed(clean)
      })
      const report = yield* implementStoriesFlow(context, options)
      const a = report.stories.find((outcome) => outcome.id === "a")
      assert.strictEqual(a?.status, "done")
      assert.strictEqual(a?.judge, "judge cleared (round 2)")
      const b = report.stories.find((outcome) => outcome.id === "b")
      assert.strictEqual(b?.status, "failed")
      assert.include(b?.reason ?? "", "judge not cleared after 1 revision")
      const log = yield* Ref.get(harness.log)
      assert.include(
        log,
        "commit:/repo/.llm4ts/worktrees/a:a: Revision 1: close the judge's findings"
      )
    })
  )

  it.effect(
    "deferring, a judge with only Warnings clears and the findings are kept for later",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const warned = ReviewResult.make({
          issues: [
            ReviewIssue.make({
              severity: "Warning",
              title: "judge[a]: tests scored 1",
              description: "thin"
            })
          ],
          summary: "judge:a"
        })
        const options = yield* makeOptions(harness, diamond, context, {
          concurrency: 1,
          deferNonBlocking: true,
          judge: (item) =>
            Effect.succeed(
              item.id === "a" ? warned : item.id === "b" ? red("missing route") : clean
            )
        })
        const report = yield* implementStoriesFlow(context, options)
        const a = report.stories.find((outcome) => outcome.id === "a")
        assert.strictEqual(a?.status, "done")
        assert.strictEqual(a?.judge, "judge cleared (round 1, 1 finding(s) deferred)")
        // No revision for a Warning: the dependents start from the merged story.
        const log = yield* Ref.get(harness.log)
        assert.notInclude(log, "a: Revision 1")
        const deferred = yield* options.files.read(deferredPath(options.stateDir, "a"))
        assert.include(deferred ?? "", "- [Warning] judge round 1 — judge[a]: tests scored 1: thin")
        // A Critical still blocks, deferring or not.
        const b = report.stories.find((outcome) => outcome.id === "b")
        assert.strictEqual(b?.status, "failed")
        assert.isUndefined(yield* options.files.read(deferredPath(options.stateDir, "b")))
        assert.isUndefined(yield* options.files.read(deferredPath(options.stateDir, "c")))
      })
  )

  it.effect(
    "a rerun reuses the judge's verdict on an unchanged diff and keeps a findings log",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const verdicts = yield* Ref.make(0)
        const options = yield* makeOptions(harness, single, context, {
          judge: () => Ref.update(verdicts, (n) => n + 1).pipe(Effect.as(red("never good enough")))
        })
        const first = yield* implementStoriesFlow(context, options)
        assert.strictEqual(first.stories[0]?.status, "failed")
        // Round 1 red, a revision, round 2 red: two verdicts, both persisted.
        assert.strictEqual(yield* Ref.get(verdicts), 2)
        const findings = yield* options.files.read(
          "/repo/.llm4ts/epics/single/stories/a.findings.md"
        )
        assert.include(findings ?? "", "judge round 1")
        assert.include(findings ?? "", "never good enough")
        assert.include(findings ?? "", "review")

        // The rerun's first round finds the same diff: the stored verdict
        // answers without a model call. The round after its revision asks.
        const second = yield* implementStoriesFlow(context, options)
        assert.strictEqual(second.stories[0]?.status, "failed")
        assert.strictEqual(yield* Ref.get(verdicts), 3)
        const log = yield* options.files.read("/repo/.llm4ts/epics/single/stories/a.findings.md")
        assert.include(log ?? "", "judge round 1 — not cleared")
        assert.include(log ?? "", "reused")
      })
  )

  it.effect("a verdict judged under another bar is never reused (ADR 0045)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const verdicts = yield* Ref.make(0)
      const options = yield* makeOptions(harness, single, context, {
        judge: () => Ref.update(verdicts, (n) => n + 1).pipe(Effect.as(red("tests scored 0")))
      })
      yield* implementStoriesFlow(context, options)
      assert.strictEqual(yield* Ref.get(verdicts), 2)
      // Rerun under --defer-tests: round 1 must ask the judge again.
      const deferring = { ...options, judgeBar: "defer-tests", judge: () => Effect.succeed(clean) }
      const second = yield* implementStoriesFlow(context, deferring)
      assert.strictEqual(second.stories[0]?.status, "done")
      // Cleared at round 1: the stored red verdict did not answer for the new bar.
      assert.include(second.stories[0]?.judge ?? "", "round 1")
    })
  )

  it.effect("times every merge and its wait for the merge lock on the story's lane", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const events = yield* makeCollectingFlowEvents
      const context = { ...(yield* makeContext(harness)), events }
      const lanes: Array<string | undefined> = []
      const options = yield* makeOptions(harness, diamond, context, {
        gates: (_workDir, laneEvents) =>
          Effect.sync(() => {
            lanes.push(laneEvents === undefined ? undefined : "lane")
            return clean
          })
      })
      yield* implementStoriesFlow(context, options)
      const timed = (yield* events.recorded).flatMap((event) =>
        event._tag === "Timed" ? [`${event.lane}:${event.kind}:${event.label}`] : []
      )
      for (const id of ["a", "b", "c", "d"]) {
        assert.include(timed, `${id}:wait:merge lock`)
        assert.include(timed, `${id}:merge:merge`)
      }
      // Every gate run, in a worktree or on the epic after a merge, knows its story.
      assert.isAbove(lanes.length, 0)
      assert.notInclude(lanes, undefined)
    })
  )

  it.effect("gives the coder the code it starts from, and says the gates run after each task", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const anchored = StoryPlan.make({
        ...diamond,
        stories: diamond.stories.map((item) =>
          item.id === "a" ? Story.make({ ...item, readFirst: ["src/features/exemplar"] }) : item
        )
      })
      const memory = yield* makeMemoryPlainFileStore({
        "/repo/.llm4ts/worktrees/a/src/kit/Button.tsx": "export const Button = () => null",
        "/repo/.llm4ts/worktrees/a/src/features/a/index.ts": "export const a = 1",
        "/repo/.llm4ts/worktrees/a/src/features/exemplar/page.tsx":
          "export const Exemplar = () => null"
      })
      const systems: Array<string> = []
      const listed: Readonly<Record<string, ReadonlyArray<string>>> = {
        "src/kit": ["src/kit/Button.tsx"],
        "src/features/a": ["src/features/a/index.ts"],
        "src/features/exemplar": ["src/features/exemplar/page.tsx"]
      }
      const options = yield* makeOptions(harness, anchored, context, {
        concurrency: 1,
        files: memory.store,
        contextFor: (workDir) => {
          const story = storyOf(anchored, workDir)
          return Effect.succeed({
            context: {
              ...context,
              coder: {
                ...coder("done"),
                executeStreamWithHistory: (messages) => {
                  for (const message of messages) {
                    if (message.role === "System") systems.push(message.content)
                  }
                  return Stream.make(LlmChunk.make({ delta: "done", finishReason: "stop" }))
                }
              },
              git: {
                ...worktreeGit(harness, workDir, story),
                listFiles: (paths) =>
                  Effect.succeed(
                    story.id === "a" ? paths.flatMap((path) => listed[path] ?? []) : []
                  )
              },
              workDir
            }
          })
        }
      })
      yield* implementStoriesFlow(context, options)
      const all = systems.join("\n---\n")
      assert.include(all, "Do not run the full test suite")
      assert.include(all, "### src/kit/Button.tsx")
      assert.include(all, "export const Button = () => null")
      assert.include(all, "### src/features/a/index.ts")
      assert.include(all, "Read first — what the planner says to imitate or build on:")
      assert.include(all, "### src/features/exemplar/page.tsx")
      assert.isBelow(
        all.indexOf("### src/features/exemplar/page.tsx"),
        all.indexOf("### src/kit/Button.tsx")
      )
    })
  )

  it.effect("a task's Findings are kept beside the story and shown to the next task", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const memory = yield* makeMemoryPlainFileStore()
      const prompts: Array<string> = []
      const options = yield* makeOptions(harness, single, context, {
        concurrency: 1,
        files: memory.store,
        planTasks: () =>
          Effect.succeed(
            Plan.make({
              epicId: "a",
              tasks: [
                Task.make({ title: "first", description: "do the first thing" }),
                Task.make({ title: "second", description: "do the second thing" })
              ]
            })
          ),
        contextFor: (workDir) => {
          const story = storyOf(single, workDir)
          return Effect.succeed({
            context: {
              ...context,
              coder: {
                ...coder("done"),
                executeStreamWithHistory: (messages) => {
                  const user = messages.filter((message) => message.role === "User").at(-1)
                  if (user !== undefined) prompts.push(user.content)
                  return Stream.make(
                    LlmChunk.make({
                      delta: "did it\n\n## Findings\n- tests live in src/features/a",
                      finishReason: "stop"
                    })
                  )
                }
              },
              git: worktreeGit(harness, workDir, story),
              workDir
            }
          })
        }
      })
      yield* implementStoriesFlow(context, options)
      const notes = yield* memory.store.read("/repo/.llm4ts/epics/single/stories/a.notes.md")
      assert.include(notes ?? "", "### first")
      assert.include(notes ?? "", "- tests live in src/features/a")
      const second = prompts.find((prompt) => prompt.includes("do the second thing"))
      assert.isDefined(second)
      assert.isTrue(second.startsWith("What earlier tasks of this story learned"))
    })
  )

  it.effect("the judge's model calls are timed as the judge's, not as the seat's", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const events = yield* makeCollectingFlowEvents
      const context = { ...(yield* makeContext(harness)), events }
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        judge: (_item, _diff, seats) =>
          // One seat for reviews and verdicts, as without a roster.
          timedSeat(reasoner, seats.context.events, "reasoning")
            .executeStructured("verdict", Schema.String, {})
            .pipe(Effect.as(clean), Effect.orDie)
      })
      yield* implementStoriesFlow(context, options)
      const judged = (yield* events.recorded).flatMap((event) =>
        event._tag === "Timed" && event.kind === "model" ? [event.label] : []
      )
      assert.deepStrictEqual(judged, ["judge", "judge", "judge", "judge"])
    })
  )

  it.effect("a story with no changes whose code is already in place is verified, not merged", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        branchDiff: (story) => (story.id === "a" ? "" : "diff --git a/f b/f\n+work")
      })
      const context = yield* makeContext(harness)
      const asked: Array<string> = []
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        judge: (item, text, _seats, subject) =>
          Effect.sync(() => {
            asked.push(`${item.id}:${subject ?? "diff"}:${text}`)
            return clean
          })
      })
      const report = yield* implementStoriesFlow(context, options)
      const a = report.stories.find((outcome) => outcome.id === "a")
      assert.strictEqual(a?.status, "done")
      assert.strictEqual(a?.judge, "verified already in place (round 1)")
      assert.include(asked, "a:code:owned code of a: src/features/a")
      const log = yield* Ref.get(harness.log)
      assert.notInclude(log, "merge:story/diamond/a")
      assert.include(log, "merge:story/diamond/b")
      // Its dependent ran.
      assert.strictEqual(report.stories.find((outcome) => outcome.id === "c")?.status, "done")
    })
  )

  it.effect("a story with no changes that is not in place gets a revision task, then passes", () =>
    Effect.gen(function* () {
      const revised = (log: ReadonlyArray<string>) =>
        log.some((entry) => entry.includes("/a:a: Revision 1: close the judge's findings"))
      const harness = yield* makeHarness({
        branchDiff: (story, log) =>
          story.id !== "a" || revised(log) ? "diff --git a/f b/f\n+work" : ""
      })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        judge: (item, _text, _seats, subject) =>
          Effect.succeed(item.id === "a" && subject === "code" ? red("route /a is missing") : clean)
      })
      const report = yield* implementStoriesFlow(context, options)
      const a = report.stories.find((outcome) => outcome.id === "a")
      assert.strictEqual(a?.status, "done")
      assert.strictEqual(a?.judge, "judge cleared (round 2)")
      const log = yield* Ref.get(harness.log)
      assert.isTrue(revised(log))
      assert.include(log, "merge:story/diamond/a")
    })
  )

  it.effect("a judge's findings on a story's changes become a revision task", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const verdicts = yield* Ref.make(0)
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        judge: (item) =>
          item.id === "a"
            ? Effect.map(
                Ref.getAndUpdate(verdicts, (n) => n + 1),
                (n) => (n === 0 ? red("missing test") : clean)
              )
            : Effect.succeed(clean)
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(
        report.stories.find((outcome) => outcome.id === "a")?.judge,
        "judge cleared (round 2)"
      )
      const log = yield* Ref.get(harness.log)
      assert.include(
        log,
        "commit:/repo/.llm4ts/worktrees/a:a: Revision 1: close the judge's findings"
      )
      assert.notInclude(log, "commit:/repo/.llm4ts/worktrees/a:a: address judge feedback")
      const plan =
        (yield* memoryFilesOf(options))["/repo/.llm4ts/epics/diamond/stories/a.plan.md"] ?? ""
      assert.include(plan, "[x] Revision 1: close the judge's findings")
      assert.include(plan, "missing test")
    })
  )

  it.effect("a story still short after its revision fails with the judge's findings", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        branchDiff: (story) => (story.id === "a" ? "" : "diff --git a/f b/f\n+work")
      })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        judge: (item) => Effect.succeed(item.id === "a" ? red("route /a is missing") : clean)
      })
      const report = yield* implementStoriesFlow(context, options)
      const a = report.stories.find((outcome) => outcome.id === "a")
      assert.strictEqual(a?.status, "failed")
      assert.include(a?.reason ?? "", "not in place after 1 revision")
      assert.include(a?.reason ?? "", "route /a is missing")
    })
  )

  it.effect("every judge verdict is published on the story's lane with its scores", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const events = yield* makeCollectingFlowEvents
      const context = { ...(yield* makeContext(harness)), events }
      const verdicts = yield* Ref.make(0)
      const scores = (tests: number) => [
        { id: "house-style", score: 2, max: 2 },
        { id: "tests", score: tests, max: 2 }
      ]
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        judge: (item, _diff) =>
          item.id === "a"
            ? Effect.map(
                Ref.getAndUpdate(verdicts, (n) => n + 1),
                (n) =>
                  n === 0
                    ? StoryVerdict.make({ ...red("tests scored 1"), dimensions: scores(1) })
                    : StoryVerdict.make({ ...clean, dimensions: scores(2) })
              )
            : Effect.succeed(clean)
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories.find((outcome) => outcome.id === "a")?.status, "done")
      const judged = (yield* events.recorded).flatMap((event) =>
        event._tag === "StoryJudged" ? [event] : []
      )
      assert.deepStrictEqual(
        judged
          .filter((event) => event.lane === "a")
          .map((event) => [event.round, event.cleared, event.issues, event.dimensions]),
        [
          [1, false, 1, scores(1)],
          [2, true, 0, scores(2)]
        ]
      )
      // A judge that returns a plain review is published too, without scores.
      const c = judged.find((event) => event.lane === "c")
      assert.deepStrictEqual([c?.round, c?.cleared, c?.dimensions], [1, true, []])
    })
  )

  it.effect(
    "a refine round runs as its own plan on the epic branch and leaves the epic's record alone",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const options = yield* makeOptions(harness, diamond, context)
        yield* implementStoriesFlow(context, options)
        const epicRecord = yield* memoryFilesOf(options)
        // Story a owns src/features/a: a follow-up of the round may claim a file under it.
        const round = StoryPlan.make({
          epicId: "diamond",
          epic: "Move the card",
          stories: [
            Story.make({
              id: "r1-move-card",
              title: "Move the card",
              description: "Move the card above the list.",
              dependsOn: [],
              owned: ["src/features/a/Card.tsx"],
              sharedReadOnly: [],
              provides: ["the card sits above the list"]
            })
          ]
        })
        const roundState = `${options.stateDir}/rounds/1`
        const roundOptions = yield* makeOptions(harness, round, context, {
          files: options.files,
          stateDir: roundState,
          board: makeLocalBoardSync(options.files, roundState, "diamond · round 1")
        })
        const report = yield* implementStoriesFlow(context, roundOptions)
        assert.strictEqual(report.epicBranch, "epic/diamond")
        assert.deepStrictEqual(
          report.stories.map((outcome) => [outcome.id, outcome.status, outcome.branch]),
          [["r1-move-card", "done", "story/diamond/r1-move-card"]]
        )
        const log = yield* Ref.get(harness.log)
        assert.include(
          log,
          "worktree-new:story/diamond/r1-move-card@epic/diamond->/repo/.llm4ts/worktrees/r1-move-card"
        )
        assert.include(log, "merge:story/diamond/r1-move-card")
        const after = yield* memoryFilesOf(options)
        for (const [path, contents] of Object.entries(epicRecord)) {
          assert.strictEqual(after[path], contents, path)
        }
        assert.include(after[`${roundState}/stories/r1-move-card.json`] ?? "", '"merged"')
        assert.isDefined(after[`${roundState}/report.md`])
      })
  )

  it.effect("rerun skips merged stories, resumes unchanged ones, recreates changed ones", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context)
      const statePath = (id: string): string => `${options.stateDir}/stories/${id}.json`
      const planned = (id: string): Story => {
        const found = diamond.story(id)
        if (found === undefined) {
          throw new Error(id)
        }
        return found
      }
      // a: merged on a previous run. b: started, same hash → resume. c: hash differs → recreate.
      yield* saveVersioned(
        options.files,
        statePath("a"),
        StoryStateVersion,
        StoryState,
        StoryState.make({
          id: "a",
          hash: storyHash(planned("a")),
          branch: "story/diamond/a",
          worktree: "/repo/.llm4ts/worktrees/a",
          status: "merged"
        })
      )
      yield* saveVersioned(
        options.files,
        statePath("b"),
        StoryStateVersion,
        StoryState,
        StoryState.make({
          id: "b",
          hash: storyHash(planned("b")),
          branch: "story/diamond/b",
          worktree: "/repo/.llm4ts/worktrees/b",
          status: "failed"
        })
      )
      yield* options.files.writeAtomic("/repo/.llm4ts/worktrees/b/.git", "gitdir: elsewhere")
      yield* saveVersioned(
        options.files,
        statePath("c"),
        StoryStateVersion,
        StoryState,
        StoryState.make({
          id: "c",
          hash: "stale",
          branch: "story/diamond/c",
          worktree: "/repo/.llm4ts/worktrees/c",
          status: "failed"
        })
      )
      yield* Ref.set(harness.branches, new Set(["story/diamond/c"]))
      yield* options.files.writeAtomic(
        `${options.stateDir}/stories/c.plan.md`,
        "# Plan: c\n\n## [x] c task\nstale"
      )
      yield* options.files.writeAtomic(
        `${options.stateDir}/stories/c.notes.md`,
        "### old task\n- stale note from the old definition"
      )

      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.count("done"), 4)
      const log = yield* Ref.get(harness.log)
      assert.notInclude(log, "seats:a")
      assert.notInclude(log, "merge:story/diamond/a")
      assert.notInclude(log, "worktree-new:story/diamond/b@epic/diamond->/repo/.llm4ts/worktrees/b")
      assert.notInclude(log, "worktree-existing:story/diamond/b->/repo/.llm4ts/worktrees/b")
      assert.include(log, "seats:b")
      assert.include(log, "worktree-remove:/repo/.llm4ts/worktrees/c:force")
      // The old task checkpoint went with the old branch; the fresh run wrote its own.
      const filesAfter = yield* memoryFilesOf(options)
      const checkpoint = filesAfter[`${options.stateDir}/stories/c.plan.md`] ?? ""
      assert.notInclude(checkpoint, "stale")
      assert.include(checkpoint, "[x] c task")
      // Notes carried between the old definition's tasks go with it too.
      assert.notInclude(filesAfter[`${options.stateDir}/stories/c.notes.md`] ?? "", "stale note")
      assert.include(log, "branch-delete:story/diamond/c")
      assert.include(log, "worktree-new:story/diamond/c@epic/diamond->/repo/.llm4ts/worktrees/c")
      assert.strictEqual(report.stories[0]?.judge, "merged on a previous run")
    })
  )

  it.effect(
    "setup runs in every worktree before its coder, and a failing setup fails the story",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const options = yield* makeOptions(harness, diamond, context, {
          concurrency: 1,
          setup: (workDir) =>
            workDir.endsWith("/b")
              ? Effect.fail(FlowAborted.make({ message: "worktree setup failed (pnpm install)" }))
              : record(harness, `setup:${workDir.split("/").at(-1) ?? ""}`)
        })
        const report = yield* implementStoriesFlow(context, options)
        const log = yield* Ref.get(harness.log)
        // After the seats (the catch-up merge runs in the worktree first),
        // before any coder work is committed.
        assert.isAbove(log.indexOf("setup:a"), log.indexOf("seats:a"))
        assert.isBelow(
          log.indexOf("setup:a"),
          log.indexOf("commit:/repo/.llm4ts/worktrees/a:a: a task")
        )
        const b = report.stories.find((outcome) => outcome.id === "b")
        assert.strictEqual(b?.status, "failed")
        assert.include(b?.reason ?? "", "worktree setup failed")
        assert.isFalse(log.some((entry) => entry.startsWith("commit:/repo/.llm4ts/worktrees/b:")))
        assert.strictEqual(report.stories.find((outcome) => outcome.id === "d")?.status, "waiting")
      })
  )

  it.effect(
    "with the setup agent, a failed setup gets one coder turn and is checked by running again",
    () =>
      Effect.gen(function* () {
        // Story a's setup fails once, then passes; story b's never does.
        const attempts = yield* Ref.make<ReadonlyMap<string, number>>(new Map())
        const setup = (workDir: string) =>
          Effect.gen(function* () {
            const id = workDir.split("/").at(-1) ?? ""
            const seen = (yield* Ref.get(attempts)).get(id) ?? 0
            yield* Ref.update(attempts, (all) => new Map([...all, [id, seen + 1]]))
            if (id === "b" || (id === "a" && seen === 0)) {
              return yield* FlowAborted.make({ message: `ERR_PNPM_NO_OFFLINE_META in ${id}` })
            }
          })
        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const options = yield* makeOptions(harness, diamond, context, {
          concurrency: 1,
          setup,
          setupAgent: true
        })
        const report = yield* implementStoriesFlow(context, options)
        assert.strictEqual(report.stories.find((outcome) => outcome.id === "a")?.status, "done")
        const b = report.stories.find((outcome) => outcome.id === "b")
        assert.strictEqual(b?.status, "failed")
        assert.include(b?.reason ?? "", "setup still fails after the coder's turn")
        assert.include(b?.reason ?? "", "ERR_PNPM_NO_OFFLINE_META in b")
        const seen = yield* Ref.get(attempts)
        assert.strictEqual(seen.get("a"), 2)
        assert.strictEqual(seen.get("b"), 2)

        // Off (the default): the first failure fails the story, no second run.
        yield* Ref.set(attempts, new Map())
        const plain = yield* makeHarness()
        const plainContext = yield* makeContext(plain)
        const off = yield* makeOptions(plain, diamond, plainContext, { concurrency: 1, setup })
        const halted = yield* implementStoriesFlow(plainContext, off)
        assert.strictEqual(halted.stories.find((outcome) => outcome.id === "a")?.status, "failed")
        assert.strictEqual((yield* Ref.get(attempts)).get("a"), 1)
      })
  )

  it("the setup recovery prompt carries the failure and forbids tracked changes", () => {
    const prompt = setupRecoveryPrompt("worktree setup failed (pnpm install --offline): boom")
    assert.include(prompt, "boom")
    assert.include(prompt, "not commit")
  })

  it.effect("a dirty epic checkout fails the run before any branch is touched", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        epicStatus: () => "?? src/features/conto/overview/route.tsx\n?? .llm4ts/epics/x/board.md"
      })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context)
      const error = yield* Effect.flip(implementStoriesFlow(context, options))
      assert.strictEqual(error._tag, "EpicCheckoutDirty")
      assert.include(error.message, "- src/features/conto/overview/route.tsx")
      // The runner's own state is not a stray change.
      assert.notInclude(error.message, "board.md")
      assert.deepStrictEqual(yield* Ref.get(harness.log), [])
    })
  )

  it.effect("a coder dirtying the epic checkout stops the epic; unstarted stories wait", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        // The escape happens while story a runs (its seats exist).
        epicStatus: (log) => (log.includes("seats:a") ? "A  src/features/a/leak.ts" : "")
      })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context, { concurrency: 1 })
      const report = yield* implementStoriesFlow(context, options)
      const a = report.stories.find((outcome) => outcome.id === "a")
      assert.strictEqual(a?.status, "failed")
      assert.include(a?.reason ?? "", "found after story 'a' finished")
      assert.include(a?.reason ?? "", "- src/features/a/leak.ts")
      const b = report.stories.find((outcome) => outcome.id === "b")
      assert.strictEqual(b?.status, "waiting")
      assert.include(b?.reason ?? "", "not started: the epic checkout")
      const log = yield* Ref.get(harness.log)
      assert.notInclude(log, "merge:story/diamond/a")
      assert.notInclude(log, "seats:b")
    })
  )

  it.effect("a story branch behind the epic catches up, taking the epic's side", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context, { concurrency: 1 })
      yield* implementStoriesFlow(context, options)
      const log = yield* Ref.get(harness.log)
      const catchUps = log.filter((entry) =>
        entry.startsWith("catch-up:/repo/.llm4ts/worktrees/c:")
      )
      // Before the coder, and again before the judge.
      assert.deepStrictEqual(catchUps, [
        "catch-up:/repo/.llm4ts/worktrees/c:epic/diamond:theirs",
        "catch-up:/repo/.llm4ts/worktrees/c:epic/diamond:theirs"
      ])
      assert.isBelow(
        log.indexOf("catch-up:/repo/.llm4ts/worktrees/c:epic/diamond:theirs"),
        log.indexOf("commit:/repo/.llm4ts/worktrees/c:c: c task")
      )

      const current = yield* makeHarness({ upToDate: true })
      const quiet = yield* makeContext(current)
      yield* implementStoriesFlow(quiet, yield* makeOptions(current, diamond, quiet))
      assert.isFalse((yield* Ref.get(current.log)).some((entry) => entry.startsWith("catch-up:")))
    })
  )

  it.effect("stray paths the coder leaves are restored from the epic branch before judging", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const restored = yield* Ref.make<ReadonlyArray<string>>([])
      const judged = yield* Ref.make<ReadonlyArray<string>>([])
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        judge: (item, _diff) =>
          Ref.update(judged, (ids) => [...ids, item.id]).pipe(Effect.as(clean)),
        contextFor: (workDir) =>
          Effect.gen(function* () {
            const story = storyOf(diamond, workDir)
            yield* record(harness, `seats:${story.id}`)
            const base = worktreeGit(harness, workDir, story)
            const seats: StorySeats = {
              context: {
                ...context,
                coder: coder("done"),
                git: {
                  ...base,
                  // a's task commit carried src/App.tsx along; nobody reverts it.
                  changedFilesVsBase: () =>
                    Effect.gen(function* () {
                      const log = yield* Ref.get(harness.log)
                      const back = yield* Ref.get(restored)
                      const committed = log.includes("commit:/repo/.llm4ts/worktrees/a:a: a task")
                      return story.id === "a" && committed && !back.includes("src/App.tsx")
                        ? ["src/features/a/index.ts", "src/App.tsx"]
                        : [`src/features/${story.id}/index.ts`]
                    }),
                  restorePaths: (source, paths) =>
                    Ref.update(restored, (all) => [...all, ...paths]).pipe(
                      Effect.andThen(record(harness, `restore:${source}:${paths.join(",")}`))
                    )
                },
                workDir
              }
            }
            return seats
          })
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories.find((outcome) => outcome.id === "a")?.status, "done")
      const log = yield* Ref.get(harness.log)
      assert.include(log, "restore:epic/diamond:src/App.tsx")
      assert.include(
        log,
        "commit:/repo/.llm4ts/worktrees/a:a: put paths outside the perimeter back"
      )
      assert.isBelow(
        log.indexOf("restore:epic/diamond:src/App.tsx"),
        log.indexOf("merge:story/diamond/a")
      )
      assert.include(yield* Ref.get(judged), "a")
    })
  )

  it.effect("planned tasks naming another story's paths are re-planned, then dropped", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        planTasks: (_seats, item, prompt) =>
          Ref.update(prompts, (all) => [...all, prompt]).pipe(
            Effect.as(
              Plan.make({
                epicId: item.id,
                tasks: [
                  Task.make({ title: `${item.id} task`, description: item.description }),
                  ...(item.id === "a"
                    ? [
                        Task.make({
                          title: "Register a in the shell",
                          description: "Add the route to src/features/d/index.ts."
                        })
                      ]
                    : [])
                ]
              })
            )
          )
      })
      yield* implementStoriesFlow(context, options)
      const asked = yield* Ref.get(prompts)
      // a planned twice (the second time told why), every other story once.
      assert.strictEqual(asked.length, 5)
      assert.include(asked[1] ?? "", "named paths outside this story's owned paths")
      assert.include(asked[1] ?? "", "src/features/d/index.ts")
      const files = yield* memoryFilesOf(options)
      const checkpoint = files[`${options.stateDir}/stories/a.plan.md`] ?? ""
      assert.include(checkpoint, "a task")
      assert.notInclude(checkpoint, "Register a in the shell")
    })
  )

  it.effect("a BLOCKED_ON the plan refutes sends the coder back once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const turns = yield* Ref.make(0)
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        contextFor: (workDir) =>
          Effect.gen(function* () {
            const story = storyOf(diamond, workDir)
            const seats: StorySeats = {
              context: {
                ...context,
                // c depends on a, whose code is already merged: the claim is wrong.
                coder:
                  story.id === "c"
                    ? scriptedCoder(turns, (turn, prompt) => {
                        Effect.runSync(Ref.update(heard, (all) => [...all, prompt]))
                        return turn === 1
                          ? "I need a.\nBLOCKED_ON: src/features/a/index.ts"
                          : "done"
                      })
                    : coder("done"),
                git: worktreeGit(harness, workDir, story),
                workDir
              }
            }
            return seats
          })
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories.find((outcome) => outcome.id === "c")?.status, "done")
      const told = (yield* Ref.get(heard)).find((prompt) => prompt.includes("was checked against"))
      assert.include(
        told ?? "",
        "belongs to story 'a', merged into the epic branch before you started"
      )
      assert.include(
        yield* Ref.get(harness.log),
        "commit:/repo/.llm4ts/worktrees/c:c: continue after a rejected BLOCKED_ON"
      )
    })
  )

  it.effect("a BLOCKED_ON the plan cannot settle goes to the verifier", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const turns = yield* Ref.make(0)
      const options = yield* makeOptions(harness, diamond, context, {
        concurrency: 1,
        verifyBlocked: (item, need) =>
          Effect.succeed(
            item.id === "a"
              ? BlockedVerdict.make({ real: false, reason: `${need} is invented` })
              : BlockedVerdict.make({ real: true, reason: "genuinely missing" })
          ),
        contextFor: (workDir) =>
          Effect.gen(function* () {
            const story = storyOf(diamond, workDir)
            const seats: StorySeats = {
              context: {
                ...context,
                coder:
                  story.id === "a"
                    ? scriptedCoder(turns, (turn) =>
                        turn === 1 ? "BLOCKED_ON: src/features/conta/ContoScreen.tsx" : "done"
                      )
                    : story.id === "b"
                      ? coder("BLOCKED_ON: src/features/elsewhere/thing.ts")
                      : coder("done"),
                git: worktreeGit(harness, workDir, story),
                workDir
              }
            }
            return seats
          })
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories.find((outcome) => outcome.id === "a")?.status, "done")
      const b = report.stories.find((outcome) => outcome.id === "b")
      assert.strictEqual(b?.status, "failed")
      assert.include(b?.reason ?? "", "blocked on unplanned work: src/features/elsewhere/thing.ts")
    })
  )

  it.effect(
    "an outage waits for the engine and retries the story once; without a wait, it stops",
    () =>
      Effect.gen(function* () {
        const outage = "pi error: 503: engine is recovering; retry shortly"
        const setups = yield* Ref.make(0)
        const flakySetup = (workDir: string) =>
          workDir.endsWith("/a")
            ? Effect.flatMap(
                Ref.getAndUpdate(setups, (n) => n + 1),
                (n) => (n === 0 ? Effect.fail(FlowAborted.make({ message: outage })) : Effect.void)
              )
            : Effect.void

        const harness = yield* makeHarness()
        const context = yield* makeContext(harness)
        const waited = yield* Ref.make<ReadonlyArray<string>>([])
        const options = yield* makeOptions(harness, diamond, context, {
          concurrency: 1,
          setup: flakySetup,
          awaitRecovery: (reason) => Ref.update(waited, (all) => [...all, reason])
        })
        const report = yield* implementStoriesFlow(context, options)
        assert.strictEqual(report.count("done"), 4)
        assert.deepStrictEqual(yield* Ref.get(waited), [outage])

        yield* Ref.set(setups, 0)
        const stopped = yield* makeHarness()
        const stoppedContext = yield* makeContext(stopped)
        const noWait = yield* makeOptions(stopped, diamond, stoppedContext, {
          concurrency: 1,
          setup: flakySetup
        })
        const halted = yield* implementStoriesFlow(stoppedContext, noWait)
        assert.strictEqual(halted.stories.find((outcome) => outcome.id === "a")?.status, "failed")
        const b = halted.stories.find((outcome) => outcome.id === "b")
        assert.strictEqual(b?.status, "waiting")
        assert.include(b?.reason ?? "", "not started: the serving engine is down")
        assert.notInclude(yield* Ref.get(stopped.log), "seats:b")
      })
  )

  it.effect("a resumed worktree under an older root moves to the current one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, diamond, context)
      const a = diamond.story("a")
      if (a === undefined) {
        throw new Error("a")
      }
      yield* saveVersioned(
        options.files,
        `${options.stateDir}/stories/a.json`,
        StoryStateVersion,
        StoryState,
        StoryState.make({
          id: "a",
          hash: storyHash(a),
          branch: "story/diamond/a",
          worktree: "/old/worktrees/a",
          status: "failed"
        })
      )
      yield* options.files.writeAtomic("/old/worktrees/a/.git", "gitdir: elsewhere")
      yield* implementStoriesFlow(context, options)
      const log = yield* Ref.get(harness.log)
      assert.include(log, "worktree-move:/old/worktrees/a->/repo/.llm4ts/worktrees/a")
      const files = yield* memoryFilesOf(options)
      assert.include(files[`${options.stateDir}/stories/a.json`] ?? "", "/repo/.llm4ts/worktrees/a")
    })
  )

  it("the plan settles a BLOCKED_ON on an own, earlier, or later story's path", () => {
    const c = diamond.story("c")
    if (c === undefined) {
      throw new Error("c")
    }
    assert.include(blockedRebuttal(diamond, c, "src/features/c/x.ts") ?? "", "your own owned paths")
    assert.include(
      blockedRebuttal(diamond, c, "the export in src/features/a/index.ts") ?? "",
      "merged into the epic branch before you started"
    )
    assert.include(blockedRebuttal(diamond, c, "wiring in src/features/d") ?? "", "runs AFTER you")
    // A parallel story's path, or nobody's: the plan cannot tell.
    assert.isUndefined(blockedRebuttal(diamond, c, "src/features/b/x.ts"))
    assert.isUndefined(blockedRebuttal(diamond, c, "src/features/conta/ContoScreen.tsx"))
  })

  it("the rules name the working directory, the epic checkout, and every other story", () => {
    const c = diamond.story("c")
    if (c === undefined) {
      throw new Error("c")
    }
    const rules = perimeterRules(c, {
      plan: diamond,
      worktree: "/repo.worktrees/diamond/c",
      epicCheckout: "/repo"
    })
    assert.include(rules, "Your working directory is /repo.worktrees/diamond/c")
    assert.include(rules, "above all not /repo, the epic")
    assert.include(rules, "src/features/a — story a: merged into the epic before you started")
    assert.include(rules, "src/features/d — story d: built AFTER you")
    assert.include(rules, "src/features/b — story b: built at the same time")
    assert.notInclude(perimeterRules(c), "working directory")
  })

  it.effect("an invalid plan fails typed before any branch is touched", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const bad = StoryPlan.make({
        epicId: "bad",
        epic: "bad",
        stories: [story("a", ["b"]), story("b", ["a"])]
      })
      const options = yield* makeOptions(harness, bad, context)
      const error = yield* Effect.flip(implementStoriesFlow(context, options))
      assert.strictEqual(error._tag, "StoryPlanInvalid")
      assert.deepStrictEqual(yield* Ref.get(harness.log), [])
    })
  )
})

describe("story prompts carry the acceptance criteria", () => {
  const specified = Story.make({
    ...story("a"),
    acceptance: ["GET /a answers 200", "a test beside the feature covers the list"]
  })

  it("storyPrompt ends with a numbered Done when list", () => {
    const prompt = storyPrompt(specified)
    assert.include(prompt, "Done when (each must hold, observably):")
    assert.include(prompt, "1. GET /a answers 200")
    assert.include(prompt, "2. a test beside the feature covers the list")
    assert.notInclude(storyPrompt(story("b")), "Done when")
  })

  it("storyTaskPlanInstructions ask every task to name the criteria it satisfies", () => {
    const instructions = storyTaskPlanInstructions(specified)
    assert.include(instructions, "1. GET /a answers 200")
    assert.include(instructions, "Satisfies: <n>")
    assert.notInclude(storyTaskPlanInstructions(story("b")), "Satisfies:")
  })

  it("storyTaskPlanInstructions ask every task what it depends on and what it owns (ADR 0034)", () => {
    const instructions = storyTaskPlanInstructions(story("b"))
    assert.include(instructions, "Depends on: <n, …>")
    assert.include(instructions, "Depends on: none")
    assert.include(instructions, "Owns: <paths>")
  })

  it("redTestsNote names the frozen tests the tasks make pass (ADR 0053)", () => {
    const note = redTestsNote(["src/a/a.test.ts"]).join("\n")
    assert.include(note, "src/a/a.test.ts")
    assert.include(note, "make them pass by writing production code")
    assert.include(note, "Do not plan a task that")
    assert.deepStrictEqual(redTestsNote([]), [])
  })
})

describe("startingCodeOf", () => {
  it.effect("a broad anchor cannot starve the story's own files of the budget", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const anchored = Story.make({ ...story("a"), readFirst: ["src/exemplar"] })
      const exemplar = Array.from({ length: 10 }, (_, index) => `src/exemplar/part${index}.ts`)
      const memory = yield* makeMemoryPlainFileStore({
        ...Object.fromEntries(
          exemplar.map((path) => [`/repo/.llm4ts/worktrees/a/${path}`, "x".repeat(8_000)])
        ),
        "/repo/.llm4ts/worktrees/a/src/features/a/index.ts": "export const a = 1"
      })
      const listed: Readonly<Record<string, ReadonlyArray<string>>> = {
        "src/exemplar": exemplar,
        "src/features/a": ["src/features/a/index.ts"]
      }
      const git = {
        ...worktreeGit(harness, "/repo/.llm4ts/worktrees/a", anchored),
        listFiles: (paths: ReadonlyArray<string>) =>
          Effect.succeed(paths.flatMap((path) => listed[path] ?? []))
      }
      const text = yield* startingCodeOf(
        anchored,
        git,
        memory.store,
        "/repo/.llm4ts/worktrees/a",
        40_000
      )
      assert.include(text ?? "", "### src/exemplar/part0.ts")
      assert.include(text ?? "", "### src/features/a/index.ts")
      assert.include(text ?? "", "export const a = 1")
    })
  )
})

describe("story spans", () => {
  it.effect(
    "each story is its own AGENT trace carrying story, epic and session; the judge round is an EVALUATOR with scores",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const context: FlowContextShape = {
          ...(yield* makeContext(harness)),
          trace: { runId: "run-7", path: "/repo/.llm4ts/trace.jsonl" }
        }
        const { tracer, spans } = recordingTracer()
        const options = yield* makeOptions(harness, single, context, {
          concurrency: 1,
          judge: () =>
            Effect.succeed(
              StoryVerdict.make({
                issues: [],
                summary: "judge:a",
                dimensions: [
                  { id: "provides", score: 2, max: 2 },
                  { id: "tests", score: 1, max: 2 }
                ]
              })
            )
        })
        yield* implementStoriesFlow(context, options).pipe(Effect.withTracer(tracer))
        const story = spans().find((span) => span.name === "story a")
        assert.deepStrictEqual(
          [
            story?.attributes[kindAttribute],
            story?.root,
            story?.attributes[attr.story],
            story?.attributes[attr.epic],
            story?.attributes[attr.session]
          ],
          ["AGENT", true, "a", "single", "run-7"]
        )
        const task = spans().find(
          (span) => span.parentName === "story a" && span.attributes[kindAttribute] === "CHAIN"
        )
        assert.strictEqual(task?.attributes[attr.story], "a")
        const judge = spans().find((span) => span.attributes[kindAttribute] === "EVALUATOR")
        assert.strictEqual(judge?.name, "story a: judge 1")
        assert.strictEqual(judge?.attributes["llm4ts.judge.provides"], 2)
        assert.strictEqual(judge?.attributes["llm4ts.judge.tests"], 1)
        assert.strictEqual(judge?.attributes["llm4ts.judge.cleared"], true)
      })
  )
})

describe("Stories executor under a roster", () => {
  // Four stories nothing orders: the roster alone bounds how many run.
  const wide = StoryPlan.make({
    epicId: "wide",
    epic: "Four independent stories.",
    stories: [story("a"), story("b"), story("c"), story("d")]
  })

  /** A roster view whose coder capacity the test sets; no slot is ever free this instant. */
  const rosterView = (capacity: Ref.Ref<number>, grown: Deferred.Deferred<void>): RosterView => ({
    forRole: () => cleanReviewer,
    available: () => Effect.succeed(0),
    slots: () => 6,
    capacity: () => Ref.get(capacity),
    capacityChanged: (_role, from) =>
      Effect.gen(function* () {
        const now = yield* Ref.get(capacity)
        if (now !== from) {
          return now
        }
        yield* Deferred.await(grown)
        return yield* Ref.get(capacity)
      }),
    executor: Effect.succeed(undefined),
    history: Effect.succeed([])
  })

  const activeCount = (options: StoriesOptions): Effect.Effect<number, FlowError> =>
    Effect.map(
      statusOf(options),
      (status) => [...status.values()].filter((value) => value === "active").length
    )

  it.effect(
    "starts as many stories as the round has coder slots, though calls hold them this instant",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const latches = new Map(
            yield* Effect.forEach(["a", "b", "c", "d"], (id) =>
              Effect.map(Deferred.make<void>(), (latch) => [id, latch] as const)
            )
          )
          const harness = yield* makeHarness({ latches })
          const capacity = yield* Ref.make(3)
          const roster = rosterView(capacity, yield* Deferred.make<void>())
          const context = { ...(yield* makeContext(harness)), roster }
          const options = yield* makeOptions(harness, wide, context, { concurrency: 6 })
          const fiber = yield* Effect.forkScoped(implementStoriesFlow(context, options))

          yield* settle(
            Effect.map(activeCount(options), (count) => count === 3),
            "three stories active"
          )
          assert.strictEqual((yield* statusOf(options)).get("d"), "planned")

          yield* Effect.forEach([...latches.values()], (latch) =>
            Deferred.succeed(latch, undefined)
          )
          const report = yield* Fiber.join(fiber)
          assert.isTrue(report.stories.every((outcome) => outcome.status === "done"))
        })
      )
  )

  it.effect(
    "a story waiting for coder capacity starts when the round grows, not when one ends",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const latches = new Map(
            yield* Effect.forEach(["a", "b", "c", "d"], (id) =>
              Effect.map(Deferred.make<void>(), (latch) => [id, latch] as const)
            )
          )
          const harness = yield* makeHarness({ latches })
          const capacity = yield* Ref.make(1)
          const grown = yield* Deferred.make<void>()
          const context = { ...(yield* makeContext(harness)), roster: rosterView(capacity, grown) }
          const options = yield* makeOptions(harness, wide, context, { concurrency: 6 })
          const fiber = yield* Effect.forkScoped(implementStoriesFlow(context, options))

          yield* settle(
            Effect.map(activeCount(options), (count) => count === 1),
            "one story active"
          )
          // An executor comes back while story a still runs.
          yield* Ref.set(capacity, 4)
          yield* Deferred.succeed(grown, undefined)
          yield* settle(
            Effect.map(activeCount(options), (count) => count === 4),
            "four stories active"
          )

          yield* Effect.forEach([...latches.values()], (latch) =>
            Deferred.succeed(latch, undefined)
          )
          const report = yield* Fiber.join(fiber)
          assert.isTrue(report.stories.every((outcome) => outcome.status === "done"))
        })
      )
  )
})

describe("Stories executor feedback", () => {
  it("says why fewer stories run than the cap allows, and nothing when none waits", () => {
    assert.isUndefined(
      launchSummary({ epicId: "e", running: 3, concurrency: 6, readyWaiting: 0, blocked: [] })
    )
    assert.strictEqual(
      launchSummary({
        epicId: "e",
        running: 1,
        concurrency: 6,
        capacity: 7,
        readyWaiting: 0,
        blocked: [
          { id: "b", on: ["a"] },
          { id: "c", on: ["a", "b"] },
          { id: "d", on: ["c"] },
          { id: "e", on: ["d"] }
        ]
      }),
      "epic e: 1 running (concurrency 6, 7 coder slot(s)) · 4 waiting on dependencies: b ← a; c ← a, b; d ← c (+1 more)"
    )
    assert.strictEqual(
      launchSummary({ epicId: "e", running: 2, concurrency: 6, readyWaiting: 3, blocked: [] }),
      "epic e: 2 running (concurrency 6) · 3 ready, waiting for a coder slot"
    )
  })

  it.effect(
    "a chained plan says what waits on what, once per change, and the lane names its first steps",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const events = yield* makeCollectingFlowEvents
        const context = { ...(yield* makeContext(harness)), events }
        const options = yield* makeOptions(harness, diamond, context, {
          concurrency: 6,
          gateCommands: [["pnpm", "test"]]
        })
        yield* implementStoriesFlow(context, options)
        const recorded = yield* events.recorded
        const said = recorded.flatMap((event) =>
          event._tag === "Info" && event.message.startsWith("epic diamond: ") ? [event.message] : []
        )
        assert.deepStrictEqual(said, [
          "epic diamond: 2 running (concurrency 6) · 2 waiting on dependencies: c ← a; d ← b, c",
          "epic diamond: 2 running (concurrency 6) · 1 waiting on dependencies: d ← b, c",
          "epic diamond: 1 running (concurrency 6) · 1 waiting on dependencies: d ← c"
        ])
        const stages = recorded.flatMap((event) =>
          event._tag === "StageStarted" && event.lane === "a" ? [event.stage] : []
        )
        assert.includeMembers(stages, ["story a: baseline gates", "story a: plan tasks"])
      })
  )
})

describe("Stories executor with tasks aside (ADR 0034)", () => {
  const fanTasks = (story: Story): Plan =>
    Plan.make({
      epicId: story.id,
      tasks: [
        Task.make({ title: "route", description: "Add the route." }),
        Task.make({
          title: "cookie",
          description: `Wire the cookie. Depends on: 1. Owns: ${story.owned[0] ?? ""}/cookie.ts`
        }),
        Task.make({
          title: "docs",
          description: `Write the docs. Depends on: 1. Owns: ${story.owned[0] ?? ""}/docs.md`
        })
      ]
    })

  /** contextFor that serves a story worktree as before and a task worktree beside it. */
  const asideOptions = (
    harness: Harness,
    context: FlowContextShape,
    free: boolean,
    taskConcurrency = 2
  ) =>
    Effect.gen(function* () {
      const base = yield* makeOptions(harness, single, context, {
        planTasks: (_seats, item) => Effect.succeed(fanTasks(item)),
        taskConcurrency
      })
      const options: StoriesOptions = {
        ...base,
        contextFor: (workDir, contextOptions) => {
          const task = /\.task-(\d+)$/u.exec(workDir)
          if (task === null) {
            return base.contextFor(workDir, contextOptions)
          }
          return Effect.gen(function* () {
            yield* record(harness, `seats-aside:${workDir}:${contextOptions?.ifFree === true}`)
            if (!free) {
              return yield* RosterExhausted.make({ role: "coder", reasons: ["none free"] })
            }
            // The coder's lease ends with this scope.
            yield* Effect.addFinalizer(() => record(harness, `seats-aside-closed:${workDir}`))
            const seats: StorySeats = {
              context: {
                ...context,
                coder: coder("done"),
                git: {
                  ...worktreeGit(harness, workDir, single.stories[0] ?? story("a")),
                  changedFilesVsBase: () => Effect.succeed(["src/features/a/docs.md"])
                },
                workDir
              },
              totals: Effect.succeed(TokenUsage.make({ prompt: 1, completion: 1, total: 2 }))
            }
            return seats
          })
        }
      }
      memories.set(options, memoryFilesOf(base))
      return options
    })

  it.effect("runs a ready task in its own worktree on a free coder and merges it in", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* asideOptions(harness, context, true)
      const report = yield* implementStoriesFlow(context, options)
      assert.deepStrictEqual(
        report.stories.map((outcome) => [outcome.id, outcome.status]),
        [["a", "done"]]
      )
      const log = yield* Ref.get(harness.log)
      const where = "/repo/.llm4ts/worktrees/a.task-3"
      assert.include(log, `worktree-new:story/single/a--task-3@story/single/a->${where}`)
      assert.include(log, `seats-aside:${where}:true`)
      assert.include(log, `commit:${where}:a: docs`)
      assert.include(log, "catch-up:/repo/.llm4ts/worktrees/a:story/single/a--task-3:plain")
      // The aside coder's slot is free before the merge waits for the story's coder.
      assert.isBelow(
        log.indexOf(`seats-aside-closed:${where}`),
        log.indexOf("catch-up:/repo/.llm4ts/worktrees/a:story/single/a--task-3:plain")
      )
      assert.isAtLeast(log.indexOf(`seats-aside-closed:${where}`), 0)
      assert.include(log, `worktree-remove:${where}:force`)
      assert.include(log, "branch-delete:story/single/a--task-3")
      assert.notInclude(log, "commit:/repo/.llm4ts/worktrees/a:a: docs")
      const planText =
        (yield* memoryFilesOf(options))["/repo/.llm4ts/epics/single/stories/a.plan.md"] ?? ""
      assert.include(planText, "## [x] docs")
    })
  )

  it.effect("gives the task to the held coder when no coder is free", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* asideOptions(harness, context, false)
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      const log = yield* Ref.get(harness.log)
      assert.include(log, "commit:/repo/.llm4ts/worktrees/a:a: docs")
      assert.include(log, "worktree-remove:/repo/.llm4ts/worktrees/a.task-3:force")
    })
  )

  it.effect("holds one coder only at a task concurrency of 1", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* asideOptions(harness, context, true, 1)
      yield* implementStoriesFlow(context, options)
      const log = yield* Ref.get(harness.log)
      assert.isFalse(log.some((line) => line.includes(".task-")))
      assert.include(log, "commit:/repo/.llm4ts/worktrees/a:a: docs")
    })
  )
})

describe("Stories executor with tasks aside: conflicts and red merges (ADR 0034)", () => {
  const fanTasks = (story: Story): Plan =>
    Plan.make({
      epicId: story.id,
      tasks: [
        Task.make({ title: "route", description: "Add the route." }),
        Task.make({
          title: "cookie",
          description: `Wire the cookie. Depends on: 1. Owns: ${story.owned[0] ?? ""}/cookie.ts`
        }),
        Task.make({
          title: "docs",
          // The fake coder changes index.ts wherever it runs.
          description: `Write the docs. Depends on: 1. Owns: ${story.owned[0] ?? ""}/index.ts`
        })
      ]
    })

  const withAside = (
    harness: Harness,
    context: FlowContextShape,
    overrides: Partial<StoriesOptions>,
    storyMerge?: (branch: string) => Effect.Effect<void, FlowError>
  ) =>
    Effect.gen(function* () {
      const base = yield* makeOptions(harness, single, context, {
        planTasks: (_seats, item) => Effect.succeed(fanTasks(item)),
        taskConcurrency: 2,
        ...overrides
      })
      const options: StoriesOptions = {
        ...base,
        contextFor: (workDir, contextOptions) =>
          /\.task-\d+$/u.test(workDir)
            ? Effect.succeed({
                context: {
                  ...context,
                  coder: coder("done"),
                  git: worktreeGit(harness, workDir, single.stories[0] ?? story("a")),
                  workDir
                },
                totals: Effect.succeed(TokenUsage.make({ prompt: 1, completion: 1, total: 2 }))
              })
            : Effect.map(base.contextFor(workDir, contextOptions), (seats) =>
                storyMerge === undefined
                  ? seats
                  : {
                      ...seats,
                      context: {
                        ...seats.context,
                        git: {
                          ...seats.context.git,
                          merge: (
                            branch: string,
                            message: string,
                            mergeOptions?: { readonly preferIncoming?: boolean }
                          ) =>
                            branch.includes("--task-")
                              ? storyMerge(branch)
                              : seats.context.git.merge(branch, message, mergeOptions)
                        }
                      }
                    }
              )
      }
      memories.set(options, memoryFilesOf(base))
      return options
    })

  it.effect("by default every task runs in the story worktree (ADR 0034 amendment)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const base = yield* makeOptions(harness, single, context, {
        planTasks: (_seats, item) => Effect.succeed(fanTasks(item))
      })
      const report = yield* implementStoriesFlow(context, base)
      assert.strictEqual(report.stories[0]?.status, "done")
      const log = yield* Ref.get(harness.log)
      assert.isFalse(log.some((line) => line.includes(".task-")))
      assert.deepStrictEqual(
        log.filter((line) => line.startsWith("commit:/repo/.llm4ts/worktrees/a:")).slice(0, 3),
        [
          "commit:/repo/.llm4ts/worktrees/a:a: route",
          "commit:/repo/.llm4ts/worktrees/a:a: cookie",
          "commit:/repo/.llm4ts/worktrees/a:a: docs"
        ]
      )
    })
  )

  it.effect("a task whose merge back conflicts runs at home after the others", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const options = yield* withAside(harness, context, {}, (branch) =>
        Effect.fail(MergeConflict.make({ branch, into: "story/single/a", paths: ["x.ts"] }))
      )
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      const log = yield* Ref.get(harness.log)
      // Task 3 ran aside and conflicted, so the story's coder ran it after task 2.
      assert.include(log, "commit:/repo/.llm4ts/worktrees/a.task-3:a: docs")
      const home = log.filter((line) => line.startsWith("commit:/repo/.llm4ts/worktrees/a:"))
      assert.deepStrictEqual(home.slice(0, 3), [
        "commit:/repo/.llm4ts/worktrees/a:a: route",
        "commit:/repo/.llm4ts/worktrees/a:a: cookie",
        "commit:/repo/.llm4ts/worktrees/a:a: docs"
      ])
    })
  )

  it.effect("story gates red after a task merged in become a revision for the story's coder", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const merged = yield* Ref.make(false)
      const fired = yield* Ref.make(false)
      const options = yield* withAside(
        harness,
        context,
        {
          // Red once, on the story's first gate run after a task merged in.
          gates: (workDir) =>
            Effect.gen(function* () {
              const red =
                workDir === "/repo/.llm4ts/worktrees/a" &&
                (yield* Ref.get(merged)) &&
                !(yield* Ref.getAndSet(fired, true))
              return red
                ? ReviewResult.make({
                    issues: [
                      ReviewIssue.make({
                        severity: "Critical",
                        title: "combined red",
                        description: ""
                      })
                    ]
                  })
                : clean
            })
        },
        () => Ref.set(merged, true)
      )
      const reviseOnCommit = options
      const report = yield* implementStoriesFlow(context, reviseOnCommit)
      assert.strictEqual(report.stories[0]?.status, "done")
      const planText =
        (yield* memoryFilesOf(reviseOnCommit))["/repo/.llm4ts/epics/single/stories/a.plan.md"] ?? ""
      assert.include(
        planText,
        "[x] Revision 1: make the story gates green after merging its parallel tasks"
      )
      assert.include(planText, "combined red")
    })
  )

  it.effect("story review: parallel tasks are reviewed once, after their gates together", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const seat: LlmServiceShape = {
        ...cleanReviewer,
        executeStructuredWithUsage: (prompt, schema, jsonSchema) =>
          Effect.andThen(
            Ref.update(prompts, (all) => [...all, prompt]),
            cleanReviewer.executeStructuredWithUsage(prompt, schema, jsonSchema)
          )
      }
      const harness = yield* makeHarness()
      const base = yield* makeContext(harness)
      const context: FlowContextShape = { ...base, reviewers: [seat] }
      const options = yield* withAside(harness, context, {
        reviewAt: "story",
        reviewers: [
          Reviewer.make({ name: "a", systemPrompt: "LENS:a" }),
          Reviewer.make({ name: "b", systemPrompt: "LENS:b" })
        ]
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      const log = yield* Ref.get(harness.log)
      assert.isTrue(log.some((line) => line.includes(".task-")))
      assert.strictEqual(
        (yield* Ref.get(prompts)).filter((prompt) => prompt.includes("LENS:")).length,
        2
      )
    })
  )
})

describe("Stories executor: test-first red phase (ADR 0042)", () => {
  it("a change to a frozen test is a Critical gate failure; other paths pass", () => {
    const result = frozenTestsGate(
      ["src/features/a/index.ts", "src/features/a/a.test.ts"],
      ["src/features/a/a.test.ts"]
    )
    assert.isFalse(result.isClean)
    assert.deepStrictEqual(
      result.issues.map((issue) => [issue.severity, issue.title]),
      [["Critical", "frozen red test changed: src/features/a/a.test.ts"]]
    )
    assert.isTrue(
      frozenTestsGate(["src/features/a/index.ts"], ["src/features/a/a.test.ts"]).isClean
    )
  })

  it.effect("the judge is told which tests are frozen and not to hold the story to them", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ changedFor: () => ["src/features/a/index.ts"] })
      const context = yield* makeContext(harness)
      const subjects: Array<string> = []
      const options = yield* makeOptions(harness, single, context, {
        redPhase: () => Effect.succeed({ frozen: ["src/features/a/a.test.ts"], parked: [] }),
        judge: (_item, text) =>
          Effect.sync(() => {
            subjects.push(text)
            return clean
          })
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      assert.include(subjects[0] ?? "", "Frozen tests (test-first)")
      assert.include(subjects[0] ?? "", "- src/features/a/a.test.ts")
      assert.include(subjects[0] ?? "", "Do not mark any dimension down for how these")
      assert.deepStrictEqual(frozenTestsLead([]), [])
    })
  )

  it.effect("runs once before the tasks, records the frozen tests, and resume skips it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ changedFor: () => ["src/features/a/index.ts"] })
      const context = yield* makeContext(harness)
      const calls = yield* Ref.make(0)
      const options = yield* makeOptions(harness, single, context, {
        redPhase: (story) =>
          Ref.update(calls, (count) => count + 1).pipe(
            Effect.andThen(record(harness, `red:${story.id}`)),
            Effect.as({
              frozen: ["src/features/a/a.test.ts"],
              parked: ["[a#2] already holds — its tests pass before implementation"]
            })
          )
      })

      const report = yield* implementStoriesFlow(context, options)
      assert.deepStrictEqual(
        report.stories.map((outcome) => outcome.status),
        ["done"]
      )
      const log = yield* Ref.get(harness.log)
      assert.isBelow(
        log.indexOf("red:a"),
        log.indexOf("commit:/repo/.llm4ts/worktrees/a:a: a task")
      )
      const files = yield* memoryFilesOf(options)
      const red = files[redTestsPath(options.stateDir, "a")] ?? ""
      assert.include(red, "src/features/a/a.test.ts")
      assert.include(red, "already holds")

      // The story is merged; a second run of the unchanged plan asks nothing.
      yield* implementStoriesFlow(context, options)
      assert.strictEqual(yield* Ref.get(calls), 1)
    })
  )

  it.effect("a task that changes a frozen test cannot commit: the story fails on its gates", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ changedFor: () => ["src/features/a/a.test.ts"] })
      const context = yield* makeContext(harness)
      const options = yield* makeOptions(harness, single, context, {
        maxRounds: 1,
        redPhase: () => Effect.succeed({ frozen: ["src/features/a/a.test.ts"], parked: [] })
      })

      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "failed")
      assert.include(report.stories[0]?.reason ?? "", "frozen red test changed")
    })
  )
})

describe("Stories executor: story-level review (ADR 0044)", () => {
  const lensOf = (name: string): Reviewer => Reviewer.make({ name, systemPrompt: `LENS:${name}` })

  const finding = (...titles: ReadonlyArray<string>) => ({
    issues: titles.map((title) => ({ severity: "Critical", title })),
    summary: ""
  })

  /** A reviewer seat answering each lens from its own queue (clean when empty); it records every prompt. */
  const lensSeat = (
    answers: Readonly<Record<string, ReadonlyArray<unknown>>>,
    prompts: Ref.Ref<ReadonlyArray<string>>,
    repeatLast = false
  ): LlmServiceShape => {
    const queues = new Map(Object.entries(answers).map(([name, list]) => [name, [...list]]))
    const next = <A, E, RD, RE>(prompt: string, schema: Schema.ConstraintCodec<A, E, RD, RE>) =>
      Ref.update(prompts, (all) => [...all, prompt]).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const name = /LENS:(\w+)/u.exec(prompt)?.[1] ?? ""
            const queue = queues.get(name) ?? []
            const value = repeatLast && queue.length === 1 ? queue[0] : queue.shift()
            return value ?? { issues: [], summary: "clean" }
          })
        ),
        Effect.flatMap((value) => Schema.decodeUnknownEffect(schema)(value).pipe(Effect.orDie))
      )
    return {
      ...cleanReviewer,
      executeStructured: (prompt, schema, _jsonSchema) => next(prompt, schema),
      executeStructuredWithUsage: (prompt, schema, _jsonSchema) =>
        next(prompt, schema).pipe(Effect.map((value) => [value, undefined, undefined] as const))
    }
  }

  const threeTasks = (item: Story): Plan =>
    Plan.make({
      epicId: item.id,
      tasks: [1, 2, 3].map((n) =>
        Task.make({ title: `${item.id} task ${n}`, description: item.description })
      )
    })

  const storyRun = (
    seat: LlmServiceShape,
    overrides: Partial<StoriesOptions>,
    harnessOverrides: Parameters<typeof makeHarness>[0] = {},
    rescuer?: LlmServiceShape
  ) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(harnessOverrides)
      const base = yield* makeContext(harness)
      const context: FlowContextShape = {
        ...base,
        reviewers: [seat],
        ...(rescuer === undefined ? {} : { rescuer })
      }
      const options = yield* makeOptions(harness, single, context, {
        reviewers: [lensOf("a"), lensOf("b")],
        reviewAt: "story",
        ...overrides
      })
      return { harness, context, options }
    })

  it.effect("tasks run no lens, the story is reviewed once", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const { context, options } = yield* storyRun(lensSeat({}, prompts), {
        planTasks: (_seats, item) => Effect.succeed(threeTasks(item))
      })
      const events = yield* makeCollectingFlowEvents
      const report = yield* implementStoriesFlow({ ...context, events }, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      const seen = yield* Ref.get(prompts)
      assert.strictEqual(seen.length, 2)
      assert.isTrue(seen.every((prompt) => prompt.includes("Story a")))
      const stages = (yield* events.recorded).flatMap((event) =>
        event._tag === "StageStarted" ? [event.stage] : []
      )
      assert.include(stages, "story a: review")
    })
  )

  it.effect("task review stays the default", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const harness = yield* makeHarness()
      const base = yield* makeContext(harness)
      const context: FlowContextShape = { ...base, reviewers: [lensSeat({}, prompts)] }
      const options = yield* makeOptions(harness, single, context, {
        reviewers: [lensOf("a"), lensOf("b")],
        planTasks: (_seats, item) => Effect.succeed(threeTasks(item))
      })
      yield* implementStoriesFlow(context, options)
      assert.strictEqual((yield* Ref.get(prompts)).length, 6)
    })
  )

  it.effect("the grouped options are the flat ones, by what each is for", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const flat = yield* makeOptions(harness, single, context, { reviewRounds: 2, failFast: true })
      const grouped = storiesOptions({
        plan: flat.plan,
        files: flat.files,
        stateDir: flat.stateDir,
        board: flat.board,
        workspace: { worktreeRoot: flat.worktreeRoot, contextFor: flat.contextFor },
        checks: { gates: flat.gates },
        review: { reviewRounds: 2 },
        scheduling: { failFast: true }
      })
      assert.strictEqual(grouped.reviewRounds, 2)
      assert.isTrue(grouped.failFast)
      assert.strictEqual(grouped.worktreeRoot, flat.worktreeRoot)
      assert.strictEqual(grouped.gates, flat.gates)
      // No group survives as a field: what the executor takes is the flat form.
      // (The epic-stories smokes run a whole epic through the grouped call.)
      assert.isFalse("workspace" in grouped)
      assert.isFalse("scheduling" in grouped)
    })
  )

  it.effect("the gates and the judge are read from their services when no option names them", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness()
      const context = yield* makeContext(harness)
      const { gates: _gates, ...withoutGates } = yield* makeOptions(harness, single, context)
      const judged = yield* Ref.make(0)
      const gated = yield* Ref.make(0)
      const report = yield* implementStoriesFlow(context, withoutGates).pipe(
        Effect.provide(
          Layer.mergeAll(
            StoryGateRunnerLive(() =>
              Effect.as(
                Ref.update(gated, (n) => n + 1),
                clean
              )
            ),
            StoryJudgeLive(() =>
              Effect.as(
                Ref.update(judged, (n) => n + 1),
                clean
              )
            )
          )
        )
      )
      assert.strictEqual(report.stories[0]?.status, "done")
      assert.isAbove(yield* Ref.get(gated), 0)
      assert.strictEqual(yield* Ref.get(judged), 1)
      assert.include(report.stories[0]?.judge ?? "", "judge cleared")
      // An option of the same name wins over the service.
      const fromOption = yield* Ref.make(0)
      yield* implementStoriesFlow(context, {
        ...(yield* makeOptions(harness, single, context)),
        judge: () =>
          Effect.as(
            Ref.update(fromOption, (n) => n + 1),
            clean
          )
      }).pipe(Effect.provide(StoryJudgeLive(() => Effect.die("the service was asked"))))
      assert.strictEqual(yield* Ref.get(fromOption), 1)
      // No gates at all stops the run before any story starts.
      const refused = yield* Effect.flip(implementStoriesFlow(context, withoutGates))
      assert.strictEqual(refused._tag, "Aborted")
      assert.include(refused.message, "StoryGateRunner")
    })
  )

  describe("the supervisor (ADR 0063)", () => {
    const tasksFor = (title: string) =>
      SupervisorPlan.make({
        diagnosis: "the export is missing",
        tasks: [{ title, description: "Add the export the judge asked for." }],
        advice: "Story b already provides the type: import it."
      })

    it.effect("a failed story gets tasks and advice on its plan and one retry", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const seen: Array<SupervisedFailure> = []
        const supervised = yield* Ref.make(false)
        const { context, options } = yield* storyRun(lensSeat({}, prompts), {
          reviewRounds: 1,
          judge: () =>
            Effect.map(Ref.get(supervised), (done) => (done ? clean : red("export missing")))
        })
        const report = yield* implementStoriesFlow(context, options).pipe(
          Effect.provide(
            StorySupervisorLive({
              onFailure: (failure) =>
                Effect.as(
                  Effect.andThen(
                    Effect.sync(() => seen.push(failure)),
                    Ref.set(supervised, true)
                  ),
                  tasksFor("add the export")
                ),
              onStalledReview: () => Effect.succeed(undefined)
            })
          )
        )
        assert.strictEqual(report.stories[0]?.status, "done")
        assert.strictEqual(seen.length, 1)
        assert.strictEqual(seen[0]?.kind, "judge")
        assert.include(seen[0]?.reason ?? "", "judge not cleared")
        assert.include(seen[0]?.findings ?? "", "export missing")
        assert.deepStrictEqual(
          seen[0]?.epic.map((entry) => entry.id),
          ["a"]
        )
        const tasks = yield* options.files.read("/repo/.llm4ts/epics/single/stories/a.plan.md")
        assert.include(tasks ?? "", "Supervisor 1: add the export")
        assert.include(tasks ?? "", "Story b already provides the type")
        const findings = yield* options.files.read(
          "/repo/.llm4ts/epics/single/stories/a.findings.md"
        )
        assert.include(findings ?? "", "supervisor — the export is missing")
      })
    )

    it.effect("it may release a frozen red test for the retry, which freezes it again", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const frozen = "src/features/a/a.test.ts"
        const seen: Array<SupervisedFailure> = []
        const supervised = yield* Ref.make(false)
        const { context, options } = yield* storyRun(lensSeat({}, prompts), {
          reviewRounds: 1,
          redPhase: () => Effect.succeed({ frozen: [frozen], parked: [] }),
          judge: () =>
            Effect.map(Ref.get(supervised), (done) => (done ? clean : red("the test is a hack")))
        })
        const events = yield* makeCollectingFlowEvents
        const report = yield* implementStoriesFlow({ ...context, events }, options).pipe(
          Effect.provide(
            StorySupervisorLive({
              onFailure: (failure) =>
                Effect.as(
                  Effect.andThen(
                    Effect.sync(() => seen.push(failure)),
                    Ref.set(supervised, true)
                  ),
                  SupervisorPlan.make({
                    diagnosis: "the red test reaches its subject by reflection",
                    tasks: [{ title: "rewrite the test", description: "Import the class." }],
                    advice: "",
                    // A path that is not one of the story's frozen tests is ignored.
                    unfreeze: [frozen, "src/features/b/b.test.ts"]
                  })
                ),
              onStalledReview: () => Effect.succeed(undefined)
            })
          )
        )
        assert.strictEqual(report.stories[0]?.status, "done")
        // It was shown what it could release.
        assert.deepStrictEqual(seen[0]?.frozenTests, [frozen])
        const tasks = yield* options.files.read("/repo/.llm4ts/epics/single/stories/a.plan.md")
        assert.include(tasks ?? "", "The supervisor released these red tests for a rewrite")
        assert.include(tasks ?? "", `- ${frozen}`)
        assert.notInclude(tasks ?? "", "b.test.ts")
        const messages = (yield* events.recorded).flatMap((event) =>
          event._tag === "Info" ? [event.message] : []
        )
        assert.isTrue(
          messages.some((message) =>
            message.includes("the supervisor released 1 frozen red test(s) for a rewrite")
          )
        )
        assert.isTrue(
          messages.some((message) => message.includes("1 released red test(s) frozen again"))
        )
        // Frozen again once the retry's tasks finished: nothing is left released.
        const redFile = yield* options.files.read(redTestsPath(options.stateDir, "a"))
        assert.include(redFile ?? "", frozen)
        assert.notInclude(redFile ?? "", "released")
      })
    )

    it.effect("a story is sent back once: the second failure stands", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const asked = yield* Ref.make(0)
        const { context, options } = yield* storyRun(lensSeat({}, prompts), {
          reviewRounds: 1,
          judge: () => Effect.succeed(red("never good enough"))
        })
        const report = yield* implementStoriesFlow(context, options).pipe(
          Effect.provide(
            StorySupervisorLive({
              onFailure: () =>
                Effect.as(
                  Ref.update(asked, (n) => n + 1),
                  tasksFor("try again")
                ),
              onStalledReview: () => Effect.succeed(undefined)
            })
          )
        )
        assert.strictEqual(report.stories[0]?.status, "failed")
        assert.strictEqual(yield* Ref.get(asked), supervisedRetriesPerStory)
      })
    )

    it.effect("no tasks means no retry, and what a person must decide is on the report", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const judged = yield* Ref.make(0)
        const { context, options } = yield* storyRun(lensSeat({}, prompts), {
          reviewRounds: 1,
          judge: () =>
            Effect.as(
              Ref.update(judged, (n) => n + 1),
              red("the frozen test is wrong")
            )
        })
        const report = yield* implementStoriesFlow(context, options).pipe(
          Effect.provide(
            StorySupervisorLive({
              onFailure: () =>
                Effect.succeed(
                  SupervisorPlan.make({
                    diagnosis: "the red test asserts the old contract",
                    tasks: [],
                    advice: "",
                    needsPerson: "amend the frozen test a.test.ts"
                  })
                ),
              onStalledReview: () => Effect.succeed(undefined)
            })
          )
        )
        assert.strictEqual(report.stories[0]?.status, "failed")
        assert.strictEqual(yield* Ref.get(judged), 1)
        assert.include(
          report.stories[0]?.reason ?? "",
          "supervisor: the red test asserts the old contract; needs a person: amend the frozen test a.test.ts"
        )
      })
    )

    it.effect("a supervisor that cannot answer leaves the story as it failed", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const { context, options } = yield* storyRun(lensSeat({}, prompts), {
          reviewRounds: 1,
          judge: () => Effect.succeed(red("never good enough"))
        })
        const report = yield* implementStoriesFlow(context, options).pipe(
          Effect.provide(
            StorySupervisorLive({
              onFailure: () => Effect.fail(FlowAborted.make({ message: "the seat is down" })),
              onStalledReview: () => Effect.succeed(undefined)
            })
          )
        )
        assert.strictEqual(report.stories[0]?.status, "failed")
        assert.notInclude(report.stories[0]?.reason ?? "", "supervisor")
      })
    )

    it.effect("a review that is not converging gets one note in its next fix turn", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const stalls: Array<SupervisedStall> = []
        const told: Array<string> = []
        const turns = yield* Ref.make(0)
        const { context, options } = yield* storyRun(
          lensSeat({ a: [finding("still slow")] }, prompts, true),
          { reviewRounds: 4 }
        )
        const coderSeat = scriptedCoder(turns, (_turn, prompt) => {
          told.push(prompt)
          return "done"
        })
        const scripted: StoriesOptions = {
          ...options,
          contextFor: (workDir, contextOptions) =>
            Effect.map(options.contextFor(workDir, contextOptions), (seats) => ({
              ...seats,
              context: { ...seats.context, coder: coderSeat }
            }))
        }
        yield* implementStoriesFlow(context, scripted).pipe(
          Effect.provide(
            StorySupervisorLive({
              onFailure: () => Effect.succeed(undefined),
              onStalledReview: (stall) =>
                Effect.sync(() => {
                  stalls.push(stall)
                  return "Settle the slow path first: story b caches this already."
                })
            })
          )
        )
        // Round 2 left as many findings as round 1: one note, once.
        assert.strictEqual(stalls.length, 1)
        assert.strictEqual(stalls[0]?.round, 2)
        assert.include(stalls[0]?.findings ?? "", "still slow")
        const advised = told.filter((prompt) => prompt.includes("From the epic's supervisor"))
        assert.strictEqual(advised.length, 1)
        assert.include(advised[0] ?? "", "story b caches this already")
      })
    )
  })

  describe("tests written task by task (ADR 0067)", () => {
    const testFile = "src/features/a/a.test.ts"
    const tested = StoryPlan.make({
      epicId: "single",
      epic: "One story.",
      stories: [Story.make({ ...story("a"), acceptance: ["one works"] })]
    })
    const twoTasks = (item: Story): Plan =>
      Plan.make({
        epicId: item.id,
        tasks: [
          Task.make({
            title: "do one",
            description: "Make one work.\nSatisfies: 1\nTests: one works"
          }),
          Task.make({ title: "wire it", description: "Register it.\nTests: none, wiring only" })
        ]
      })

    /** A run whose coder's prompts are recorded and whose test-writing turn leaves a test file. */
    const taskTestsRun = (
      seat: LlmServiceShape,
      overrides: Partial<StoriesOptions>,
      written: ReadonlyArray<string> = [testFile]
    ) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const base = yield* makeContext(harness)
        const context: FlowContextShape = { ...base, reviewers: [seat] }
        const told = yield* Ref.make<ReadonlyArray<string>>([])
        const dirty = yield* Ref.make<ReadonlyArray<string>>([])
        const restored = yield* Ref.make<ReadonlyArray<string>>([])
        const turns = yield* Ref.make(0)
        const coderSeat: LlmServiceShape = {
          ...coder("done"),
          executeStreamWithHistory: (messages) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const prompt = messages.at(-1)?.content ?? ""
                yield* Ref.update(turns, (n) => n + 1)
                yield* Ref.update(told, (all) => [...all, prompt])
                if (prompt.includes("Test-first, task")) {
                  yield* Ref.set(dirty, written)
                }
                return Stream.make(LlmChunk.make({ delta: "done", finishReason: "stop" }))
              })
            )
        }
        const options = yield* makeOptions(harness, tested, context, {
          reviewers: [lensOf("a")],
          reviewAt: "story",
          taskTests: () => true,
          planTasks: (_seats, item) => Effect.succeed(twoTasks(item)),
          ...overrides
        })
        const scripted: StoriesOptions = {
          ...options,
          contextFor: (workDir, contextOptions) =>
            Effect.map(options.contextFor(workDir, contextOptions), (seats) => ({
              ...seats,
              context: {
                ...seats.context,
                coder: coderSeat,
                git: {
                  ...seats.context.git,
                  uncommittedFiles: Ref.get(dirty),
                  restorePaths: (_source, paths) =>
                    Ref.update(restored, (all) => [...all, ...paths]),
                  commitAll: (message) =>
                    Effect.andThen(Ref.set(dirty, []), seats.context.git.commitAll(message))
                }
              }
            }))
        }
        return { harness, context, options: scripted, told, restored }
      })

    it.effect("a task writes its tests, they are frozen, then it writes its code", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const planned: Array<string> = []
        const untested = yield* Ref.make(0)
        const { harness, context, options, told } = yield* taskTestsRun(lensSeat({}, prompts), {
          planTasks: (_seats, item, prompt) =>
            Effect.sync(() => {
              planned.push(prompt)
              return twoTasks(item)
            }),
          redPhase: () => Effect.die("the story-level red phase is not run"),
          gatesWithoutTests: () =>
            Effect.as(
              Ref.update(untested, (n) => n + 1),
              clean
            )
        })
        const events = yield* makeCollectingFlowEvents
        const report = yield* implementStoriesFlow({ ...context, events }, options)
        assert.strictEqual(report.stories[0]?.status, "done")
        // The planner is told the tests follow the tasks.
        assert.include(planned[0] ?? "", "one task at a time")
        assert.include(planned[0] ?? "", "`Tests: none`")
        const asked = yield* Ref.get(told)
        // Task 1: a turn for its tests, tagged with the criterion it serves, then its code.
        assert.include(asked[0] ?? "", 'Test-first, task "do one"')
        assert.include(asked[0] ?? "", "[a#1] one works")
        assert.include(asked[1] ?? "", "Your tests for this task are written, committed and frozen")
        assert.include(asked[1] ?? "", `- ${testFile}`)
        assert.include(asked[1] ?? "", "Make one work.")
        // Task 2 has nothing to test: no test turn, and the test gate is skipped for it.
        assert.include(asked[2] ?? "", "nothing a test can check")
        assert.include(asked[2] ?? "", "Register it.")
        assert.isFalse(asked.slice(2).some((prompt) => prompt.includes("Test-first, task")))
        assert.isAbove(yield* Ref.get(untested), 0)
        const log = yield* Ref.get(harness.log)
        const commits = log.filter((entry) => entry.startsWith("commit:"))
        assert.include(commits[0] ?? "", 'a: tests for "do one"')
        const redFile = yield* options.files.read(redTestsPath(options.stateDir, "a"))
        assert.include(redFile ?? "", testFile)
        assert.include(redFile ?? "", '"do one"')
        const messages = (yield* events.recorded).flatMap((event) =>
          event._tag === "Info" ? [event.message] : []
        )
        assert.isTrue(
          messages.some((message) => message.includes("wrote and froze 1 test file(s)"))
        )
        assert.isTrue(
          messages.some((message) =>
            message.includes('task "wire it" has nothing to test; the test gate is skipped')
          )
        )
        // No test names the criterion in the fake checkout: said for the judge, not fatal.
        assert.isTrue(
          messages.some((message) =>
            message.includes("no test written before the code names [a#1]")
          )
        )
      })
    )

    it.effect("a frozen test changed while a later task writes its own is put back", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const later = "src/features/a/b.test.ts"
        const { context, options, told, restored } = yield* taskTestsRun(
          lensSeat({}, prompts),
          {
            planTasks: (_seats, item) =>
              Effect.succeed(
                Plan.make({
                  epicId: item.id,
                  tasks: ["first", "second"].map((title) =>
                    Task.make({ title, description: `Do ${title}.\nTests: ${title} works` })
                  )
                })
              )
          },
          [testFile, later]
        )
        // The first task freezes both files it wrote; the second touches them again.
        yield* implementStoriesFlow(context, options)
        const asked = yield* Ref.get(told)
        const second = asked.find((prompt) => prompt.includes('Test-first, task "second"'))
        assert.include(second ?? "", "Tests written for earlier tasks are frozen")
        assert.include(second ?? "", `- ${testFile}`)
        assert.deepStrictEqual(yield* Ref.get(restored), [testFile, later])
      })
    )

    it.effect("a task whose tests were written before a cut-off is not asked for them again", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const { context, options, told } = yield* taskTestsRun(lensSeat({}, prompts), {})
        yield* saveVersioned(
          options.files,
          redTestsPath(options.stateDir, "a"),
          RedTestsVersion,
          RedTests,
          RedTests.make({
            frozen: [testFile],
            commit: "c1",
            parked: [],
            tasks: [{ title: "do one", tests: [testFile] }]
          })
        )
        yield* implementStoriesFlow(context, options)
        const asked = yield* Ref.get(told)
        assert.isFalse(asked.some((prompt) => prompt.includes("Test-first, task")))
        assert.include(asked[0] ?? "", "Your tests for this task are written, committed and frozen")
      })
    )

    it.effect(
      "the review's finding in a test releases it for the fix, then it is frozen again",
      () =>
        Effect.gen(function* () {
          const prompts = yield* Ref.make<ReadonlyArray<string>>([])
          const inTest = {
            issues: [
              { severity: "Critical", title: "the test stubs what it never uses", file: testFile }
            ],
            summary: ""
          }
          const { context, options, told } = yield* taskTestsRun(
            lensSeat({ a: [inTest] }, prompts),
            { reviewRounds: 3 }
          )
          const events = yield* makeCollectingFlowEvents
          const report = yield* implementStoriesFlow({ ...context, events }, options)
          assert.strictEqual(report.stories[0]?.status, "done")
          const fix = (yield* Ref.get(told)).find((prompt) =>
            prompt.includes("They are released for this turn")
          )
          assert.include(fix ?? "", `- ${testFile}`)
          const messages = (yield* events.recorded).flatMap((event) =>
            event._tag === "Info" ? [event.message] : []
          )
          assert.isTrue(messages.some((message) => message.includes("released for this fix")))
          const redFile = yield* options.files.read(redTestsPath(options.stateDir, "a"))
          assert.include(redFile ?? "", testFile)
          assert.notInclude(redFile ?? "", "released")
          // Still the tests of their task: a resumed story does not write them again.
          assert.include(redFile ?? "", '"do one"')
        })
    )

    it.effect("a story that holds story-level red tests finishes the way it began", () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const inTest = {
          issues: [{ severity: "Critical", title: "the test is weak", file: testFile }],
          summary: ""
        }
        const { context, options, told } = yield* taskTestsRun(lensSeat({ a: [inTest] }, prompts), {
          reviewRounds: 2
        })
        yield* saveVersioned(
          options.files,
          redTestsPath(options.stateDir, "a"),
          RedTestsVersion,
          RedTests,
          RedTests.make({ frozen: [testFile], commit: "c1", parked: [] })
        )
        yield* implementStoriesFlow(context, options)
        const asked = yield* Ref.get(told)
        assert.isFalse(asked.some((prompt) => prompt.includes("Test-first, task")))
        assert.isFalse(asked.some((prompt) => prompt.includes("released for this turn")))
      })
    )

    it("reads a task's `Tests:` line", () => {
      assert.strictEqual(taskTestsOf("Do it.\nSatisfies: 1\nTests: the sum is right"), "some")
      assert.strictEqual(taskTestsOf("Wire it.\nTests: none, wiring only"), "none")
      assert.strictEqual(taskTestsOf("Wire it.\n  tests: N/A"), "none")
      assert.isUndefined(taskTestsOf("Close these gaps without weakening any test."))
      assert.isUndefined(taskTestsOf("It tests: nothing in particular"))
    })
  })

  it.effect("tuning provided around the executor fills what the options leave unset", () =>
    Effect.gen(function* () {
      const asked = (overrides: Partial<StoriesOptions>) =>
        Effect.gen(function* () {
          const prompts = yield* Ref.make<ReadonlyArray<string>>([])
          const harness = yield* makeHarness()
          const base = yield* makeContext(harness)
          const context: FlowContextShape = { ...base, reviewers: [lensSeat({}, prompts)] }
          const options = yield* makeOptions(harness, single, context, {
            reviewers: [
              Reviewer.make({ name: adversarialReviewer.name, systemPrompt: "LENS:adv" })
            ],
            ...overrides
          })
          yield* implementStoriesFlow(context, options).pipe(
            Effect.provideService(StoryTuning, { votes: 3 })
          )
          return (yield* Ref.get(prompts)).length
        })
      // Three votes of the adversarial lens on the one task, from the tuning alone.
      assert.strictEqual(yield* asked({}), 3)
      // An option of the same name wins.
      assert.strictEqual(yield* asked({ votes: 1 }), 1)
    })
  )

  it.effect("one fix turn per round, then only the lens with findings re-checks", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const { harness, context, options } = yield* storyRun(
        lensSeat({ a: [finding("bug")] }, prompts),
        {}
      )
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      const seen = yield* Ref.get(prompts)
      assert.strictEqual(seen.length, 3)
      assert.include(seen[2] ?? "", "LENS:a")
      assert.include(seen[2] ?? "", "re-check")
      const fixes = (yield* Ref.get(harness.log)).filter((line) =>
        line.endsWith("a: story review fixes")
      )
      assert.strictEqual(fixes.length, 1)
    })
  )

  it.effect("the judge runs beside the lenses and its findings reach the same fix turn", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const asked: Array<string> = []
      const turns = yield* Ref.make(0)
      const verdicts = yield* Ref.make(0)
      const { context, options } = yield* storyRun(lensSeat({ a: [finding("bug")] }, prompts), {
        judge: () =>
          Effect.map(
            Ref.getAndUpdate(verdicts, (n) => n + 1),
            (n) => (n === 0 ? red("missing test") : clean)
          )
      })
      const coderSeat = scriptedCoder(turns, (_turn, prompt) => {
        asked.push(prompt)
        return "done"
      })
      const scripted: StoriesOptions = {
        ...options,
        contextFor: (workDir, contextOptions) =>
          Effect.map(options.contextFor(workDir, contextOptions), (seats) => ({
            ...seats,
            context: { ...seats.context, coder: coderSeat }
          }))
      }
      const report = yield* implementStoriesFlow(context, scripted)
      assert.strictEqual(report.stories[0]?.status, "done")
      assert.include(report.stories[0]?.judge ?? "", "story review")
      assert.strictEqual(yield* Ref.get(verdicts), 2)
      assert.isTrue(
        asked.some((prompt) => prompt.includes("bug") && prompt.includes("missing test"))
      )
    })
  )

  it.effect("provides at 0 becomes a revision task", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const verdicts = yield* Ref.make(0)
      const missing = StoryVerdict.make({
        issues: [ReviewIssue.make({ severity: "Critical", title: "route /a is missing" })],
        summary: "judge:a",
        dimensions: [{ id: "provides", score: 0, max: 2 }]
      })
      const { harness, context, options } = yield* storyRun(lensSeat({}, prompts), {
        judge: () =>
          Effect.map(
            Ref.getAndUpdate(verdicts, (n) => n + 1),
            (n) => (n === 0 ? missing : clean)
          )
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      const log = yield* Ref.get(harness.log)
      assert.include(
        log,
        "commit:/repo/.llm4ts/worktrees/a:a: Revision 1: close the judge's findings"
      )
      assert.isFalse(log.some((line) => line.endsWith("a: story review fixes")))
    })
  )

  it.effect("out of rounds, judge not cleared fails the story", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const { context, options } = yield* storyRun(lensSeat({}, prompts), {
        reviewRounds: 2,
        judge: () => Effect.succeed(red("never good enough"))
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "failed")
      assert.include(
        report.stories[0]?.reason ?? "",
        "judge not cleared after 2 story review rounds"
      )
      assert.include(report.stories[0]?.reason ?? "", "never good enough")
    })
  )

  it.effect("out of rounds, the judge's agent rescues the story and the judge clears it", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const told = yield* Ref.make<ReadonlyArray<string>>([])
      const turns = yield* Ref.make(0)
      const rescuer = scriptedCoder(turns, (_turn, prompt) => {
        Effect.runSync(Ref.update(told, (all) => [...all, prompt]))
        return "fixed"
      })
      const { context, options } = yield* storyRun(
        lensSeat({}, prompts),
        {
          reviewRounds: 2,
          rescue: true,
          judge: () =>
            Effect.map(Ref.get(turns), (n) => (n === 0 ? red("never good enough") : clean))
        },
        {},
        rescuer
      )
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      assert.include(report.stories[0]?.judge ?? "", "judge cleared after a rescue")
      assert.strictEqual(yield* Ref.get(turns), 1)
      const asked = (yield* Ref.get(told)).join("\n")
      assert.include(asked, "You are taking over story a")
      assert.include(asked, "judge not cleared after 2 story review rounds")
      assert.include(asked, "never good enough")
    })
  )

  it.effect("the verdict after a rescue re-checks the judge's earlier findings", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const turns = yield* Ref.make(0)
      const subjects: Array<string> = []
      const { context, options } = yield* storyRun(
        lensSeat({}, prompts),
        {
          reviewRounds: 2,
          rescue: true,
          judge: (_item, text) =>
            Effect.map(Ref.get(turns), (n) => {
              subjects.push(text)
              return n === 0 ? red("never good enough") : clean
            })
        },
        {},
        scriptedCoder(turns, () => "fixed")
      )
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      const afterRescue = subjects.at(-1) ?? ""
      assert.include(afterRescue, "Re-check (not part of the diff)")
      assert.include(afterRescue, "never good enough")
    })
  )

  it.effect("a frozen red test the rescue changed is put back before the gates run", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const told: Array<string> = []
      const restored: Array<string> = []
      const turns = yield* Ref.make(0)
      const frozen = "src/features/a/a.test.ts"
      const { context, options } = yield* storyRun(
        lensSeat({}, prompts),
        {
          reviewRounds: 1,
          rescue: true,
          redPhase: () => Effect.succeed({ frozen: [frozen], parked: [] }),
          judge: () => Effect.map(Ref.get(turns), (n) => (n === 0 ? red("not good enough") : clean))
        },
        // After the rescue the story's change includes the frozen test: it rewrote it.
        {
          changedFor: () =>
            told.length === 0 ? ["src/features/a/index.ts"] : ["src/features/a/index.ts", frozen]
        },
        scriptedCoder(turns, (_turn, prompt) => {
          told.push(prompt)
          return "fixed"
        })
      )
      const watched: StoriesOptions = {
        ...options,
        contextFor: (workDir, contextOptions) =>
          Effect.map(options.contextFor(workDir, contextOptions), (seats) => ({
            ...seats,
            context: {
              ...seats.context,
              git: {
                ...seats.context.git,
                restorePaths: (source: string, paths: ReadonlyArray<string>) =>
                  Effect.sync(() => {
                    restored.push(`${source}:${paths.join(",")}`)
                  })
              }
            }
          }))
      }
      yield* implementStoriesFlow(context, watched)
      assert.include(told.join("\n"), "Frozen red tests (do not edit these files")
      assert.include(told.join("\n"), `- ${frozen}`)
      assert.include(restored, `checkpoint:${frozen}`)
    })
  )

  it.effect("a rescue the judge still does not clear fails the story", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const turns = yield* Ref.make(0)
      const rescuer = scriptedCoder(turns, () => "tried")
      const { context, options } = yield* storyRun(
        lensSeat({}, prompts),
        {
          reviewRounds: 2,
          rescue: true,
          judge: () => Effect.succeed(red("never good enough"))
        },
        {},
        rescuer
      )
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "failed")
      assert.include(report.stories[0]?.reason ?? "", "judge not cleared after a rescue")
      assert.strictEqual(report.stories[0]?.failure, "rescue")
      assert.strictEqual(yield* Ref.get(turns), 1)
    })
  )

  it.effect("without a rescuer the story fails as before, rescue on or not", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const { context, options } = yield* storyRun(lensSeat({}, prompts), {
        reviewRounds: 2,
        rescue: true,
        judge: () => Effect.succeed(red("never good enough"))
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "failed")
      assert.notInclude(report.stories[0]?.reason ?? "", "rescue")
      assert.strictEqual(report.stories[0]?.failure, "judge")
    })
  )

  it.effect("a failed story is recovered by its tagged reason", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const { context, options } = yield* storyRun(lensSeat({}, prompts), {
        reviewRounds: 2,
        failFast: true,
        judge: () => Effect.succeed(red("never good enough"))
      })
      const failure = yield* Effect.flip(implementStoriesFlow(context, options))
      assert.strictEqual(failure._tag, "StoryFailed")
      const recovered = yield* implementStoriesFlow(context, options).pipe(
        Effect.as("finished"),
        Effect.catchReason(
          "StoryFailed",
          "StoryJudgeNotCleared",
          (reason) => Effect.succeed(`judge: ${reason.message}`),
          (reason) => Effect.succeed(`other: ${reason._tag}`)
        )
      )
      assert.include(recovered, "judge: ")
      assert.include(recovered, "judge not cleared after 2 story review rounds")
    })
  )

  it.effect(
    "out of rounds with only lens findings, the story merges and the findings are carried",
    () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const { context, options } = yield* storyRun(
          lensSeat({ a: [finding("still slow")] }, prompts, true),
          { reviewRounds: 2 }
        )
        const report = yield* implementStoriesFlow(context, options)
        assert.strictEqual(report.stories[0]?.status, "done")
        const findings = yield* options.files.read(
          "/repo/.llm4ts/epics/single/stories/a.findings.md"
        )
        assert.include(findings ?? "", "closed by a last revision, not reviewed again")
        assert.include(findings ?? "", "still slow")
        const tasks = yield* options.files.read("/repo/.llm4ts/epics/single/stories/a.plan.md")
        assert.include(tasks ?? "", "Revision 1: close the review's open findings")
        assert.include(tasks ?? "", "still slow")
      })
  )

  it.effect(
    "out of rounds with only Info findings, they are carried and no revision is added",
    () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const nit = { issues: [{ severity: "Info", title: "a nit" }], summary: "" }
        const { context, options } = yield* storyRun(lensSeat({ a: [nit] }, prompts, true), {
          reviewRounds: 2
        })
        const report = yield* implementStoriesFlow(context, options)
        assert.strictEqual(report.stories[0]?.status, "done")
        const findings = yield* options.files.read(
          "/repo/.llm4ts/epics/single/stories/a.findings.md"
        )
        assert.include(findings ?? "", "carried: review rounds ran out")
        const tasks = yield* options.files.read("/repo/.llm4ts/epics/single/stories/a.plan.md")
        assert.notInclude(tasks ?? "", "Revision")
      })
  )

  it.effect("the judge re-checks its own findings instead of judging afresh (ADR 0061)", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const subjects: Array<string> = []
      const { context, options } = yield* storyRun(lensSeat({}, prompts), {
        judge: (_item, text) =>
          Effect.sync(() => {
            subjects.push(text)
            return subjects.length === 1 ? red("missing test") : clean
          })
      })
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      assert.strictEqual(subjects.length, 2)
      assert.notInclude(subjects[0] ?? "", "Re-check")
      assert.include(subjects[1] ?? "", "Re-check (not part of the diff)")
      assert.include(subjects[1] ?? "", "missing test")
    })
  )

  it.effect(
    "a foundation story is read by the correctness lens alone and settles on non-blocking findings",
    () =>
      Effect.gen(function* () {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const harness = yield* makeHarness()
        const base = yield* makeContext(harness)
        const unused = {
          issues: [{ severity: "Warning", title: "config key unused" }],
          summary: ""
        }
        const seat = lensSeat({ correct: [unused] }, prompts, true)
        const context: FlowContextShape = { ...base, reviewers: [seat] }
        const plan = StoryPlan.make({
          epicId: "single",
          epic: "One story.",
          stories: [Story.make({ ...story("a"), kind: "foundation" })]
        })
        const options = yield* makeOptions(harness, plan, context, {
          reviewers: [
            lensOf("a"),
            Reviewer.make({ name: correctnessReviewer.name, systemPrompt: "LENS:correct" })
          ],
          reviewAt: "story",
          reviewRounds: 3
        })
        const report = yield* implementStoriesFlow(context, options)
        assert.strictEqual(report.stories[0]?.status, "done")
        const seen = yield* Ref.get(prompts)
        assert.strictEqual(seen.length, 1)
        assert.include(seen[0] ?? "", "LENS:correct")
        const findings = yield* options.files.read(
          "/repo/.llm4ts/epics/single/stories/a.findings.md"
        )
        assert.include(findings ?? "", "carried: foundation story")
        const tasks = yield* options.files.read("/repo/.llm4ts/epics/single/stories/a.plan.md")
        assert.notInclude(tasks ?? "", "Revision")
      })
  )

  // The order a story's stages run in is what several ADRs rest on (0027,
  // 0032, 0034, 0044, 0054, 0061): a step moved by a refactor shows here.
  describe("the order of a story's stages", () => {
    const stagesOf = (
      seat: LlmServiceShape,
      overrides: Partial<StoriesOptions>,
      plan: StoryPlan = single,
      rescuer?: LlmServiceShape
    ) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness()
        const base = yield* makeContext(harness)
        const events = yield* makeCollectingFlowEvents
        const context: FlowContextShape = {
          ...base,
          events,
          reviewers: [seat],
          ...(rescuer === undefined ? {} : { rescuer })
        }
        const options = yield* makeOptions(harness, plan, context, {
          reviewers: [lensOf("a")],
          reviewAt: "story",
          ...overrides
        })
        const report = yield* implementStoriesFlow(context, options)
        const stages = (yield* events.recorded).flatMap((event) =>
          event._tag === "StageStarted" ? [event.stage] : []
        )
        return { status: report.stories[0]?.status, stages, git: yield* Ref.get(harness.log) }
      })

    const cases: ReadonlyArray<{
      readonly name: string
      readonly run: Effect.Effect<
        {
          readonly status: string | undefined
          readonly stages: ReadonlyArray<string>
          readonly git: ReadonlyArray<string>
        },
        FlowError
      >
      readonly status: string
      readonly stages: ReadonlyArray<string>
      /** The harness's git log, the story's worktree path left out. */
      readonly git: ReadonlyArray<string>
    }> = [
      {
        name: "clean",
        run: Effect.flatMap(Ref.make<ReadonlyArray<string>>([]), (prompts) =>
          stagesOf(lensSeat({}, prompts), { judge: () => Effect.succeed(clean) })
        ),
        status: "done",
        stages: ["epic branch", "story a", "story a: plan tasks", "a task", "story a: review"],
        git: [
          "checkout:epic/single",
          "worktree-new:story/single/a@epic/single->/repo/.llm4ts/worktrees/a",
          "seats:a",
          "catch-up:epic/single:theirs",
          "commit:a: a task",
          "catch-up:epic/single:theirs",
          "merge:story/single/a"
        ]
      },
      {
        name: "one fix round",
        run: Effect.flatMap(Ref.make<ReadonlyArray<string>>([]), (prompts) =>
          stagesOf(lensSeat({ a: [finding("bug")] }, prompts), {
            judge: () => Effect.succeed(clean)
          })
        ),
        status: "done",
        stages: ["epic branch", "story a", "story a: plan tasks", "a task", "story a: review"],
        git: [
          "checkout:epic/single",
          "worktree-new:story/single/a@epic/single->/repo/.llm4ts/worktrees/a",
          "seats:a",
          "catch-up:epic/single:theirs",
          "commit:a: a task",
          "catch-up:epic/single:theirs",
          "commit:a: story review fixes",
          "merge:story/single/a"
        ]
      },
      {
        name: "rounds out, a last revision",
        run: Effect.flatMap(Ref.make<ReadonlyArray<string>>([]), (prompts) =>
          stagesOf(lensSeat({ a: [finding("still slow")] }, prompts, true), { reviewRounds: 2 })
        ),
        status: "done",
        stages: [
          "epic branch",
          "story a",
          "story a: plan tasks",
          "a task",
          "story a: review",
          "Revision 1: close the review's open findings"
        ],
        git: [
          "checkout:epic/single",
          "worktree-new:story/single/a@epic/single->/repo/.llm4ts/worktrees/a",
          "seats:a",
          "catch-up:epic/single:theirs",
          "commit:a: a task",
          "catch-up:epic/single:theirs",
          "commit:a: story review fixes",
          "commit:a: Revision 1: close the review's open findings",
          "catch-up:epic/single:theirs",
          "merge:story/single/a"
        ]
      },
      {
        name: "judge never clears, no rescuer",
        run: Effect.flatMap(Ref.make<ReadonlyArray<string>>([]), (prompts) =>
          stagesOf(lensSeat({}, prompts), {
            reviewRounds: 2,
            judge: () => Effect.succeed(red("never good enough"))
          })
        ),
        status: "failed",
        stages: ["epic branch", "story a", "story a: plan tasks", "a task", "story a: review"],
        git: [
          "checkout:epic/single",
          "worktree-new:story/single/a@epic/single->/repo/.llm4ts/worktrees/a",
          "seats:a",
          "catch-up:epic/single:theirs",
          "commit:a: a task",
          "catch-up:epic/single:theirs",
          "commit:a: story review fixes"
        ]
      },
      {
        name: "rescued",
        run: Effect.gen(function* () {
          const prompts = yield* Ref.make<ReadonlyArray<string>>([])
          const turns = yield* Ref.make(0)
          return yield* stagesOf(
            lensSeat({}, prompts),
            {
              reviewRounds: 2,
              rescue: true,
              judge: () =>
                Effect.map(Ref.get(turns), (n) => (n === 0 ? red("never good enough") : clean))
            },
            single,
            scriptedCoder(turns, () => "fixed")
          )
        }),
        status: "done",
        stages: [
          "epic branch",
          "story a",
          "story a: plan tasks",
          "a task",
          "story a: review",
          "story a: rescue"
        ],
        git: [
          "checkout:epic/single",
          "worktree-new:story/single/a@epic/single->/repo/.llm4ts/worktrees/a",
          "seats:a",
          "catch-up:epic/single:theirs",
          "commit:a: a task",
          "catch-up:epic/single:theirs",
          "commit:a: story review fixes",
          "merge:story/single/a"
        ]
      },
      {
        name: "deferring",
        run: Effect.flatMap(Ref.make<ReadonlyArray<string>>([]), (prompts) =>
          stagesOf(
            lensSeat(
              { a: [{ issues: [{ severity: "Warning", title: "slow" }], summary: "" }] },
              prompts,
              true
            ),
            { deferNonBlocking: true, judge: () => Effect.succeed(clean) }
          )
        ),
        status: "done",
        stages: ["epic branch", "story a", "story a: plan tasks", "a task", "story a: review"],
        git: [
          "checkout:epic/single",
          "worktree-new:story/single/a@epic/single->/repo/.llm4ts/worktrees/a",
          "seats:a",
          "catch-up:epic/single:theirs",
          "commit:a: a task",
          "catch-up:epic/single:theirs",
          "merge:story/single/a"
        ]
      },
      {
        name: "foundation",
        run: Effect.flatMap(Ref.make<ReadonlyArray<string>>([]), (prompts) =>
          stagesOf(
            lensSeat({}, prompts),
            { judge: () => Effect.succeed(clean) },
            StoryPlan.make({
              epicId: "single",
              epic: "One story.",
              stories: [Story.make({ ...story("a"), kind: "foundation" })]
            })
          )
        ),
        status: "done",
        stages: ["epic branch", "story a", "story a: plan tasks", "a task", "story a: review"],
        git: [
          "checkout:epic/single",
          "worktree-new:story/single/a@epic/single->/repo/.llm4ts/worktrees/a",
          "seats:a",
          "catch-up:epic/single:theirs",
          "commit:a: a task",
          "catch-up:epic/single:theirs",
          "merge:story/single/a"
        ]
      },
      {
        name: "task review, one judge revision",
        run: Effect.gen(function* () {
          const prompts = yield* Ref.make<ReadonlyArray<string>>([])
          const verdicts = yield* Ref.make(0)
          return yield* stagesOf(lensSeat({}, prompts), {
            reviewAt: "task",
            judge: () =>
              Effect.map(
                Ref.getAndUpdate(verdicts, (n) => n + 1),
                (n) => (n === 0 ? red("route missing") : clean)
              )
          })
        }),
        status: "done",
        stages: [
          "epic branch",
          "story a",
          "story a: plan tasks",
          "a task",
          "Revision 1: close the judge's findings"
        ],
        git: [
          "checkout:epic/single",
          "worktree-new:story/single/a@epic/single->/repo/.llm4ts/worktrees/a",
          "seats:a",
          "catch-up:epic/single:theirs",
          "commit:a: a task",
          "catch-up:epic/single:theirs",
          "commit:a: Revision 1: close the judge's findings",
          "catch-up:epic/single:theirs",
          "merge:story/single/a"
        ]
      }
    ]

    for (const item of cases) {
      it.effect(item.name, () =>
        Effect.gen(function* () {
          const seen = yield* item.run
          assert.strictEqual(seen.status, item.status)
          assert.deepStrictEqual(seen.stages, item.stages)
          assert.deepStrictEqual(
            seen.git.map((entry) => entry.replace("/repo/.llm4ts/worktrees/a:", "")),
            item.git
          )
        })
      )
    }
  })

  it.effect("an empty diff is judged on its owned code, with no lens", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const { context, options } = yield* storyRun(
        lensSeat({}, prompts),
        {
          judge: (_item, _text, _seats, subject) =>
            Effect.succeed(subject === "code" ? clean : red("unexpected subject"))
        },
        { branchDiff: () => "" }
      )
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      assert.strictEqual(report.stories[0]?.judge, "verified already in place (round 1)")
      assert.strictEqual((yield* Ref.get(prompts)).length, 0)
    })
  )

  it.effect("a saved review state resumes at the next round", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const { context, options } = yield* storyRun(lensSeat({}, prompts), {})
      const diff = "diff --git a/file b/file\n+story work"
      const saved = remember(
        undefined,
        1,
        diffChunks(diff),
        [
          {
            name: "a",
            result: ReviewResult.make({
              issues: [ReviewIssue.make({ severity: "Critical", title: "bug", lens: "a" })]
            })
          },
          { name: "b", result: clean }
        ],
        ["file"]
      )
      yield* options.files.writeAtomic(
        reviewStatePath(options.stateDir, "a"),
        JSON.stringify(Schema.encodeSync(ReviewMemory)(saved))
      )
      const report = yield* implementStoriesFlow(context, options)
      assert.strictEqual(report.stories[0]?.status, "done")
      const seen = yield* Ref.get(prompts)
      assert.strictEqual(seen.length, 1)
      assert.include(seen[0] ?? "", "LENS:a")
      assert.include(seen[0] ?? "", "re-check")
    })
  )

  it.effect("a last round red on the oracle fails the story instead of carrying it", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const { harness, context, options } = yield* storyRun(
        lensSeat({ a: [finding("bug")] }, prompts, true),
        { reviewRounds: 2 }
      )
      const gated: StoriesOptions = {
        ...options,
        gates: (workDir) =>
          Effect.map(Ref.get(harness.log), (log) =>
            workDir.endsWith("/a") && log.some((line) => line.endsWith("a: story review fixes"))
              ? red("oracle: a test was deleted")
              : clean
          )
      }
      const report = yield* implementStoriesFlow(context, gated)
      assert.strictEqual(report.stories[0]?.status, "failed")
      assert.include(report.stories[0]?.reason ?? "", "oracle: a test was deleted")
    })
  )

  it.effect("a red gate after a revision gets a fix turn, not a second revision", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const verdicts = yield* Ref.make(0)
      const missing = StoryVerdict.make({
        issues: [ReviewIssue.make({ severity: "Critical", title: "route /a is missing" })],
        summary: "judge:a",
        dimensions: [{ id: "provides", score: 0, max: 2 }]
      })
      const { harness, context, options } = yield* storyRun(lensSeat({}, prompts), {
        judge: () =>
          Effect.map(
            Ref.getAndUpdate(verdicts, (n) => n + 1),
            (n) => (n === 0 ? missing : clean)
          )
      })
      const gated: StoriesOptions = {
        ...options,
        gates: (workDir) =>
          Effect.map(Ref.get(harness.log), (log) => {
            // Red once the revision has caught up with a moved epic, until a fix lands.
            const revised = log.findIndex((line) =>
              line.endsWith("a: Revision 1: close the judge's findings")
            )
            const after = revised < 0 ? [] : log.slice(revised + 1)
            const moved = after.some((line) => line.startsWith(`catch-up:${workDir}:`))
            const fixed = after.some((line) => line.endsWith("a: story review fixes"))
            return workDir.endsWith("/a") && moved && !fixed
              ? red("gate failed: tsc after the epic moved")
              : clean
          })
      }
      const report = yield* implementStoriesFlow(context, gated)
      assert.strictEqual(report.stories[0]?.status, "done")
      const log = yield* Ref.get(harness.log)
      assert.isFalse(log.some((line) => line.includes("Revision 2")))
      assert.isTrue(log.some((line) => line.endsWith("a: story review fixes")))
    })
  )

  it.effect("the fix turn gets the story brief and where each finding points", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const asked: Array<string> = []
      const turns = yield* Ref.make(0)
      const located = {
        issues: [{ severity: "Critical", title: "bug", file: "x.ts", line: 3 }],
        summary: ""
      }
      const { context, options } = yield* storyRun(lensSeat({ a: [located] }, prompts), {})
      const coderSeat = scriptedCoder(turns, (_turn, prompt) => {
        asked.push(prompt)
        return "done"
      })
      const scripted: StoriesOptions = {
        ...options,
        contextFor: (workDir, contextOptions) =>
          Effect.map(options.contextFor(workDir, contextOptions), (seats) => ({
            ...seats,
            context: { ...seats.context, coder: coderSeat }
          }))
      }
      yield* implementStoriesFlow(context, scripted)
      assert.isTrue(
        asked.some((prompt) => prompt.includes("x.ts:3") && prompt.includes("Implement a."))
      )
    })
  )

  it.effect("BLOCKED_ON from the fix turn stops the story", () =>
    Effect.gen(function* () {
      const prompts = yield* Ref.make<ReadonlyArray<string>>([])
      const turns = yield* Ref.make(0)
      const { context, options } = yield* storyRun(lensSeat({ a: [finding("bug")] }, prompts), {})
      const coderSeat = scriptedCoder(turns, (_turn, prompt) =>
        prompt.includes("bug") ? "BLOCKED_ON: the accounts contract" : "done"
      )
      const scripted: StoriesOptions = {
        ...options,
        contextFor: (workDir, contextOptions) =>
          Effect.map(options.contextFor(workDir, contextOptions), (seats) => ({
            ...seats,
            context: { ...seats.context, coder: coderSeat }
          }))
      }
      const report = yield* implementStoriesFlow(context, scripted)
      assert.strictEqual(report.stories[0]?.status, "failed")
      assert.include(report.stories[0]?.reason ?? "", "the accounts contract")
    })
  )

  it.effect("a finished story's review state is removed, failed or merged", () =>
    Effect.gen(function* () {
      for (const judge of [() => Effect.succeed(red("never")), () => Effect.succeed(clean)]) {
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const { context, options } = yield* storyRun(lensSeat({}, prompts), {
          reviewRounds: 1,
          judge
        })
        yield* implementStoriesFlow(context, options)
        assert.isUndefined(yield* options.files.read(reviewStatePath(options.stateDir, "a")))
      }
    })
  )

  describe("control inbox (ADR 0057)", () => {
    const receiptsOf = (inbox: ControlInboxShape, epic: string) =>
      Effect.map(inbox.log(epic), (log) =>
        log.commands.map((command) => {
          const receipt = log.receipts.get(command.id)
          return [command.id, receipt?.outcome, receipt?.reason] as const
        })
      )
    /** A context over its own hub, and the control events the hub carried. */
    const observed = (harness: Harness) =>
      Effect.gen(function* () {
        const hub = yield* makeFlowEventHub()
        const context: FlowContextShape = { ...(yield* makeContext(harness)), events: hub }
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          Stream.runForEach(hub.stream, (event) =>
            event._tag === "ControlApplied" || event._tag === "ControlRefused"
              ? Ref.update(seen, (all) => [
                  ...all,
                  `${event._tag}:${event.command}:${event.story}:${event.by}`
                ])
              : Effect.void
          )
        )
        yield* Effect.yieldNow
        return { context, seen }
      })

    it.effect("a retry runs a failed story again and frees the stories held behind it", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const latchB = yield* Deferred.make<void>()
          const harness = yield* makeHarness({
            redGates: ["/repo/.llm4ts/worktrees/a"],
            latches: new Map([["b", latchB]])
          })
          const { context, seen } = yield* observed(harness)
          const { inbox } = yield* makeMemoryControlInbox()
          // Left by an earlier run: it must not fire in this one.
          yield* inbox.submit("diamond", {
            id: "old",
            by: "cli",
            command: SkipStory.make({ story: "b", reason: "last week" })
          })
          const options = yield* makeOptions(harness, diamond, context, { control: inbox })
          const fiber = yield* Effect.forkScoped(implementStoriesFlow(context, options))
          yield* settle(
            Effect.map(
              statusOf(options),
              (status) => status.get("a") === "failed" && status.get("c") === "waiting"
            ),
            "a failed, c waiting"
          )
          assert.deepStrictEqual(yield* receiptsOf(inbox, "diamond"), [
            ["old", "expired", undefined]
          ])

          // The person fixes what broke, then asks for the story again.
          yield* Ref.set(harness.redGates, new Set())
          yield* inbox.submit("diamond", {
            by: "cli",
            command: RetryStory.make({ story: "a" })
          })
          yield* inbox.submit("diamond", {
            by: "mcp",
            command: RetryStory.make({ story: "b" })
          })
          yield* TestClock.adjust(2000)
          yield* settle(
            Effect.map(statusOf(options), (status) => status.get("c") === "done"),
            "c done after the retry of a"
          )
          yield* Deferred.succeed(latchB, undefined)
          const report = yield* Fiber.join(fiber)

          assert.deepStrictEqual(
            report.stories.map((outcome) => [outcome.id, outcome.status]),
            [
              ["a", "done"],
              ["b", "done"],
              ["c", "done"],
              ["d", "done"]
            ]
          )
          assert.deepStrictEqual(yield* receiptsOf(inbox, "diamond"), [
            ["old", "expired", undefined],
            ["c-1", "applied", undefined],
            ["c-2", "refused", "story b is running"]
          ])
          assert.deepStrictEqual(yield* Ref.get(seen), [
            "ControlApplied:RetryStory:a:cli",
            "ControlRefused:RetryStory:b:mcp"
          ])
        })
      )
    )

    it.effect("a skip interrupts a running story, and its dependents wait", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const latchA = yield* Deferred.make<void>()
          const latchB = yield* Deferred.make<void>()
          const harness = yield* makeHarness({
            latches: new Map([
              ["a", latchA],
              ["b", latchB]
            ])
          })
          const context = yield* makeContext(harness)
          const { inbox } = yield* makeMemoryControlInbox()
          const options = yield* makeOptions(harness, diamond, context, {
            control: inbox,
            concurrency: 2
          })
          const fiber = yield* Effect.forkScoped(implementStoriesFlow(context, options))
          yield* settle(
            Effect.map(
              statusOf(options),
              (status) => status.get("a") === "active" && status.get("b") === "active"
            ),
            "a and b active"
          )
          yield* inbox.submit("diamond", {
            by: "cli",
            command: SkipStory.make({ story: "b", reason: "burning tokens" })
          })
          yield* TestClock.adjust(2000)
          yield* settle(
            Effect.map(statusOf(options), (status) => status.get("b") === "skipped"),
            "b skipped"
          )
          // b's latch is never released: the story was interrupted, not finished.
          yield* Deferred.succeed(latchA, undefined)
          const report = yield* Fiber.join(fiber)

          assert.deepStrictEqual(
            report.stories.map((outcome) => [outcome.id, outcome.status, outcome.reason]),
            [
              ["a", "done", undefined],
              ["b", "skipped", "burning tokens"],
              ["c", "done", undefined],
              ["d", "waiting", "waiting for b"]
            ]
          )
          assert.strictEqual(report.count("skipped"), 1)
          assert.include(renderEpicReport(report), "waiting 1, skipped 1")
          assert.notInclude(yield* Ref.get(harness.log), "merge:story/diamond/b")
          assert.deepStrictEqual(yield* receiptsOf(inbox, "diamond"), [
            ["c-1", "applied", undefined]
          ])
        })
      )
    )

    it.effect("a run with nothing running ends and expires what it did not apply", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ redGates: ["/repo/.llm4ts/worktrees/a"] })
        const context = yield* makeContext(harness)
        const { inbox } = yield* makeMemoryControlInbox()
        const options = yield* makeOptions(harness, single, context, {
          control: inbox,
          // Written as the story's gates run: the run ends before the next poll.
          gates: (workDir) =>
            Effect.as(
              inbox.submit("single", {
                id: "late",
                by: "cli",
                command: SkipStory.make({ story: "zz", reason: "x" })
              }),
              red(`gates failed in ${workDir}`)
            ).pipe(Effect.orDie)
        })
        const report = yield* implementStoriesFlow(context, options)
        assert.strictEqual(report.count("failed"), 1)
        const outcomes = (yield* receiptsOf(inbox, "single")).map(([, outcome]) => outcome)
        assert.isTrue(outcomes.every((outcome) => outcome === "expired" || outcome === "refused"))
        assert.deepStrictEqual(yield* inbox.pending("single"), [])
      })
    )
  })
})
