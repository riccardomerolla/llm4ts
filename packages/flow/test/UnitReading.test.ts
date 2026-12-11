import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { InvalidRequestError, ParseError } from "@llm4ts/core/Errors"
import { unsupportedScoreLabels } from "@llm4ts/core/LabelScoring"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import { ConnectorCapabilities, TokenUsage } from "@llm4ts/core/Models"
import { makeProcessExecutor, ProcessResult } from "@llm4ts/core/ProcessExecutor"
import type { FlowContextShape } from "@llm4ts/flow/FlowContext"
import { FlowAborted } from "@llm4ts/flow/FlowError"
import { makeCollectingFlowEvents } from "@llm4ts/flow/FlowEvents"
import type { GitHubToolShape } from "@llm4ts/flow/GitHubTool"
import {
  decodeBrief,
  unitDir,
  unitExitCode,
  unitResultPath,
  UnitResult,
  type ExploreBrief,
  type ReadingBrief,
  type ReviewBrief
} from "@llm4ts/flow/Unit"
import { runReadingUnit } from "@llm4ts/flow/UnitRun"
import { makeMemoryCheckout, type MemoryCheckout } from "./support/MemoryCheckout.ts"

const root = "/repo"
const idle = Effect.fail(FlowAborted.make({ message: "unused in test" }))
const unused = InvalidRequestError.make({ message: "unused in test" })
const hosting: GitHubToolShape = {
  createPr: () => idle,
  readIssue: () => idle,
  readIssueComments: () => idle,
  writeIssueComment: () => idle,
  editIssueComment: () => idle,
  writePrComment: () => idle,
  updatePr: () => idle,
  prChecks: () => idle,
  viewOpenPr: idle,
  mergePr: () => idle,
  listIssues: () => idle,
  createIssue: () => idle,
  editIssueLabels: () => idle,
  assignIssue: () => idle,
  closeIssue: () => idle
}

const initial = {
  "README.md": "# calc\n",
  "calc.mjs": "export const add = (a, b) => a + b\nexport const multiply = (a, b) => a * b\n"
}

const diff = [
  "diff --git a/calc.mjs b/calc.mjs",
  "--- a/calc.mjs",
  "+++ b/calc.mjs",
  "@@ -1 +1,2 @@",
  " export const add = (a, b) => a + b",
  "+export const multiply = (a, b) => a * b"
].join("\n")

/** git in a repository where `main..feature` is one commit over `base`, and `ghost` is nothing. */
const gitAnswering = (calls: Ref.Ref<ReadonlyArray<ReadonlyArray<string>>>) =>
  makeProcessExecutor({
    run: (argv) =>
      Effect.gen(function* () {
        yield* Ref.update(calls, (all) => [...all, argv])
        const ok = (lines: ReadonlyArray<string>) =>
          ProcessResult.make({ stdout: lines, exitCode: 0 })
        const args = argv.slice(1).join(" ")
        const shas: Record<string, string> = {
          "main^{commit}": "aaa111",
          "feature^{commit}": "bbb222",
          "bbb222^^{commit}": "aaa111"
        }
        for (const [revision, sha] of Object.entries(shas)) {
          if (args === `rev-parse --verify --quiet ${revision}`) return ok([sha])
        }
        if (args.startsWith("rev-parse")) return ProcessResult.make({ stdout: [], exitCode: 1 })
        if (args === "merge-base aaa111 bbb222") return ok(["aaa111"])
        if (args === "diff --name-only --no-renames aaa111 bbb222") return ok(["calc.mjs"])
        if (args === "diff --no-color --no-ext-diff aaa111 bbb222") return ok(diff.split("\n"))
        if (args.startsWith("log")) return ok(["bbb222 Add multiply to calc.mjs"])
        return ProcessResult.make({ stdout: [], stderr: [`unexpected: ${args}`], exitCode: 128 })
      }),
    runStreaming: () => Stream.empty
  })

