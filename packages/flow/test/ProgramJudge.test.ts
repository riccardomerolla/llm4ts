import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import {
  Dimension,
  DimensionScore,
  EvalResult,
  Sample,
  type Evaluator
} from "@llm4ts/core/eval/Eval"
import { makeEvaluator } from "@llm4ts/core/eval/Evaluator"
import { defaultContextBudget } from "@llm4ts/flow/Context"
import { FlowEvents, makeCollectingFlowEvents } from "@llm4ts/flow/FlowEvents"
import type { GitToolShape } from "@llm4ts/flow/GitTool"
import { loadPack, type Pack } from "@llm4ts/flow/Pack"
import { makeMemoryPlainFileStore } from "@llm4ts/flow/Persistence"
import {
  groupFiles,
  judgeAllPrograms,
  unimplemented,
  withJudgment,
  judgeBase,
  lookupVerdict,
  type ProgramJudgeOptions
} from "@llm4ts/flow/ProgramJudge"
import { makeMemoryWorkspace } from "@llm4ts/flow/Workspace"
import { makeFakeJudgment } from "@llm4ts/core/judgment/FakeJudgment"
import { JudgmentBackendError } from "@llm4ts/core/judgment/Judgment"
import { origins, scoreAnswer } from "@llm4ts/core/judgment/Schemas"
import { dimensionQuestion } from "@llm4ts/core/eval/Judge"
import type { JudgmentMode } from "@llm4ts/flow/Judgment"

const dimensions = [
  Dimension.make({ name: "completeness", rubric: "Every rule appears.", maxScore: 2 })
]

const fullMarks = EvalResult.make({
  scores: [DimensionScore.make({ name: "completeness", score: 2, reasoning: "all rules" })],
  summary: "ok"
})

const subBar = EvalResult.make({
  scores: [DimensionScore.make({ name: "completeness", score: 1, reasoning: "missing VAT rule" })],
  summary: "gaps"
})

const testPack = (programFiles?: string): Effect.Effect<Pack, unknown> =>
  Effect.gen(function* () {
    const workspace = yield* makeMemoryWorkspace()
    yield* workspace.write(
      "pack/pack.md",
      [
        "# Pack: fixture",
        "",
        "source: cobol",
        ...(programFiles === undefined ? [] : [`program-files: ${programFiles}`]),
        ""
      ].join("\n")
    )
    return yield* loadPack(workspace, "pack")
  })

const recordingJudge = (
  result: EvalResult
): Effect.Effect<{ judge: Evaluator<Sample>; calls: Ref.Ref<ReadonlyArray<Sample>> }> =>
  Effect.map(Ref.make<ReadonlyArray<Sample>>([]), (calls) => ({
    calls,
    judge: makeEvaluator((sample) =>
      Ref.update(calls, (recorded) => [...recorded, sample]).pipe(Effect.as(result))
    )
  }))

const fakeGit = (
  changed: ReadonlyArray<string>,
  diffFor: (paths: ReadonlyArray<string>) => string
): GitToolShape => ({
  init: Effect.void,
  initBare: Effect.void,
  config: () => Effect.void,
  status: Effect.succeed(""),
  uncommittedFiles: Effect.succeed([]),
  currentBranch: Effect.succeed("main"),
  diff: Effect.succeed(""),
  diffAll: Effect.succeed(""),
  defaultBase: Effect.succeed("main"),
  diffVsBase: () => Effect.succeed(""),
  diffVsBaseScoped: (_base, paths) => Effect.succeed(diffFor(paths)),
  listFiles: () => Effect.succeed([]),
  changedFilesVsBase: () => Effect.succeed(changed),
  addRemote: () => Effect.void,
  checkout: () => Effect.void,
  checkoutOrCreate: () => Effect.void,
  createBranch: () => Effect.die("unused"),
  commitAll: () => Effect.die("unused"),
  commitPaths: () => Effect.die("unused"),
  push: () => Effect.void,
  checkpoint: Effect.succeed("HEAD"),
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
})

