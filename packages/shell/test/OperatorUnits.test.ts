import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { TestClock } from "effect/testing"
import { makeControlInbox } from "@llm4ts/flow/Control"
import { OperatorRun, type OperatorRunState } from "@llm4ts/flow/OperatorSchemas"
import { makeMemoryPlainFileStore } from "@llm4ts/flow/Persistence"
import {
  encodeUnitResult,
  noCost,
  type CodeBrief,
  type UnitBrief,
  type UnitResult
} from "@llm4ts/flow/Unit"
import type { DiscoveredFlow } from "@llm4ts/shell/FlowCatalog"
import { actHandlers, waitHandlers } from "@llm4ts/shell/OperatorActTools"
import type { OperatorConfig } from "@llm4ts/shell/OperatorConfig"
import { readHandlers, type OperatorDeps } from "@llm4ts/shell/OperatorTools"
import type { RunSupervisorShape, StartRun } from "@llm4ts/shell/RunSupervisor"

/**
 * The unit tools of the operator server (ADR 0066 decision 11) over a
 * supervisor fake and a memory store: what a start passes on, which paths a
 * client may name, and how a run's result file becomes its outcome.
 */

const t0 = 1_790_000_000_000
const context = { preliminary: () => Effect.void, modelOutput: () => Effect.void }

const config: OperatorConfig = {
  transport: { _tag: "stdio" },
  repos: [{ id: "app", path: "/repo" }],
  allowRun: true,
  allowApprove: false,
  parallelRuns: 1
}

const flows: ReadonlyArray<DiscoveredFlow> = [
  { name: "unit", path: "/flows/unit.js", tier: "builtin", shadows: [] }
]

const brief = (id: string, over: Partial<CodeBrief> = {}): CodeBrief => ({
  kind: "code",
  id,
  goal: "Add multiply",
  acceptance: ["multiply(3, 4) returns 12"],
  owned: ["calc.mjs"],
  gates: [["node", "--test"]],
  ...over
})

const unitRun = (
  runId: string,
  id: string,
  fields: {
    readonly state?: OperatorRunState
    readonly exitCode?: number
    readonly checkout?: string
    readonly swarm?: string
    readonly kind?: UnitBrief["kind"]
  } = {}
) =>
  new OperatorRun({
    runId,
    repo: "app",
    flow: "unit",
    args: [],
    knobs: {},
    startedAt: t0,
    pid: 900,
    tracePath: `${fields.checkout ?? "/repo"}/.llm4ts/trace-${runId}.jsonl`,
    logDir: `/state/llm4ts/mcp/app/runs/${runId}`,
    state: fields.state ?? "running",
    ...(fields.exitCode === undefined ? {} : { exitCode: fields.exitCode }),
    ...(fields.checkout === undefined ? {} : { checkout: fields.checkout }),
    unit: {
      id,
      kind: fields.kind ?? "code",
      ...(fields.swarm === undefined ? {} : { swarm: fields.swarm })
    }
  })

const accepted = (id: string, runId: string): UnitResult => ({
  kind: "code",
  verdict: "accepted",
  id,
  runId,
  base: "base",
  findings: [],
  rounds: 1,
  cost: noCost,
  gates: [],
  judge: [],
  frozen: [],
  changed: ["calc.mjs"],
  commit: "c0ffee"
})

const resultText = (result: UnitResult) => Effect.orDie(encodeUnitResult(result))

/** A supervisor that records each start and holds runs a test sets. */
const registry = (initial: ReadonlyArray<OperatorRun> = []) => {
  const runs = new Map(initial.map((run) => [run.runId, run]))
  const started: Array<StartRun> = []
  const shape: RunSupervisorShape = {
    start: (request) =>
      Effect.sync(() => {
        started.push(request)
        const run = new OperatorRun({
          runId: `op-u${started.length}`,
          repo: request.repo.id,
          flow: request.flow.name,
          args: [],
          knobs: request.knobs,
          startedAt: t0,
          pid: 800 + started.length,
          logDir: `/state/llm4ts/mcp/app/runs/op-u${started.length}`,
          state: "running"
        })
        runs.set(run.runId, run)
        return run
      }),
    stop: () => Effect.die("unused"),
    get: (runId) => Effect.sync(() => runs.get(runId)),
    list: () => Effect.sync(() => [...runs.values()])
  }
  const set = (run: OperatorRun) => {
    runs.set(run.runId, run)
  }
  return { shape, started, set }
}