/** A seat whose structured replies come from `reply`, counting its calls and their prompts. */
const seatReplying = (reply: (prompt: string, call: number) => unknown) =>
  Effect.gen(function* () {
    const prompts = yield* Ref.make<ReadonlyArray<string>>([])
    const usage = TokenUsage.make({ prompt: 10, completion: 5, total: 15 })
    const answer = <A, E, RD, RE>(prompt: string, schema: Schema.ConstraintCodec<A, E, RD, RE>) =>
      Effect.gen(function* () {
        const call = (yield* Ref.updateAndGet(prompts, (all) => [...all, prompt])).length
        const value = reply(prompt, call)
        if (typeof value === "string") {
          return yield* ParseError.make({ message: value, raw: value })
        }
        return yield* Schema.decodeUnknownEffect(schema)(value).pipe(Effect.orDie)
      })
    const service: LlmServiceShape = {
      executeStream: () => Stream.empty,
      executeStreamWithHistory: () => Stream.empty,
      executeStructured: (prompt, schema) => answer(prompt, schema),
      executeStructuredWithUsage: (prompt, schema) =>
        Effect.map(answer(prompt, schema), (value) => [value, usage, "model"] as const),
      scoreLabels: unsupportedScoreLabels,
      isAvailable: Effect.succeed(true)
    }
    return { service, prompts: Ref.get(prompts) }
  })

const judgeGiving = (meets: number) =>
  seatReplying(() => ({
    scores: [
      { name: "meets", score: meets, reasoning: meets < 2 ? "multiply is not tested" : "met" },
      { name: "scope", score: 2, reasoning: "" },
      { name: "quality", score: 2, reasoning: "" }
    ]
  }))

const run = (
  checkout: MemoryCheckout,
  brief: ReadingBrief,
  seats: { readonly coder: LlmServiceShape; readonly judge: LlmServiceShape }
) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
    const events = yield* makeCollectingFlowEvents
    const context: FlowContextShape = {
      reasoning: seats.judge,
      coder: seats.coder,
      judge: seats.judge,
      git: checkout.git,
      hosting,
      events,
      reviewers: [],
      coderCapabilities: ConnectorCapabilities.make({}),
      userPrompt: "",
      workDir: root,
      workspace: root
    }
    const result = yield* runReadingUnit({
      brief,
      context,
      files: checkout.files,
      processes: gitAnswering(calls),
      runId: "run-1",
      spent: Effect.succeed({ prompt: 0, completion: 0, total: 0, byAgent: {}, estimated: false })
    })
    return { result, git: yield* Ref.get(calls), events: yield* events.recorded }
  })

const resultFile = (checkout: MemoryCheckout, id: string) =>
  Effect.flatMap(checkout.files.read(unitResultPath(unitDir(root, id))), (text) =>
    text === undefined
      ? Effect.succeed(undefined)
      : Schema.decodeUnknownEffect(Schema.fromJsonString(UnitResult))(text)
  )

const review: ReviewBrief = { kind: "review", id: "review-multiply", commits: "main..feature" }
const clean = { issues: [], summary: "clean" }