const makeOptions = (
  overrides: Partial<ProgramJudgeOptions> & Pick<ProgramJudgeOptions, "pack" | "judge" | "git">
): Effect.Effect<ProgramJudgeOptions> =>
  Effect.map(makeMemoryPlainFileStore(), ({ store: files }) => ({
    dimensions,
    files,
    gateDir: "gate",
    base: "main",
    programs: [],
    specFor: (program) => Effect.succeed(`spec of ${program}`),
    query: "does the diff satisfy the spec?",
    ...overrides
  }))

describe("ProgramJudge.groupFiles", () => {
  it.effect("partitions changed files by program regex, multi-matches included", () =>
    Effect.gen(function* () {
      const pack = yield* testPack("src/.*<NAME>.*\\.java")
      const grouped = groupFiles(
        pack,
        ["Payroll", "Billing"],
        [
          "src/PayrollService.java",
          "src/BillingService.java",
          "src/PayrollBillingBridge.java",
          "build.gradle"
        ]
      )
      assert.deepStrictEqual(grouped.byProgram["Payroll"], [
        "src/PayrollService.java",
        "src/PayrollBillingBridge.java"
      ])
      assert.deepStrictEqual(grouped.byProgram["Billing"], [
        "src/BillingService.java",
        "src/PayrollBillingBridge.java"
      ])
      assert.deepStrictEqual(grouped.unassigned, ["build.gradle"])
    })
  )
})

