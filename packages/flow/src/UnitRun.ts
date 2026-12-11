// The loop of a writing unit (ADR 0066): `code` and `fix`. Each phase of the
// state machine in Unit.ts is one step here; the state is saved after every
// step, so a process that stops anywhere resumes where it was.
import { createHash } from "node:crypto"
import { join } from "node:path"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import { judge } from "@llm4ts/core/eval/Judge"
import { Dimension, Sample } from "@llm4ts/core/eval/Eval"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import type { ProcessExecutorShape } from "@llm4ts/core/ProcessExecutor"
import { withContract } from "./AutonomyContract.ts"
import { cap } from "./Context.ts"
import { implementPlanFlow } from "./Flow.ts"
import type { FlowContextShape } from "./FlowContext.ts"
import { FlowLlmError, type FlowError } from "./FlowError.ts"
import { Info } from "./FlowEvents.ts"
import { changeGates, gateRunsIn, type GateRun, type GateRunOptions } from "./Gates.ts"
import {
  checkOracle,
  defaultOracleRules,
  parseUnifiedDiff,
  type OracleRules
} from "./OracleGuard.ts"
import {
  loadVersioned,
  makePlanStore,
  saveVersioned,
  type PlainFileStoreShape
} from "./Persistence.ts"
import { perimeterGate } from "./Perimeter.ts"
import { Plan, Task } from "./Plan.ts"
import { mergeReviewResults } from "./Review.ts"
import { ReviewIssue, ReviewResult } from "./ReviewModel.ts"
import type { Reviewer } from "./Reviewer.ts"
import { frozenTestsGate, frozenTestsLead, type RedPhase } from "./StoriesModel.ts"
import {
  addCost,
  advance,
  encodeUnitResult,
  limitsOf,
  noCost,
  startingPhase,
  unitDir,
  unitResult,
  unitResultPath,
  unitStatePath,
  unitTitle,
  UnitBriefChanged,
  UnitCheckoutDirty,
  UnitState,
  UnitStateVersion,
  briefHash,
  type FrozenFile,
  type UnitCost,
  type UnitDimension,
  type UnitEvent,
  type UnitFinding,
  type UnitGate,
  type UnitPhase,
  type UnitQuestion,
  type UnitResult,
  type UnitResume,
  type WorkingPhase,
  type WritingBrief
} from "./Unit.ts"
import { publishUsage } from "./Usage.ts"

/** What a writing unit is run with. The runner builds it; everything here is policy. */
export interface WritingUnitOptions {
  readonly brief: WritingBrief
  /** The harness's answer to the unit's open question, read from `--answer`. */
  readonly answer: string | undefined
  readonly context: FlowContextShape
  /** The unit's own state goes here; it must keep `.llm4ts/` out of git. */
  readonly files: PlainFileStoreShape
  readonly processes: ProcessExecutorShape
  /** The commands the change is held to: the brief's or the pack's, with its test and failing commands. */
  readonly gates: ReadonlyArray<ReadonlyArray<string>>
  readonly gateRun?: GateRunOptions
  /** The red tests (ADR 0053) for a `code` unit, told the unit's system prompt. */
  readonly redPhase: (system: string) => Effect.Effect<RedPhase, FlowError>
  /** The pack's judge dimensions; absent or empty, `unitDimensions`. */
  readonly dimensions?: ReadonlyArray<Dimension>
  /** The pack's lenses; absent or empty, the minimal reviewers. */
  readonly lenses?: ReadonlyArray<Reviewer>
  readonly oracle?: OracleRules
  readonly runId: string
  /** What this process spent so far, over every seat. */
  readonly spent: Effect.Effect<UnitCost>
}

/**
 * The generic judge (ADR 0066 decision 5): `meets` is the brief's own bar,
 * so it blocks below its maximum; the others block only at zero.
 */