describe("a review unit", () => {
  it.effect("passes a range the lenses and the judge accept, and writes nothing", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const lenses = yield* seatReplying(() => clean)
      const judge = yield* judgeGiving(2)

      const { result, git } = yield* run(checkout, review, {
        coder: lenses.service,
        judge: judge.service
      })

      assert.strictEqual(result.verdict, "pass")
      assert.strictEqual(unitExitCode(result), 0)
      assert.deepStrictEqual(result.verdict === "pass" && result.reviewed, {
        from: "aaa111",
        to: "bbb222",
        files: ["calc.mjs"]
      })
      assert.strictEqual(result.rounds, 1)
      // Every lens of the minimal set read the diff on the reader seat.
      const prompts = yield* lenses.prompts
      assert.strictEqual(prompts.length, 4)
      assert.isTrue(prompts.every((prompt) => prompt.includes("+export const multiply")))
      assert.include((yield* judge.prompts)[0] ?? "", "Add multiply to calc.mjs")
      // Git was only asked to read: no checkout, no commit, no stash.
      assert.isTrue(
        git.every((argv) => ["rev-parse", "merge-base", "diff", "log"].includes(argv[1] ?? ""))
      )
      assert.deepStrictEqual(yield* checkout.commits, [])
      assert.deepStrictEqual(yield* checkout.git.uncommittedFiles, [])
      assert.deepStrictEqual(yield* resultFile(checkout, review.id), result)
    })
  )

  it.effect("fails on a lens's blocking finding, naming the lens and the line", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const lenses = yield* seatReplying((prompt) =>
        prompt.includes("find reasons this change does not work")
          ? {
              issues: [
                {
                  severity: "Critical",
                  title: "multiply has no test",
                  description: "nothing covers multiply(5, 0)",
                  file: "calc.mjs",
                  line: 2
                }
              ],
              summary: "one problem"
            }
          : clean
      )
      const judge = yield* judgeGiving(2)

      const { result } = yield* run(checkout, review, {
        coder: lenses.service,
        judge: judge.service
      })

      assert.strictEqual(result.verdict, "fail")
      assert.strictEqual(unitExitCode(result), 1)
      assert.deepStrictEqual(
        result.findings.map((finding) => [finding.title, finding.file, finding.line]),
        [["adversarial: multiply has no test", "calc.mjs", 2]]
      )
    })
  )

  it.effect("fails when the judge scores the change below what its commits say", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const lenses = yield* seatReplying(() => clean)
      const judge = yield* judgeGiving(1)

      const { result } = yield* run(checkout, review, {
        coder: lenses.service,
        judge: judge.service
      })

      assert.strictEqual(result.verdict, "fail")
      assert.deepStrictEqual(
        result.verdict === "fail" && result.judge.map((d) => d.score),
        [1, 2, 2]
      )
      assert.deepStrictEqual(
        result.findings.map((finding) => [finding.source, finding.severity]),
        [["judge", "Critical"]]
      )
    })
  )

  it.effect("ends failed, without calling an agent, on commits that do not resolve", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const lenses = yield* seatReplying(() => clean)
      const judge = yield* judgeGiving(2)

      const { result } = yield* run(
        checkout,
        { ...review, commits: "ghost" },
        { coder: lenses.service, judge: judge.service }
      )

      assert.strictEqual(result.verdict, "failed")
      assert.strictEqual(unitExitCode(result), 3)
      assert.include(result.verdict === "failed" ? result.reason : "", "ghost is not a commit")
      assert.lengthOf(yield* lenses.prompts, 0)
      assert.lengthOf(yield* judge.prompts, 0)
    })
  )

  it.effect("returns a finished review again with no agent called", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const lenses = yield* seatReplying(() => clean)
      const judge = yield* judgeGiving(2)
      const seats = { coder: lenses.service, judge: judge.service }
      const first = yield* run(checkout, review, seats)

      const again = yield* run(checkout, review, seats)

      assert.deepStrictEqual(again.result, first.result)
      assert.lengthOf(yield* lenses.prompts, 4)
      assert.isTrue(
        again.events.some((event) => JSON.stringify(event).includes("already pass; nothing runs"))
      )
    })
  )

  it.effect("refuses another brief under the same id", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const lenses = yield* seatReplying(() => clean)
      const judge = yield* judgeGiving(2)
      const seats = { coder: lenses.service, judge: judge.service }
      yield* run(checkout, review, seats)

      const error = yield* Effect.flip(run(checkout, { ...review, commits: "main" }, seats))

      assert.strictEqual(error._tag, "UnitBriefChanged")
    })
  )
})