const setup = (
  options: {
    readonly runs?: ReadonlyArray<OperatorRun>
    readonly files?: Readonly<Record<string, string>>
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly config?: OperatorConfig
  } = {}
) =>
  Effect.gen(function* () {
    const memory = yield* makeMemoryPlainFileStore(options.files ?? {})
    const supervisor = registry(options.runs)
    const deps: OperatorDeps = {
      config: options.config ?? config,
      files: memory.store,
      listFiles: () => [],
      listTraces: () => [],
      listEpics: () => [],
      transcripts: { read: () => Effect.succeed(undefined), list: () => [] },
      supervisor: supervisor.shape,
      doctor: Effect.die("unused"),
      roster: () => Effect.die("unused"),
      probe: () => Effect.succeed(false),
      flows: () => Effect.succeed(flows),
      now: Effect.succeed(t0),
      environment: options.environment ?? {},
      control: () => makeControlInbox({ files: memory.store, root: "/state/control" }),
      // git lists the repository and two worktrees; /link/wt-a is a link to the first.
      worktrees: () => Effect.succeed(["/repo", "/repo.worktrees/a", "/repo.worktrees/b"]),
      realPath: (path) =>
        path === "/link/wt-a"
          ? "/repo.worktrees/a"
          : path.startsWith("/repo") || path.startsWith("/elsewhere")
            ? path
            : undefined
    }
    return { deps, memory, supervisor }
  })

describe("start_unit", () => {
  it.effect("starts the unit flow on the brief, in the repository or a worktree git lists", () =>
    Effect.gen(function* () {
      const { deps, supervisor } = yield* setup()
      const act = actHandlers(deps)

      const here = yield* act.start_unit({ brief: brief("multiply") }, context)
      const there = yield* act.start_unit(
        { path: "/link/wt-a", brief: brief("divide"), answer: "use /", requestId: "r-1" },
        context
      )
      const main = yield* act.start_unit({ path: "/repo", brief: brief("modulo") }, context)

      assert.deepStrictEqual(here, {
        runId: "op-u1",
        unit: "multiply",
        checkout: "/repo",
        pid: 801
      })
      assert.deepStrictEqual(there, {
        runId: "op-u2",
        unit: "divide",
        checkout: "/repo.worktrees/a",
        pid: 802
      })
      assert.strictEqual(main.checkout, "/repo")
      const [first, second, third] = supervisor.started
      assert.deepStrictEqual(first?.flow, { name: "unit", path: "/flows/unit.js" })
      assert.deepStrictEqual(first?.knobs, {})
      assert.isUndefined(first?.checkout)
      assert.deepStrictEqual(first?.unit, { brief: brief("multiply") })
      assert.strictEqual(second?.checkout, "/repo.worktrees/a")
      assert.deepStrictEqual(second?.unit, { brief: brief("divide"), answer: "use /" })
      assert.deepStrictEqual(second?.knobs, { requestId: "r-1" })
      assert.isUndefined(third?.checkout)
    })
  )

  it.effect("refuses any path git does not list, and every refusal is before the supervisor", () =>
    Effect.gen(function* () {
      const { deps, supervisor } = yield* setup()
      const act = actHandlers(deps)
      for (const path of ["/elsewhere/app", "repo.worktrees/a", "/missing/wt", "/repo/../etc"]) {
        const refused = yield* Effect.flip(act.start_unit({ path, brief: brief("m") }, context))
        assert.strictEqual(refused._tag, "UnknownCheckout")
        assert.include(refused.message, "is not a checkout of app")
      }
      const pack = yield* Effect.flip(
        act.start_unit({ brief: brief("m", { pack: "../../etc" }) }, context)
      )
      assert.strictEqual(pack._tag, "InvalidKnob")
      const coder = yield* Effect.flip(
        act.start_unit({ brief: brief("m", { coder: "--yolo" }) }, context)
      )
      assert.strictEqual(coder._tag, "InvalidKnob")
      const repo = yield* Effect.flip(act.start_unit({ repo: "other", brief: brief("m") }, context))
      assert.strictEqual(repo._tag, "UnknownRepo")
      assert.deepStrictEqual(supervisor.started, [])
    })
  )

  it.effect("is refused to a unit's own agents and without --allow-run", () =>
    Effect.gen(function* () {
      const nested = yield* setup({ environment: { LLM4TS_UNIT: "outer" } })
      const refused = yield* Effect.flip(
        actHandlers(nested.deps).start_unit({ brief: brief("m") }, context)
      )
      assert.strictEqual(refused._tag, "UnitNested")
      const many = yield* Effect.flip(
        actHandlers(nested.deps).start_units({ units: [{ brief: brief("m") }] }, context)
      )
      assert.strictEqual(many._tag, "UnitNested")

      const closed = yield* setup({ config: { ...config, allowRun: false } })
      const notAllowed = yield* Effect.flip(
        actHandlers(closed.deps).start_unit({ brief: brief("m") }, context)
      )
      assert.strictEqual(notAllowed._tag, "NotAllowed")
      assert.deepStrictEqual([...nested.supervisor.started, ...closed.supervisor.started], [])
    })
  )
})