export const unitDimensions: ReadonlyArray<Dimension> = [
  Dimension.make({
    name: "meets",
    rubric:
      "The change does what the brief asks: every acceptance criterion, finding or failing command it names is met by the code itself, not only by its tests."
  }),
  Dimension.make({
    name: "scope",
    rubric:
      "The change stays within the brief: no unrelated edits, no speculative features, nothing outside the owned paths."
  }),
  Dimension.make({
    name: "quality",
    rubric:
      "The code is correct and clear: edge cases handled, no dead code, names that say what things are, consistent with the code around it."
  })
]

const blocking = (name: string, score: number, max: number): boolean =>
  score <= 0 || (name === "meets" && score < max)

/** What every agent of a unit is told. */
export const unitSystem = withContract(
  [
    "You are working on one unit: one small change in the current repository, verified before it is handed back.",
    "Leave your changes uncommitted: do not commit, do not create or switch branches. The unit commits once, when it is done.",
    "Change only the owned paths you are given."
  ].join("\n")
)

const bullet = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.map((line) => `- ${line}`)

/** The first coding pass's task: what the brief asks, in the brief's words. */
export const unitTask = (brief: WritingBrief): string =>
  [
    ...(brief.kind === "code"
      ? [brief.goal, "", "Acceptance criteria:", ...bullet(brief.acceptance)]
      : [
          "Fix what is listed below.",
          ...((brief.findings ?? []).length === 0
            ? []
            : ["", "Findings:", ...bullet(brief.findings ?? [])]),
          ...(brief.failing === undefined
            ? []
            : ["", `Make this command pass: ${brief.failing.join(" ")}`])
        ]),
    "",
    `Owned paths (change nothing else): ${brief.owned.join(", ")}`,
    ...((brief.readFirst ?? []).length === 0
      ? []
      : [`Read these first: ${(brief.readFirst ?? []).join(", ")}`])
  ].join("\n")

const frozenNote = (frozen: ReadonlyArray<string>): ReadonlyArray<string> =>
  frozen.length === 0
    ? []
    : [
        "",
        `These tests were written first and are frozen: ${frozen.join(", ")}.`,
        "Make them pass without changing them."
      ]

const earlierPasses =
  "Earlier passes of this unit left their work uncommitted in the working tree: read it first (git status, git diff) and build on it."

/** The judge's question: the brief, then the change. */
export const unitJudgeQuery = (brief: WritingBrief): string =>
  [
    "A unit of work made the change below from this brief.",
    "",
    unitTask(brief),
    "",
    "Score the change against the brief. A dimension below its maximum must say what is missing."
  ].join("\n")

const tail = (text: string, chars = 2000): string =>
  text.length <= chars ? text : `…${text.slice(-chars)}`

const issueLine = (issue: ReviewIssue): string =>
  issue.description.length === 0
    ? `[${issue.severity}] ${issue.title}`
    : `[${issue.severity}] ${issue.title}: ${tail(issue.description, 600)}`

const gateOf = (run: GateRun): UnitGate => ({
  command: run.command.join(" "),
  passed: run.result.isClean,
  tail: tail(run.result.issues.map((issue) => issue.description).join("\n"))
})

const phaseName = (phase: WorkingPhase): string =>
  phase._tag === "Red"
    ? "red tests"
    : phase._tag === "Code"
      ? `coding pass ${phase.entry}`
      : phase._tag === "Judge"
        ? "judge"
        : "commit"

const resumeOf = (phase: WorkingPhase): UnitResume =>
  phase._tag === "Code" ? { _tag: "Code", task: phase.task } : phase

const isWorking = (phase: UnitPhase): phase is WorkingPhase =>
  phase._tag === "Red" || phase._tag === "Code" || phase._tag === "Judge" || phase._tag === "Commit"

/** The question a unit asks when its clock runs out (ADR 0066 decision 3). */
export const timeoutQuestion = (minutes: number, phase: WorkingPhase): UnitQuestion => ({
  cause: "timeout",
  asked: `Out of time (${minutes} min) at the ${phaseName(phase)}: continue or not?`,
  options: [
    "continue: answer, and the unit resumes from this phase with a new clock",
    "stop: drop the unit and reset the checkout to its base commit"
  ],
  evidence: []
})