describe("ProgramJudge.judgeAllPrograms", () => {
  const modes: ReadonlyArray<JudgmentMode | undefined> = [undefined, "observe", "advise", "act"]
  for (const mode of modes) {
    it.effect(
      `judgment ${mode ?? "default"} runs the appropriate evaluator and records dimension outcomes`,
      () =>
        Effect.gen(function* () {
          const events = yield* makeCollectingFlowEvents
          const pack = yield* testPack("src/<NAME>\\.java")
          const { judge, calls } = yield* recordingJudge(fullMarks)
          const fake = yield* makeFakeJudgment() // Score 0, disagreeing with full marks.
          const options = yield* makeOptions({
            pack,
            judge,
            git: fakeGit(["src/Payroll.java"], () => "diff"),
            programs: ["Payroll"],
            judgment: { judgment: fake.judgment, ...(mode === undefined ? {} : { mode }) }
          })
          const result = yield* judgeAllPrograms(options).pipe(
            Effect.provideService(FlowEvents, events)
          )
          assert.strictEqual(result.isClean, mode !== "act")
          assert.strictEqual((yield* Ref.get(calls)).length, mode === "act" ? 0 : 1)
          const requests = yield* fake.recorded
          assert.strictEqual(requests.length, 1)
          assert.deepStrictEqual(requests[0]?.state, {
            query: options.query,
            context: "spec of Payroll",
            response: "diff"
          })
          const recorded = yield* events.recorded
          const observations = recorded.filter((event) => event._tag === "JudgmentObserved")
          assert.strictEqual(observations.length, mode === "act" ? 0 : 1)
          if (mode !== "act") {
            assert.deepStrictEqual(observations[0]?.outcome, { _tag: "ProgramJudge", score: 2 })
            assert.strictEqual(observations[0]?.consumer, "program-judge")
            assert.strictEqual(observations[0]?.key, "completeness")
            assert.deepStrictEqual(observations[0]?.state, (yield* fake.recorded)[0]?.state)
            assert.deepStrictEqual(
              observations[0]?.question,
              (yield* fake.recorded)[0]?.questions["completeness"]
            )
            assert.strictEqual(observations[0]?.judgmentIdentity, fake.judgment.identity)
            assert.deepStrictEqual(
              observations[0]?.answer,
              scoreAnswer(
                dimensionQuestion(options.dimensions[0]),
                { "0": 1, "1": 0, "2": 0 },
                origins.fake()
              )
            )
            assert.strictEqual(observations[0]?.mode, mode ?? "observe")
            assert.strictEqual(observations[0]?.decision, "act")
            assert.strictEqual(observations[0]?.certainty, 1)
            assert.strictEqual(observations[0]?.support, 1)
            assert.deepStrictEqual(observations[0]?.origin, origins.fake())
          }
          const advice = recorded.filter(
            (event) => event._tag === "Info" && event.message.includes("judgment program-judge")
          )
          assert.strictEqual(advice.length, mode === "advise" ? 1 : 0)
          if (mode === "advise") {
            const first = advice[0]
            assert.match(first?._tag === "Info" ? first.message : "", /completeness.*act.*score.*2/)
          }
          // Identical reruns reuse the verdict, without fabricating new observations.
          yield* judgeAllPrograms(options).pipe(Effect.provideService(FlowEvents, events))
          assert.strictEqual((yield* fake.recorded).length, 1)
        })
    )
  }

  it.effect("invalidates judgment verdicts when mode or checkpoint changes", () =>
    Effect.gen(function* () {
      const events = yield* makeCollectingFlowEvents
      const pack = yield* testPack("src/<NAME>\\.java")
      const { judge, calls } = yield* recordingJudge(fullMarks)
      const fake = yield* makeFakeJudgment()
      const options = yield* makeOptions({
        pack,
        judge,
        git: fakeGit(["src/Payroll.java"], () => "diff"),
        programs: ["Payroll"]
      })
      const acted = yield* judgeAllPrograms({
        ...options,
        judgment: { judgment: fake.judgment, mode: "act" }
      }).pipe(Effect.provideService(FlowEvents, events))
      const observed = yield* judgeAllPrograms({
        ...options,
        judgment: { judgment: fake.judgment }
      }).pipe(Effect.provideService(FlowEvents, events))
      assert.isFalse(acted.isClean)
      assert.isTrue(observed.isClean)
      yield* judgeAllPrograms({
        ...options,
        judgment: { judgment: { ...fake.judgment, identity: "new-checkpoint" } }
      }).pipe(Effect.provideService(FlowEvents, events))
      assert.strictEqual((yield* fake.recorded).length, 3)
      assert.strictEqual((yield* Ref.get(calls)).length, 2)
    })
  )

  it.effect("judges each active program against only its slice of the diff", () =>
    Effect.gen(function* () {
      const events = yield* makeCollectingFlowEvents
      const pack = yield* testPack("src/<NAME>\\.java")
      const { judge, calls } = yield* recordingJudge(fullMarks)
      const git = fakeGit(
        ["src/Payroll.java", "src/Billing.java"],
        (paths) => `diff of ${paths.join(",")}`
      )
      const options = yield* makeOptions({
        pack,
        judge,
        git,
        programs: ["Payroll", "Billing"]
      })
      const result = yield* judgeAllPrograms(options).pipe(
        Effect.provideService(FlowEvents, events)
      )
      assert.isTrue(result.isClean)
      const samples = yield* Ref.get(calls)
      assert.strictEqual(samples.length, 2)
      assert.strictEqual(samples[0]?.response, "diff of src/Payroll.java")
      assert.strictEqual(samples[0]?.context, "spec of Payroll")
      assert.strictEqual(samples[1]?.response, "diff of src/Billing.java")
    })
  )

  it.effect("judges the unassigned remainder once, against every spec", () =>
    Effect.gen(function* () {
      const events = yield* makeCollectingFlowEvents
      const pack = yield* testPack("src/<NAME>\\.java")
      const { judge, calls } = yield* recordingJudge(fullMarks)
      const git = fakeGit(
        ["src/Payroll.java", "build.gradle", "src/Shared.java"],
        (paths) => `diff of ${paths.join(",")}`
      )
      const options = yield* makeOptions({ pack, judge, git, programs: ["Payroll"] })
      yield* judgeAllPrograms(options).pipe(Effect.provideService(FlowEvents, events))
      const samples = yield* Ref.get(calls)
      assert.strictEqual(samples.length, 2)
      assert.strictEqual(samples[1]?.response, "diff of build.gradle,src/Shared.java")
      assert.strictEqual(samples[1]?.context, "spec of Payroll")
    })
  )

  it.effect("a spec'd program with no matching changed file is a Critical finding", () =>
    Effect.gen(function* () {
      const events = yield* makeCollectingFlowEvents
      const pack = yield* testPack("src/<NAME>\\.java")
      const { judge, calls } = yield* recordingJudge(fullMarks)
      const git = fakeGit(["src/Payroll.java"], (paths) => `diff of ${paths.join(",")}`)
      const options = yield* makeOptions({
        pack,
        judge,
        git,
        programs: ["Payroll", "Ledger"]
      })
      const result = yield* judgeAllPrograms(options).pipe(
        Effect.provideService(FlowEvents, events)
      )
      assert.isFalse(result.isClean)
      const critical = result.issues.find((issue) =>
        issue.title.includes("judge[Ledger]: spec'd but no implementation files changed")
      )
      assert.isDefined(critical)
      assert.strictEqual(critical?.severity, "Critical")
      assert.include(critical?.description ?? "", "program-files")
      // Ledger was reported, not judged.
      assert.strictEqual((yield* Ref.get(calls)).length, 1)
    })
  )

  it.effect("turns sub-bar dimensions into Critical issues named for the program", () =>
    Effect.gen(function* () {
      const events = yield* makeCollectingFlowEvents
      const pack = yield* testPack("src/<NAME>\\.java")
      const { judge } = yield* recordingJudge(subBar)
      const git = fakeGit(["src/Payroll.java"], () => "diff")
      const options = yield* makeOptions({ pack, judge, git, programs: ["Payroll"] })
      const result = yield* judgeAllPrograms(options).pipe(
        Effect.provideService(FlowEvents, events)
      )
      assert.strictEqual(result.issues.length, 1)
      assert.strictEqual(result.issues[0]?.title, "judge[Payroll]: completeness scored 1")
      assert.strictEqual(result.issues[0]?.description, "missing VAT rule")
    })
  )

  it.effect("reuses cached verdicts: unchanged content re-judges nothing", () =>
    Effect.gen(function* () {
      const events = yield* makeCollectingFlowEvents
      const pack = yield* testPack("src/<NAME>\\.java")
      const { judge, calls } = yield* recordingJudge(fullMarks)
      const git = fakeGit(["src/Payroll.java"], () => "stable diff")
      const options = yield* makeOptions({ pack, judge, git, programs: ["Payroll"] })
      const first = yield* judgeAllPrograms(options).pipe(Effect.provideService(FlowEvents, events))
      const second = yield* judgeAllPrograms(options).pipe(
        Effect.provideService(FlowEvents, events)
      )
      assert.deepStrictEqual(second, first)
      assert.strictEqual((yield* Ref.get(calls)).length, 1)
    })
  )
})