describe("a review brief", () => {
  it.effect("names one commit or a from..to range, never a flag, a path or a triple dot", () =>
    Effect.gen(function* () {
      const decodes = (commits: string) =>
        Effect.map(
          Effect.exit(decodeBrief(JSON.stringify({ kind: "review", id: "r", commits }))),
          (exit) => exit._tag === "Success"
        )
      for (const good of ["abc123", "HEAD~2", "main..feature", "origin/main..HEAD", "@{u}..HEAD"]) {
        assert.isTrue(yield* decodes(good), good)
      }
      for (const bad of ["", "--output=x", "a...b", "a..", "HEAD:calc.mjs", "a b", "a..b..c"]) {
        assert.isFalse(yield* decodes(bad), bad)
      }
    })
  )
})

const explore: ExploreBrief = {
  kind: "explore",
  id: "where-multiply",
  question: "Where is multiply defined?"
}

const anchored = {
  answer: "multiply is the second export of calc.mjs.",
  anchors: [{ path: "calc.mjs", line: 2, note: "export const multiply" }]
}

describe("an explore unit", () => {
  it.effect("answers with anchors that exist in the checkout", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const reader = yield* seatReplying(() => anchored)
      const judge = yield* judgeGiving(2)

      const { result } = yield* run(checkout, explore, {
        coder: reader.service,
        judge: judge.service
      })

      assert.strictEqual(result.verdict, "answered")
      assert.strictEqual(unitExitCode(result), 0)
      assert.deepStrictEqual(result.verdict === "answered" && result.answer, anchored)
      assert.strictEqual(result.rounds, 1)
      assert.include((yield* reader.prompts)[0] ?? "", "Where is multiply defined?")
      assert.deepStrictEqual(yield* checkout.git.uncommittedFiles, [])
    })
  )

  it.effect("asks again with what was wrong when an anchor does not exist", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const reader = yield* seatReplying((_prompt, call) =>
        call === 1
          ? {
              answer: "In calc.mjs and lib.mjs.",
              anchors: [
                { path: "calc.mjs", line: 9, note: "past the end" },
                { path: "lib.mjs", line: 1, note: "no such file" },
                { path: "../etc/passwd", line: 1, note: "outside" }
              ]
            }
          : anchored
      )
      const judge = yield* judgeGiving(2)

      const { result } = yield* run(checkout, explore, {
        coder: reader.service,
        judge: judge.service
      })

      assert.strictEqual(result.verdict, "answered")
      assert.strictEqual(result.rounds, 2)
      const retry = (yield* reader.prompts)[1] ?? ""
      assert.include(retry, "calc.mjs:9: the file has 2 line(s)")
      assert.include(retry, "lib.mjs:1: no such file")
      assert.include(retry, "../etc/passwd:1: the path must be inside the repository")
    })
  )

  it.effect("ends failed when no answer is anchored within its rounds", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const reader = yield* seatReplying(() => "I think it is somewhere in calc")
      const judge = yield* judgeGiving(2)

      const { result } = yield* run(
        checkout,
        { ...explore, limits: { fixRounds: 2 } },
        { coder: reader.service, judge: judge.service }
      )

      assert.strictEqual(result.verdict, "failed")
      assert.strictEqual(unitExitCode(result), 3)
      assert.include(result.verdict === "failed" ? result.reason : "", "after 2 attempt(s)")
      assert.lengthOf(yield* reader.prompts, 2)
    })
  )

  it.effect("does not take an LLM failure for a verdict", () =>
    Effect.gen(function* () {
      const checkout = yield* makeMemoryCheckout(root, initial)
      const judge = yield* judgeGiving(2)
      const broken: LlmServiceShape = {
        ...judge.service,
        executeStructuredWithUsage: () => Effect.fail(unused)
      }

      const error = yield* Effect.flip(
        run(checkout, explore, { coder: broken, judge: judge.service })
      )

      assert.strictEqual(error._tag, "Llm")
      assert.isUndefined(yield* resultFile(checkout, explore.id))
    })
  )
})