/** A seat whose structured answers publish their usage, as the judge's: `judge` itself drops it. */
const publishing = (
  seat: LlmServiceShape,
  context: FlowContextShape,
  agent: string
): LlmServiceShape => ({
  ...seat,
  executeStructured: (prompt, schema, jsonSchema) =>
    Effect.flatMap(
      seat.executeStructuredWithUsage(prompt, schema, jsonSchema),
      ([value, usage, model]) => Effect.as(publishUsage(context.events, usage, model, agent), value)
    )
})

/** What a working phase ends with, and the state it leaves for the machine to advance. */
interface Stepped {
  readonly state: UnitState
  readonly event: UnitEvent
}

const stepped = (state: UnitState, event: UnitEvent): Stepped => ({ state, event })

const contentHash = (text: string | undefined): string =>
  text === undefined ? "absent" : createHash("sha256").update(text).digest("hex")

/**
 * Runs a `code` or `fix` unit to a verdict, or returns the one it already
 * has. Fails without a result when the brief changed under the same id or a
 * new unit finds the checkout dirty; any other failure leaves the state for
 * the next run to resume.
 */
export const runWritingUnit = Effect.fn("@llm4ts/flow/UnitRun.runWritingUnit")(function* (
  options: WritingUnitOptions
): Effect.fn.Return<UnitResult, FlowError | UnitBriefChanged | UnitCheckoutDirty> {
  const { brief, context, files } = options
  const { git, events, workDir } = context
  const limits = limitsOf(brief)
  const hash = briefHash(brief)
  const dir = unitDir(workDir, brief.id)
  const statePath = unitStatePath(dir)
  const say = (message: string) =>
    events.publish(Info.make({ message: `unit ${brief.id}: ${message}` }))

  const hashOf = (path: string) => Effect.map(files.read(join(workDir, path)), contentHash)
  const outside = (path: string) => !path.startsWith(".llm4ts/")
  /** Every path the unit changed: committed since its base or still in the working tree. */
  const changedSince = (base: string) =>
    Effect.gen(function* () {
      const committed = yield* git.changedFilesVsBase(base)
      const uncommitted = yield* git.uncommittedFiles
      return [...new Set([...committed, ...uncommitted])].filter(outside).sort()
    })

  const finish = (state: UnitState) =>
    Effect.gen(function* () {
      const result = unitResult(state, brief)
      if (result === undefined) {
        return yield* Effect.die(
          `unit ${brief.id}: finished in the working phase ${state.phase._tag}`
        )
      }
      yield* files.writeAtomic(
        unitResultPath(dir),
        `${yield* encodeUnitResult(result).pipe(Effect.orDie)}\n`
      )
      return result
    })

  const found = yield* loadVersioned(files, statePath, UnitStateVersion, UnitState)
  if (found !== undefined && found.briefHash !== hash) {
    return yield* UnitBriefChanged.make({ id: brief.id, was: found.briefHash, now: hash })
  }
  if (found !== undefined && (found.phase._tag === "Accepted" || found.phase._tag === "Failed")) {
    yield* say(`already ${found.phase._tag === "Accepted" ? "accepted" : "failed"}; nothing runs`)
    return yield* finish(found)
  }
  if (found !== undefined && found.phase._tag === "Asked" && options.answer === undefined) {
    yield* say(`waits for an answer: ${found.phase.question.asked}`)
    return yield* finish(found)
  }

  let opening: UnitState
  if (found === undefined) {
    if (options.answer !== undefined) {
      yield* say("a new unit has no question open; the answer is ignored")
    }
    const dirty = (yield* git.uncommittedFiles).filter(outside)
    if (dirty.length > 0) {
      return yield* UnitCheckoutDirty.make({ id: brief.id, paths: dirty })
    }
    opening = new UnitState({
      id: brief.id,
      kind: brief.kind,
      briefHash: hash,
      base: yield* git.checkpoint,
      phase: startingPhase(brief, unitTask(brief)),
      frozen: [],
      entries: brief.kind === "code" ? 0 : 1,
      rounds: 0,
      judgeRounds: 0,
      questions: [],
      answers: [],
      findings: [],
      gates: [],
      judge: [],
      changed: [],
      cost: noCost,
      runs: [options.runId]
    })
  } else {
    const resumed = new UnitState({ ...found, runs: [...found.runs, options.runId] })
    if (found.phase._tag === "Asked" && options.answer !== undefined) {
      yield* say("answered; resuming")
      opening = advance(resumed, { _tag: "Answered", answer: options.answer }, limits)
    } else {
      if (options.answer !== undefined) {
        yield* say("no question is open; the answer is ignored")
      }
      yield* say(`resuming at ${found.phase._tag}`)
      opening = resumed
    }
  }
  // A unit at work has no result: the harness must not read the last one.
  yield* files.remove(unitResultPath(dir))

  const before: UnitCost = opening.cost
  const current = yield* Ref.make(opening)
  const save = (state: UnitState) =>
    Effect.gen(function* () {
      const saved = new UnitState({ ...state, cost: addCost(before, yield* options.spent) })
      yield* saveVersioned(files, statePath, UnitStateVersion, UnitState, saved)
      yield* Ref.set(current, saved)
      return saved
    })
  yield* save(opening)

  const frozenPaths = (state: UnitState) => state.frozen.map((file) => file.path)

  /** What the change is held to after every coding round: gates, perimeter, oracle, frozen tests. */
  const gatesOf = (state: UnitState, runs: Ref.Ref<ReadonlyArray<GateRun>>) =>
    changeGates({
      target: Effect.gen(function* () {
        const ran = yield* gateRunsIn(
          options.processes,
          events,
          options.gates,
          options.gateRun ?? {}
        )(workDir, undefined, { files, dir: join(dir, "gates") })
        yield* Ref.set(runs, ran)
        return mergeReviewResults(ran.map((run) => run.result))
      }),
      perimeter: Effect.map(changedSince(state.base), (changed) =>
        perimeterGate(
          changed,
          {
            id: brief.id,
            owned: [...brief.owned, ...frozenPaths(state)],
            sharedReadOnly: []
          },
          "HEAD"
        )
      ),
      frozen: Effect.gen(function* () {
        const touched: Array<string> = []
        for (const file of state.frozen) {
          if ((yield* hashOf(file.path)) !== file.hash) {
            touched.push(file.path)
          }
        }
        return frozenTestsGate(touched, touched)
      }),
      oracle: (target) =>
        Effect.gen(function* () {
          const diff = `${yield* git.diffVsBase(state.base)}\n${yield* git.diffAll}`
          const issues = checkOracle(
            parseUnifiedDiff(diff),
            { base: undefined, current: target.passed },
            options.oracle ?? defaultOracleRules,
            false
          )
          return ReviewResult.make({ issues, summary: issues.length === 0 ? "" : "oracle guard" })
        })
    })

  const red = (state: UnitState): Effect.Effect<Stepped, FlowError> =>
    options.redPhase(unitSystem).pipe(
      Effect.flatMap((written) =>
        Effect.gen(function* () {
          const frozen: Array<FrozenFile> = []
          for (const path of written.frozen) {
            frozen.push({ path, hash: yield* hashOf(path) })
          }
          const task = [unitTask(brief), ...frozenNote(written.frozen)].join("\n")
          const event: UnitEvent = { _tag: "RedFrozen", frozen, task }
          return stepped(state, event)
        })
      ),
      Effect.catchTag("StoryFailed", (failure) =>
        failure.reason._tag === "StoryRedPhaseFailed"
          ? Effect.succeed(stepped(state, { _tag: "RedFailed", reason: failure.reason.message }))
          : Effect.fail(failure)
      )
    )

  const code = (
    state: UnitState,
    phase: Extract<UnitPhase, { readonly _tag: "Code" }>
  ): Effect.Effect<Stepped, FlowError> =>
    Effect.gen(function* () {
      const runs = yield* Ref.make<ReadonlyArray<GateRun>>([])
      const last = yield* Ref.make<ReviewResult | undefined>(undefined)
      const rounds = yield* Ref.make(0)
      const leftovers = yield* Ref.make<ReadonlyArray<ReviewIssue>>([])
      const lint = Effect.tap(gatesOf(state, runs), (result) => Ref.set(last, result))
      const task = phase.entry > 1 ? `${earlierPasses}\n\n${phase.task}` : phase.task
      const passed = yield* implementPlanFlow(context, {
        store: makePlanStore(files),
        planPath: join(dir, "plans", `${phase.entry}.md`),
        plan: Effect.succeed(
          Plan.make({
            epicId: brief.id,
            tasks: [Task.make({ title: unitTitle(brief), description: task })]
          })
        ),
        system: unitSystem,
        chatPerTask: true,
        checkoutBranch: false,
        commit: false,
        lint,
        maxRounds: limits.fixRounds,
        noopTaskPolicy: "complete",
        ...(options.lenses === undefined || options.lenses.length === 0
          ? {}
          : { reviewers: options.lenses }),
        onReview: (_task, _round, result, settled) =>
          Effect.gen(function* () {
            yield* Ref.update(rounds, (count) => count + 1)
            if (settled) {
              yield* Ref.set(leftovers, result.issues)
            }
          })
      }).pipe(
        Effect.as(true),
        Effect.catchTag("Aborted", (aborted) =>
          Effect.flatMap(Ref.get(last), (result) =>
            result !== undefined && !result.isClean ? Effect.succeed(false) : Effect.fail(aborted)
          )
        )
      )
      const used = yield* Ref.get(rounds)
      const settledRound = state.rounds + used
      const findings: ReadonlyArray<UnitFinding> = (yield* Ref.get(leftovers)).map((issue) => ({
        source: "review",
        round: settledRound,
        severity: issue.severity,
        title: issue.title,
        description: issue.description
      }))
      const ran = (yield* Ref.get(runs)).map(gateOf)
      const updated = new UnitState({
        ...state,
        findings,
        gates: ran.length === 0 ? state.gates : ran
      })
      if (passed) {
        return stepped(updated, { _tag: "CodeGreen", rounds: used })
      }
      const red = (yield* Ref.get(last))?.issues ?? []
      const question: UnitQuestion = {
        cause: "gates",
        asked: `The gates are still red after ${limits.fixRounds} round(s) of fixes: how should the unit go on?`,
        options: [
          "answer with what to change, and the unit codes another pass with its rounds granted again",
          "drop the unit and reset the checkout to its base commit"
        ],
        evidence: red.map(issueLine)
      }
      const revise = [
        phase.task,
        "",
        "The gates were still red when the rounds ran out:",
        ...bullet(red.map(issueLine))
      ].join("\n")
      return stepped(updated, {
        _tag: "Stuck",
        question,
        resume: { _tag: "Code", task: revise },
        rounds: used
      })
    })

  const judged = (state: UnitState): Effect.Effect<Stepped, FlowError> =>
    Effect.gen(function* () {
      const dimensions =
        options.dimensions === undefined || options.dimensions.length === 0
          ? unitDimensions
          : options.dimensions
      const seat = publishing(
        context.roster?.forRole("judge") ?? context.judge ?? context.reasoning,
        context,
        "judge"
      )
      const diff = [
        ...frozenTestsLead(frozenPaths(state)),
        yield* git.diffVsBase(state.base),
        yield* git.diffAll
      ].join("\n")
      const scored = yield* judge(seat, dimensions)
        .evaluate(Sample.make({ query: unitJudgeQuery(brief), response: cap(diff, 60_000).text }))
        .pipe(Effect.mapError(FlowLlmError.from))
      const maxOf = (name: string) =>
        dimensions.find((dimension) => dimension.name === name)?.maxScore ?? 2
      const round = state.rounds + 1
      const issues = scored.scores
        .filter((score) => score.score < maxOf(score.name))
        .map((score) =>
          ReviewIssue.make({
            severity: blocking(score.name, score.score, maxOf(score.name)) ? "Critical" : "Warning",
            title: `judge: ${score.name} scored ${score.score} of ${maxOf(score.name)}`,
            description: score.reasoning
          })
        )
      const judge_: ReadonlyArray<UnitDimension> = scored.scores.map((score) => ({
        id: score.name,
        score: score.score,
        max: maxOf(score.name)
      }))
      const updated = new UnitState({
        ...state,
        judge: judge_,
        findings: [
          ...state.findings.filter((finding) => finding.source === "review"),
          ...issues.map((issue): UnitFinding => ({
            source: "judge",
            round,
            severity: issue.severity,
            title: issue.title,
            description: issue.description
          }))
        ]
      })
      const below = issues.filter((issue) => issue.severity === "Critical")
      if (below.length === 0) {
        return stepped(updated, { _tag: "JudgePassed" })
      }
      const revise = [
        `Revision ${updated.judgeRounds + 1}: the judge scored the change below the bar.`,
        "Close these gaps without weakening any test and without leaving your owned paths:",
        ...bullet(below.map(issueLine)),
        "",
        "The brief:",
        unitTask(brief)
      ].join("\n")
      const question: UnitQuestion = {
        cause: "judge",
        asked: `The judge still scores the change below the bar after ${limits.fixRounds} revision(s): what should change?`,
        options: [
          "answer with what to change, and the unit codes another pass with its rounds granted again",
          "drop the unit and reset the checkout to its base commit"
        ],
        evidence: below.map(issueLine)
      }
      return stepped(updated, { _tag: "JudgeRed", revise, question })
    })

  const handBack = (state: UnitState): Effect.Effect<Stepped, FlowError> =>
    Effect.gen(function* () {
      if (brief.handBack === "dirty") {
        return stepped(state, { _tag: "HandedBack", commit: undefined })
      }
      yield* git.commitAll(`${unitTitle(brief)}\n\nllm4ts unit ${brief.id}`)
      const head = yield* git.checkpoint
      return stepped(state, { _tag: "HandedBack", commit: head === state.base ? undefined : head })
    })

  const step = (state: UnitState, phase: WorkingPhase) =>
    phase._tag === "Red"
      ? red(state)
      : phase._tag === "Code"
        ? code(state, phase)
        : phase._tag === "Judge"
          ? judged(state)
          : handBack(state)

  const work = Effect.gen(function* () {
    let state = yield* Ref.get(current)
    while (isWorking(state.phase)) {
      const done = yield* step(state, state.phase)
      state = yield* save(advance(done.state, done.event, limits))
    }
    return state
  })

  const minutes = limits.minutes
  const ended =
    minutes === undefined
      ? yield* work
      : yield* work.pipe(
          Effect.timeoutOption(Duration.minutes(minutes)),
          Effect.flatMap(
            Option.match({
              onSome: Effect.succeed,
              onNone: () =>
                Effect.gen(function* () {
                  const state = yield* Ref.get(current)
                  if (!isWorking(state.phase)) {
                    return state
                  }
                  yield* say(`out of time at the ${phaseName(state.phase)}`)
                  return yield* save(
                    advance(
                      state,
                      {
                        _tag: "Stuck",
                        question: timeoutQuestion(minutes, state.phase),
                        resume: resumeOf(state.phase),
                        rounds: 0
                      },
                      limits
                    )
                  )
                })
            })
          )
        )
  const settled = yield* save(new UnitState({ ...ended, changed: yield* changedSince(ended.base) }))
  return yield* finish(settled)
})