describe("start_units", () => {
  it.effect("starts each brief in turn and names the ones refused, without stopping", () =>
    Effect.gen(function* () {
      const { deps, supervisor } = yield* setup()
      const out = yield* actHandlers(deps).start_units(
        {
          units: [
            { path: "/repo.worktrees/a", brief: brief("a") },
            { path: "/elsewhere", brief: brief("lost") },
            { path: "/repo.worktrees/b", brief: brief("b") }
          ]
        },
        context
      )
      assert.deepStrictEqual(
        out.started.map((unit) => [unit.unit, unit.checkout]),
        [
          ["a", "/repo.worktrees/a"],
          ["b", "/repo.worktrees/b"]
        ]
      )
      assert.deepStrictEqual(
        out.refused.map((refusal) => [refusal.unit, refusal.error]),
        [["lost", "UnknownCheckout"]]
      )
      assert.strictEqual(supervisor.started.length, 2)
    })
  )
})

describe("units_wait and unit_result", () => {
  const resultPath = (checkout: string, id: string) => `${checkout}/.llm4ts/units/${id}/result.json`

  it.effect("returns the first unit to settle, with the runs still pending", () =>
    Effect.gen(function* () {
      const { deps, memory } = yield* setup({
        runs: [
          unitRun("op-a", "a", { checkout: "/repo.worktrees/a" }),
          unitRun("op-b", "b", { checkout: "/repo.worktrees/b" })
        ]
      })
      const wait = waitHandlers(deps)
      const fiber = yield* Effect.forkChild(wait.units_wait({ runIds: ["op-a", "op-b"] }, context))
      yield* TestClock.adjust("500 millis")
      assert.isUndefined(fiber.pollUnsafe())
      yield* memory.store.writeAtomic(
        resultPath("/repo.worktrees/b", "b"),
        yield* resultText(accepted("b", "op-b"))
      )
      yield* TestClock.adjust("500 millis")
      const waited = yield* Fiber.join(fiber)
      assert.strictEqual(waited.settled?.runId, "op-b")
      assert.strictEqual(waited.settled?.result?.verdict, "accepted")
      assert.deepStrictEqual(waited.pending, ["op-a"])
      assert.include(waited.summary, "unit b (code): accepted")

      const one = yield* wait.unit_result({ runId: "op-a" }, context)
      assert.strictEqual(one.state, "running")
      assert.isUndefined(one.result)
    })
  )

  it.effect("keeps a run that settled at the same time pending, so the next call returns it", () =>
    Effect.gen(function* () {
      const { deps, memory } = yield* setup({
        runs: [
          unitRun("op-a", "a", { checkout: "/repo.worktrees/a" }),
          unitRun("op-b", "b", { checkout: "/repo.worktrees/b" })
        ]
      })
      for (const [checkout, id, runId] of [
        ["/repo.worktrees/a", "a", "op-a"],
        ["/repo.worktrees/b", "b", "op-b"]
      ] as const) {
        yield* memory.store.writeAtomic(
          resultPath(checkout, id),
          yield* resultText(accepted(id, runId))
        )
      }
      const wait = waitHandlers(deps)
      const first = yield* wait.units_wait({ runIds: ["op-a", "op-b"] }, context)
      assert.strictEqual(first.settled?.runId, "op-a")
      assert.deepStrictEqual(first.pending, ["op-b"])
      const second = yield* wait.units_wait({ runIds: first.pending }, context)
      assert.strictEqual(second.settled?.runId, "op-b")
      assert.deepStrictEqual(second.pending, [])
    })
  )

  it.effect("times out with every run pending, and knows only units it started", () =>
    Effect.gen(function* () {
      const { deps } = yield* setup({ runs: [unitRun("op-a", "a")] })
      const wait = waitHandlers(deps)
      const fiber = yield* Effect.forkChild(
        wait.units_wait({ runIds: ["op-a"], timeoutSeconds: 2 }, context)
      )
      yield* TestClock.adjust("2 seconds")
      const waited = yield* Fiber.join(fiber)
      assert.isUndefined(waited.settled)
      assert.deepStrictEqual(waited.pending, ["op-a"])
      const unknown = yield* Effect.flip(wait.unit_result({ runId: "op-zzz" }, context))
      assert.strictEqual(unknown._tag, "UnknownRun")
    })
  )

  it.effect("reads an old result only when the run ended with its exit code", () =>
    Effect.gen(function* () {
      const old = yield* resultText(accepted("a", "op-first"))
      const { deps } = yield* setup({
        runs: [
          // A settled unit asked again answers with its result and exit 0.
          unitRun("op-again", "a", { state: "exited", exitCode: 0 }),
          // A run refused before any verdict leaves the old result where it was.
          unitRun("op-refused", "a", { state: "exited", exitCode: 4 }),
          // Still at work: the old result is not its answer.
          unitRun("op-busy", "a")
        ],
        files: {
          [resultPath("/repo", "a")]: old,
          "/state/llm4ts/mcp/app/runs/op-refused/stderr.log":
            "starting\nunit a: ran on another brief; drop it first\n"
        }
      })
      const wait = waitHandlers(deps)
      const again = yield* wait.unit_result({ runId: "op-again" }, context)
      assert.strictEqual(again.result?.runId, "op-first")
      const refused = yield* wait.unit_result({ runId: "op-refused" }, context)
      assert.isUndefined(refused.result)
      assert.strictEqual(refused.exitCode, 4)
      assert.include(refused.refusal ?? "", "ran on another brief")
      assert.include(
        refused.summary,
        "ended with no verdict (exit 4): unit a: ran on another brief"
      )
      const busy = yield* wait.unit_result({ runId: "op-busy" }, context)
      assert.isUndefined(busy.result)
      assert.strictEqual(busy.summary, "unit a (code) is running")
    })
  )
})

describe("a swarm", () => {
  it.effect("filters list_runs to the unit runs whose brief named it", () =>
    Effect.gen(function* () {
      const { deps } = yield* setup({
        runs: [
          unitRun("op-a", "a", { swarm: "wave-1" }),
          unitRun("op-b", "b", { swarm: "wave-2" }),
          unitRun("op-c", "c", { swarm: "wave-1", kind: "review" })
        ]
      })
      const listed = yield* readHandlers(deps).list_runs({ swarm: "wave-1" }, context)
      assert.deepStrictEqual(listed.map((run) => run.runId).sort(), ["op-a", "op-c"])
      const costs = yield* readHandlers(deps).costs({ swarm: "wave-3" }, context)
      assert.deepStrictEqual("total" in costs ? costs.total : -1, 0)
    })
  )
})