describe("ProgramJudge statuses", () => {
  const judged = (result: EvalResult, spec: string, seed: Readonly<Record<string, string>> = {}) =>
    Effect.gen(function* () {
      const events = yield* makeCollectingFlowEvents
      const { store: files } = yield* makeMemoryPlainFileStore(seed)
      const { judge, calls } = yield* recordingJudge(result)
      const options = yield* makeOptions({
        pack: yield* testPack("src/<NAME>\\.java"),
        judge,
        files,
        git: fakeGit(["src/Payroll.java"], () => "diff"),
        programs: ["Payroll", "Ledger"],
        specFor: () => Effect.succeed(spec)
      })
      const run = judgeAllPrograms(options).pipe(Effect.provideService(FlowEvents, events))
      const status = (label: string) =>
        lookupVerdict(
          { files, gateDir: "gate", pack: options.pack, programs: options.programs, current: {} },
          label
        ).pipe(Effect.map((stored) => stored?.status))
      return { run, files, calls, status }
    })

  it.effect("stores pass and fail, and calls a skipped program unknown", () =>
    Effect.gen(function* () {
      const green = yield* judged(fullMarks, "spec")
      assert.deepStrictEqual((yield* green.run).statuses, { Payroll: "pass", Ledger: "unknown" })
      assert.strictEqual(yield* green.status("Payroll"), "pass")
      assert.isUndefined(yield* green.status("Ledger"))
      const red = yield* judged(subBar, "spec")
      assert.strictEqual((yield* red.run).statuses["Payroll"], "fail")
    })
  )

  it.effect("forces truncated on a capped spec, keeps the findings, and remembers it", () =>
    Effect.gen(function* () {
      const huge = "x".repeat(defaultContextBudget + 1)
      const green = yield* judged(fullMarks, huge)
      assert.strictEqual((yield* green.run).statuses["Payroll"], "truncated")
      // The reused verdict made no call, so nothing was truncated this time.
      assert.strictEqual((yield* green.run).statuses["Payroll"], "truncated")
      assert.lengthOf(yield* Ref.get(green.calls), 1)
      const red = yield* judged(subBar, huge)
      const verdicts = yield* red.run
      assert.strictEqual(verdicts.statuses["Payroll"], "truncated")
      assert.include(
        verdicts.issues.map((issue) => issue.title),
        "judge[Payroll]: completeness scored 1"
      )
    })
  )

  it.effect("judges a truncated program again once the budget fits it", () =>
    Effect.gen(function* () {
      const run = yield* judged(fullMarks, "x".repeat(500))
      const withBudget = (value: string) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const previous = process.env.LLM4TS_CONTEXT_BUDGET
            process.env.LLM4TS_CONTEXT_BUDGET = value
            return previous
          }),
          () => run.run,
          (previous) =>
            Effect.sync(() => {
              if (previous === undefined) delete process.env.LLM4TS_CONTEXT_BUDGET
              else process.env.LLM4TS_CONTEXT_BUDGET = previous
            })
        )
      assert.strictEqual((yield* withBudget("100")).statuses["Payroll"], "truncated")
      assert.strictEqual((yield* withBudget("1000")).statuses["Payroll"], "pass")
      assert.strictEqual((yield* withBudget("2000")).statuses["Payroll"], "pass")
      assert.lengthOf(yield* Ref.get(run.calls), 2)
    })
  )

  it.effect("reads an entry without a status as unknown and judges it again", () =>
    Effect.gen(function* () {
      const first = yield* judged(fullMarks, "spec")
      yield* first.run
      const stored = (yield* first.files.read("gate/Payroll.json")) ?? ""
      const old = stored.replace(',"status":"pass"', "")
      assert.notStrictEqual(old, stored)
      const second = yield* judged(fullMarks, "spec", { "gate/Payroll.json": old })
      assert.strictEqual(yield* second.status("Payroll"), "unknown")
      yield* second.run
      assert.lengthOf(yield* Ref.get(second.calls), 1)
      assert.strictEqual(yield* second.status("Payroll"), "pass")
    })
  )

  it.effect("does not judge an empty spec", () =>
    Effect.gen(function* () {
      const blank = yield* judged(fullMarks, "  ")
      const verdicts = yield* blank.run
      assert.strictEqual(verdicts.statuses["Payroll"], "unknown")
      assert.isFalse(verdicts.isClean)
      assert.lengthOf(yield* Ref.get(blank.calls), 0)
    })
  )
})

describe("what a stored verdict covers", () => {
  const committed = {
    "src/Payroll.java": "p1",
    "src/PayrollHelper.java": "h1",
    "pom.xml": "x1",
    "README.md": "r1",
    "docs/specs/Payroll.md": "s1",
    "features/payroll.feature": "f1"
  }

  /** One repository whose committed files and diff the test moves along. */
  const repository = Effect.gen(function* () {
    const events = yield* makeCollectingFlowEvents
    const { store: files } = yield* makeMemoryPlainFileStore()
    const pack = yield* testPack("src/<NAME>.*\\.java")
    const { judge } = yield* recordingJudge(fullMarks)
    const programs = ["Payroll"]
    const judgeAt = (
      headBlobs: Readonly<Record<string, string>>,
      changed: ReadonlyArray<string>,
      options: { readonly dirty?: ReadonlyArray<string>; readonly judge?: Evaluator<Sample> } = {}
    ) =>
      Effect.gen(function* () {
        const base = yield* makeOptions({
          pack,
          judge: options.judge ?? judge,
          files,
          programs,
          git: {
            ...fakeGit(changed, (paths) =>
              paths.map((path) => `${path}@${headBlobs[path] ?? ""}`).join("\n")
            ),
            headBlobs: Effect.succeed(headBlobs),
            uncommittedFiles: Effect.succeed(options.dirty ?? [])
          }
        })
        return yield* judgeAllPrograms(base).pipe(Effect.provideService(FlowEvents, events))
      })
    const lookup = (current: Readonly<Record<string, string>>, label = "Payroll") =>
      lookupVerdict({ files, gateDir: "gate", pack, programs, current }, label)
    return { judgeAt, lookup }
  })
  const all = Object.keys(committed)

  it.effect("holds while nothing it covers changed, and names what did", () =>
    Effect.gen(function* () {
      const { judgeAt, lookup } = yield* repository
      yield* judgeAt(committed, all)
      assert.deepStrictEqual(yield* lookup(committed), { status: "pass", uncovered: [] })
      const { "src/PayrollHelper.java": _removed, ...without } = committed
      const cases: ReadonlyArray<readonly [Readonly<Record<string, string>>, string]> = [
        [{ ...committed, "src/Payroll.java": "p2" }, "src/Payroll.java"],
        [{ ...committed, "src/Payroll.java": "uncommitted" }, "src/Payroll.java"],
        [{ ...committed, "src/PayrollNew.java": "n1" }, "src/PayrollNew.java"],
        [without, "src/PayrollHelper.java"],
        [{ ...committed, "docs/specs/Payroll.md": "s2" }, "docs/specs/Payroll.md"],
        [{ ...committed, "docs/specs/decisions.md": "d1" }, "docs/specs/decisions.md"],
        [{ ...committed, "features/payroll.feature": "f2" }, "features/payroll.feature"]
      ]
      for (const [current, path] of cases) {
        assert.deepStrictEqual(
          yield* lookup(current),
          { status: "unknown", uncovered: [path] },
          path
        )
      }
    })
  )

  it.effect("ignores the flows' own records and another pass's files", () =>
    Effect.gen(function* () {
      const { judgeAt, lookup } = yield* repository
      yield* judgeAt(committed, all)
      const unrelated = {
        ...committed,
        "docs/modernization/gate/Payroll.json": "g1",
        "docs/specs/fixes/fix-Payroll.md": "g1",
        "README.md": "r2"
      }
      assert.strictEqual((yield* lookup(unrelated))?.status, "pass")
      assert.strictEqual((yield* lookup(unrelated, "unassigned"))?.status, "pass")
      const pom = { ...committed, "pom.xml": "x2" }
      assert.strictEqual((yield* lookup(pom))?.status, "pass")
      assert.deepStrictEqual(yield* lookup(pom, "unassigned"), {
        status: "unknown",
        uncovered: ["pom.xml"]
      })
    })
  )

  it.effect("does not let a small diff vouch for code it did not contain", () =>
    Effect.gen(function* () {
      const { judgeAt, lookup } = yield* repository
      // Already merged and never judged: the follow-up only touched the helper.
      yield* judgeAt(committed, ["src/PayrollHelper.java"])
      assert.deepStrictEqual(yield* lookup(committed), {
        status: "unknown",
        uncovered: ["src/Payroll.java"]
      })
      // Judged from before the implementation, everything is covered.
      yield* judgeAt(committed, all)
      assert.strictEqual((yield* lookup(committed))?.status, "pass")
      // A later small diff keeps what the passing verdict covered.
      const next = { ...committed, "src/PayrollHelper.java": "h2" }
      yield* judgeAt(next, ["src/PayrollHelper.java"])
      assert.strictEqual((yield* lookup(next))?.status, "pass")
    })
  )

  it.effect("carries nothing over from a verdict that failed", () =>
    Effect.gen(function* () {
      const { judgeAt, lookup } = yield* repository
      const failing = yield* recordingJudge(subBar)
      yield* judgeAt(committed, all, { judge: failing.judge })
      const next = { ...committed, "src/PayrollHelper.java": "h2" }
      yield* judgeAt(next, ["src/PayrollHelper.java"])
      assert.deepStrictEqual((yield* lookup(next))?.uncovered, ["src/Payroll.java"])
    })
  )

  it.effect("does not cover a file that had uncommitted edits when it was judged", () =>
    Effect.gen(function* () {
      const { judgeAt, lookup } = yield* repository
      yield* judgeAt(committed, all, { dirty: ["src/Payroll.java"] })
      assert.deepStrictEqual((yield* lookup(committed))?.uncovered, ["src/Payroll.java"])
    })
  )

  it.effect("judges from the named commit, and refuses a name that is none", () =>
    Effect.gen(function* () {
      const git = {
        ...fakeGit([], () => ""),
        resolveCommit: (revision: string) =>
          Effect.succeed(revision === "v1" ? "abc123" : undefined)
      }
      assert.strictEqual(yield* judgeBase(git, undefined), "main")
      assert.strictEqual(yield* judgeBase(git, "v1"), "abc123")
      const error = yield* Effect.flip(judgeBase(git, "nope"))
      assert.strictEqual(error._tag, "Aborted")
      assert.include(error.message, "LLM4TS_JUDGE_BASE names no commit: nope")
    })
  )
})

describe("ProgramJudge.unimplemented", () => {
  it("is clean for an empty program list", () => {
    assert.isTrue(unimplemented([]).isClean)
  })
})

describe("ProgramJudge.withJudgment", () => {
  it.effect(
    "returns the complete generative result and observes each answered dimension, including held answers",
    () =>
      Effect.gen(function* () {
        const rubric = [
          Dimension.make({ name: "correctness", rubric: "Correct" }),
          Dimension.make({ name: "safety", rubric: "Safe" }),
          Dimension.make({ name: "missing", rubric: "Missing" })
        ]
        const result = EvalResult.make({
          scores: rubric.map((dimension) =>
            DimensionScore.make({ name: dimension.name, score: 2, reasoning: "generative reason" })
          ),
          summary: "generative summary"
        })
        const answer = scoreAnswer(
          dimensionQuestion(rubric[0] ?? Dimension.make({ name: "x", rubric: "x" })),
          { "0": 1 },
          origins.llm("logprobs"),
          0.1
        )
        const fake = yield* makeFakeJudgment({
          answers: { correctness: answer },
          failures: { missing: "no answer" }
        })
        const events = yield* makeCollectingFlowEvents
        const { judge } = yield* recordingJudge(result)
        const scored = yield* withJudgment(
          judge,
          rubric,
          { judgment: fake.judgment },
          events
        ).evaluate(Sample.make({ response: "diff" }))
        assert.strictEqual(scored, result)
        const observations = (yield* events.recorded).filter(
          (event) => event._tag === "JudgmentObserved"
        )
        assert.deepStrictEqual(
          observations.map((event) => event.key),
          ["correctness", "safety"]
        )
        assert.deepStrictEqual(
          observations.map((event) => event.outcome),
          [
            { _tag: "ProgramJudge", score: 2 },
            { _tag: "ProgramJudge", score: 2 }
          ]
        )
        assert.strictEqual(observations[0]?.decision, "hold")
        assert.strictEqual(observations[0]?.support, 0.1)
      })
  )

  it.effect(
    "keeps the generative result on backend failure in observe/advise, but propagates it in act",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeJudgment()
        const broken = {
          ...fake.judgment,
          judge: () =>
            Effect.fail(JudgmentBackendError.make({ backend: "fake", message: "unavailable" }))
        }
        const events = yield* makeCollectingFlowEvents
        const { judge, calls } = yield* recordingJudge(fullMarks)
        for (const mode of ["observe", "advise", "act"] satisfies ReadonlyArray<JudgmentMode>) {
          const result = yield* withJudgment(judge, dimensions, { judgment: broken, mode }, events)
            .evaluate(Sample.make({ response: "diff" }))
            .pipe(Effect.result)
          if (result._tag === "Success") {
            assert.notStrictEqual(mode, "act")
            assert.strictEqual(result.success, fullMarks)
          } else {
            assert.strictEqual(mode, "act")
            assert.strictEqual(result.failure._tag, "ProviderError")
          }
        }
        assert.strictEqual((yield* Ref.get(calls)).length, 2)
        assert.isFalse((yield* events.recorded).some((event) => event._tag === "JudgmentObserved"))
      })
  )
})
