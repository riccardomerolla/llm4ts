// The loops of a unit (ADR 0066). Every unit shares one lifecycle: its state
// and brief hash, resume, the clock and the result (`runPhases`). Each kind
// brings its steps: a writing unit (`code`, `fix`) red tests, coding passes,
// the judge and its hand-back; a reading unit (`review`, `explore`) one phase
// that writes nothing. Each phase of the state machine in Unit.ts is one step
// here; the state is saved after every step, so a process that stops anywhere
// resumes where it was.
import { createHash } from "node:crypto"
import { isAbsolute, join, normalize } from "node:path"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import { judge } from "@llm4ts/core/eval/Judge"
import { Dimension, Sample } from "@llm4ts/core/eval/Eval"
import type { LlmServiceShape } from "@llm4ts/core/LlmService"
import type { JsonSchema } from "@llm4ts/core/Models"
import type { ProcessExecutorShape, ProcessResult } from "@llm4ts/core/ProcessExecutor"
import { withContract } from "./AutonomyContract.ts"
import { cap } from "./Context.ts"
import { implementPlanFlow } from "./Flow.ts"
import type { FlowContextShape } from "./FlowContext.ts"
import { FlowLlmError, ProcessError, type FlowError } from "./FlowError.ts"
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
import { mergeReviewResults, minimalReviewers, reviewWith, tagLens } from "./Review.ts"
import { ReviewIssue, ReviewResult } from "./ReviewModel.ts"
import type { Reviewer } from "./Reviewer.ts"
import { frozenTestsGate, frozenTestsLead, type RedPhase } from "./StoriesModel.ts"
import {
  addCost,
  advance,
  encodeUnitResult,
  isFinalPhase,
  limitsOf,
  noCost,
  parseCommits,
  startingPhase,
  unitDir,
  unitResult,
  unitResultPath,
  unitStatePath,
  unitTitle,
  UnitAnswer,
  UnitBriefChanged,
  UnitCheckoutDirty,
  UnitState,
  UnitStateVersion,
  briefHash,
  type ExploreBrief,
  type FrozenFile,
  type ReadingBrief,
  type ReviewBrief,
  type ReviewedRange,
  type UnitBrief,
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
  type WritingBrief,
  type WritingPhase,
  type WritingResult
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

/** What a reading unit is run with; its agent is `context.coder`, seated read-only. */
export interface ReadingUnitOptions {
  readonly brief: ReadingBrief
  readonly context: FlowContextShape
  /** The unit's own state goes here, and an explore's anchors are read from here. */
  readonly files: PlainFileStoreShape
  /** Runs git in the checkout: a review reads its commits through it. */
  readonly processes: ProcessExecutorShape
  /** The pack's judge dimensions; absent or empty, `reviewDimensions`. */
  readonly dimensions?: ReadonlyArray<Dimension>
  /** The pack's lenses; absent or empty, the minimal reviewers. */
  readonly lenses?: ReadonlyArray<Reviewer>
  readonly runId: string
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

/**
 * The generic judge of a `review` unit: the commits' own messages are its
 * brief, so `meets` holds the change to what they say.
 */
export const reviewDimensions: ReadonlyArray<Dimension> = [
  Dimension.make({
    name: "meets",
    rubric:
      "The change does what its commit messages say, completely: no step they describe is missing, wrong or only faked by a test."
  }),
  Dimension.make({
    name: "scope",
    rubric:
      "The change holds only what its commit messages describe: no unrelated edits, no speculative features."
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

/** A review's judge question: the commits' messages and the brief's focus, then the change. */
export const reviewJudgeQuery = (brief: ReviewBrief, log: string): string =>
  [
    `The change below is the commits ${brief.commits}. Their messages:`,
    "",
    log,
    ...(brief.focus === undefined ? [] : ["", `Look hardest at: ${brief.focus}`]),
    "",
    "Score the change against what its messages say. A dimension below its maximum must say what is missing."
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

const findingOf =
  (source: UnitFinding["source"], round: number) =>
  (issue: ReviewIssue): UnitFinding => ({
    source,
    round,
    severity: issue.severity,
    title: issue.lens === undefined ? issue.title : `${issue.lens}: ${issue.title}`,
    description: issue.description,
    ...(issue.file === undefined ? {} : { file: issue.file }),
    ...(issue.line === undefined ? {} : { line: issue.line })
  })

const phaseName = (phase: WorkingPhase): string => {
  switch (phase._tag) {
    case "Red":
      return "red tests"
    case "Code":
      return `coding pass ${phase.entry}`
    case "Judge":
      return "judge"
    case "Commit":
      return "commit"
    case "Review":
      return "review"
    case "Explore":
      return "exploration"
  }
}

const resumeOf = (phase: WritingPhase): UnitResume =>
  phase._tag === "Code" ? { _tag: "Code", task: phase.task } : phase

const isWritingPhase = (phase: UnitPhase): phase is WritingPhase =>
  phase._tag === "Red" || phase._tag === "Code" || phase._tag === "Judge" || phase._tag === "Commit"

type ReadingPhase = Extract<WorkingPhase, { readonly _tag: "Review" | "Explore" }>

const isReadingPhase = (phase: UnitPhase): phase is ReadingPhase =>
  phase._tag === "Review" || phase._tag === "Explore"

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

/** The judge's scores on a diff, and its findings: blocking below the bar, a warning above it. */
const scoreChange = (
  context: FlowContextShape,
  dimensions: ReadonlyArray<Dimension>,
  query: string,
  diff: string
) =>
  Effect.gen(function* () {
    const seat = publishing(
      context.roster?.forRole("judge") ?? context.judge ?? context.reasoning,
      context,
      "judge"
    )
    const scored = yield* judge(seat, dimensions)
      .evaluate(Sample.make({ query, response: cap(diff, 60_000).text }))
      .pipe(Effect.mapError(FlowLlmError.from))
    const maxOf = (name: string) =>
      dimensions.find((dimension) => dimension.name === name)?.maxScore ?? 2
    const issues = scored.scores
      .filter((score) => score.score < maxOf(score.name))
      .map((score) =>
        ReviewIssue.make({
          severity: blocking(score.name, score.score, maxOf(score.name)) ? "Critical" : "Warning",
          title: `judge: ${score.name} scored ${score.score} of ${maxOf(score.name)}`,
          description: score.reasoning
        })
      )
    const scores: ReadonlyArray<UnitDimension> = scored.scores.map((score) => ({
      id: score.name,
      score: score.score,
      max: maxOf(score.name)
    }))
    return { scores, issues }
  })

/** What a working phase ends with, and the state it leaves for the machine to advance. */
interface Stepped {
  readonly state: UnitState
  readonly event: UnitEvent
}

const stepped = (state: UnitState, event: UnitEvent): Stepped => ({ state, event })

const contentHash = (text: string | undefined): string =>
  text === undefined ? "absent" : createHash("sha256").update(text).digest("hex")

const say = (context: FlowContextShape, brief: UnitBrief) => (message: string) =>
  context.events.publish(Info.make({ message: `unit ${brief.id}: ${message}` }))

/** What one kind's steps hand the lifecycle every unit shares. */
interface UnitLoop<P extends WorkingPhase> {
  readonly brief: UnitBrief
  readonly answer: string | undefined
  readonly context: FlowContextShape
  readonly files: PlainFileStoreShape
  readonly runId: string
  readonly spent: Effect.Effect<UnitCost>
  /** The phase a new unit starts in. */
  readonly start: UnitPhase
  /** Checks a new unit's checkout before its state is written. */
  readonly admit: Effect.Effect<void, FlowError | UnitCheckoutDirty>
  readonly working: (phase: UnitPhase) => phase is P
  readonly step: (state: UnitState, phase: P) => Effect.Effect<Stepped, FlowError>
  /** What the phase ends with when the brief's clock runs out. */
  readonly outOfTime: (minutes: number, phase: P) => UnitEvent
  /** Every path the unit changed since its base; a reading unit changes none. */
  readonly changed: (base: string) => Effect.Effect<ReadonlyArray<string>, FlowError>
}

/**
 * The lifecycle every unit shares: returns the verdict a unit already has,
 * refuses another brief under its id, resumes it where it stopped (with an
 * answer, when it asked), runs its working phases under the brief's clock,
 * and writes its result.
 */
const runPhases = <P extends WorkingPhase>(
  loop: UnitLoop<P>
): Effect.Effect<UnitResult, FlowError | UnitBriefChanged | UnitCheckoutDirty> =>
  Effect.gen(function* () {
    const { brief, context, files } = loop
    const limits = limitsOf(brief)
    const hash = briefHash(brief)
    const dir = unitDir(context.workDir, brief.id)
    const statePath = unitStatePath(dir)
    const tell = say(context, brief)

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
    if (found !== undefined && isFinalPhase(found.phase)) {
      yield* tell(`already ${unitResult(found, brief)?.verdict ?? found.phase._tag}; nothing runs`)
      return yield* finish(found)
    }
    if (found !== undefined && found.phase._tag === "Asked" && loop.answer === undefined) {
      yield* tell(`waits for an answer: ${found.phase.question.asked}`)
      return yield* finish(found)
    }

    let opening: UnitState
    if (found === undefined) {
      if (loop.answer !== undefined) {
        yield* tell("a new unit has no question open; the answer is ignored")
      }
      yield* loop.admit
      opening = new UnitState({
        id: brief.id,
        kind: brief.kind,
        briefHash: hash,
        base: yield* context.git.checkpoint,
        phase: loop.start,
        frozen: [],
        entries: loop.start._tag === "Code" ? loop.start.entry : 0,
        rounds: 0,
        judgeRounds: 0,
        questions: [],
        answers: [],
        findings: [],
        gates: [],
        judge: [],
        changed: [],
        cost: noCost,
        runs: [loop.runId]
      })
    } else {
      const resumed = new UnitState({ ...found, runs: [...found.runs, loop.runId] })
      if (found.phase._tag === "Asked" && loop.answer !== undefined) {
        yield* tell("answered; resuming")
        opening = advance(resumed, { _tag: "Answered", answer: loop.answer }, limits)
      } else {
        if (loop.answer !== undefined) {
          yield* tell("no question is open; the answer is ignored")
        }
        yield* tell(`resuming at ${found.phase._tag}`)
        opening = resumed
      }
    }
    // A unit at work has no result: the harness must not read the last one.
    yield* files.remove(unitResultPath(dir))

    const before: UnitCost = opening.cost
    const current = yield* Ref.make(opening)
    const save = (state: UnitState) =>
      Effect.gen(function* () {
        const saved = new UnitState({ ...state, cost: addCost(before, yield* loop.spent) })
        yield* saveVersioned(files, statePath, UnitStateVersion, UnitState, saved)
        yield* Ref.set(current, saved)
        return saved
      })
    yield* save(opening)

    const work = Effect.gen(function* () {
      let state = yield* Ref.get(current)
      while (loop.working(state.phase)) {
        const done = yield* loop.step(state, state.phase)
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
                    if (!loop.working(state.phase)) {
                      return state
                    }
                    yield* tell(`out of time at the ${phaseName(state.phase)}`)
                    return yield* save(advance(state, loop.outOfTime(minutes, state.phase), limits))
                  })
              })
            )
          )
    const settled = yield* save(
      new UnitState({ ...ended, changed: yield* loop.changed(ended.base) })
    )
    return yield* finish(settled)
  })

/**
 * Runs a `code` or `fix` unit to a verdict, or returns the one it already
 * has. Fails without a result when the brief changed under the same id or a
 * new unit finds the checkout dirty; any other failure leaves the state for
 * the next run to resume.
 */
export const runWritingUnit = Effect.fn("@llm4ts/flow/UnitRun.runWritingUnit")(function* (
  options: WritingUnitOptions
): Effect.fn.Return<WritingResult, FlowError | UnitBriefChanged | UnitCheckoutDirty> {
  const { brief, context, files } = options
  const { git, events, workDir } = context
  const limits = limitsOf(brief)
  const dir = unitDir(workDir, brief.id)

  const hashOf = (path: string) => Effect.map(files.read(join(workDir, path)), contentHash)
  const outside = (path: string) => !path.startsWith(".llm4ts/")
  /** Every path the unit changed: committed since its base or still in the working tree. */
  const changedSince = (base: string) =>
    Effect.gen(function* () {
      const committed = yield* git.changedFilesVsBase(base)
      const uncommitted = yield* git.uncommittedFiles
      return [...new Set([...committed, ...uncommitted])].filter(outside).sort()
    })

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
      const findings = (yield* Ref.get(leftovers)).map(findingOf("review", state.rounds + used))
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
      const diff = [
        ...frozenTestsLead(frozenPaths(state)),
        yield* git.diffVsBase(state.base),
        yield* git.diffAll
      ].join("\n")
      const { scores, issues } = yield* scoreChange(
        context,
        options.dimensions === undefined || options.dimensions.length === 0
          ? unitDimensions
          : options.dimensions,
        unitJudgeQuery(brief),
        diff
      )
      const updated = new UnitState({
        ...state,
        judge: scores,
        findings: [
          ...state.findings.filter((finding) => finding.source === "review"),
          ...issues.map(findingOf("judge", state.rounds + 1))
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

  const result = yield* runPhases<WritingPhase>({
    brief,
    answer: options.answer,
    context,
    files,
    runId: options.runId,
    spent: options.spent,
    start: startingPhase(brief, unitTask(brief)),
    admit: Effect.gen(function* () {
      const dirty = (yield* git.uncommittedFiles).filter(outside)
      if (dirty.length > 0) {
        return yield* UnitCheckoutDirty.make({ id: brief.id, paths: dirty })
      }
    }),
    working: isWritingPhase,
    step: (state, phase) =>
      phase._tag === "Red"
        ? red(state)
        : phase._tag === "Code"
          ? code(state, phase)
          : phase._tag === "Judge"
            ? judged(state)
            : handBack(state),
    outOfTime: (minutes, phase) => ({
      _tag: "Stuck",
      question: timeoutQuestion(minutes, phase),
      resume: resumeOf(phase),
      rounds: 0
    }),
    changed: changedSince
  })
  return result.kind === "code" || result.kind === "fix"
    ? result
    : yield* Effect.die(`unit ${brief.id}: a ${brief.kind} brief ended as a ${result.kind} result`)
})

// ---- Reading units ------------------------------------------------------------

/** The tree of a commit with no parent: what a root commit is diffed against. */
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

const gitEnvironment = { GIT_TERMINAL_PROMPT: "0" }

/** What git says about a review's commits, or why it cannot say. */
type CommitsRead =
  | {
      readonly _tag: "Read"
      readonly reviewed: ReviewedRange
      readonly diff: string
      readonly log: string
    }
  | { readonly _tag: "Unreadable"; readonly reason: string }

const unreadable = (reason: string): CommitsRead => ({ _tag: "Unreadable", reason })

/**
 * Resolves `abc123` or `from..to` in the checkout: a commit against its
 * parent (a root commit against the empty tree), a range against the
 * commit `to` and `from` share, as `git log from..to` lists it. Reads
 * commits only, never the working tree.
 */
export const readCommits = (
  processes: ProcessExecutorShape,
  workDir: string,
  commits: string
): Effect.Effect<CommitsRead, FlowError> =>
  Effect.gen(function* () {
    const git = (args: ReadonlyArray<string>): Effect.Effect<ProcessResult, FlowError> =>
      processes
        .run(["git", ...args], workDir, gitEnvironment)
        .pipe(
          Effect.mapError((error) =>
            ProcessError.make({ message: `git ${args.join(" ")}`, detail: error.message })
          )
        )
    const text = (result: ProcessResult) => result.stdout.join("\n").trim()
    const read = (args: ReadonlyArray<string>) =>
      Effect.flatMap(git(args), (result) =>
        result.exitCode === 0
          ? Effect.succeed(text(result))
          : Effect.fail(
              ProcessError.make({
                message: `git ${args.join(" ")}`,
                detail: [...result.stdout, ...result.stderr].join("\n").trim()
              })
            )
      )
    const commit = (revision: string) =>
      Effect.map(git(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]), (result) =>
        result.exitCode === 0 ? text(result) : undefined
      )

    const range = parseCommits(commits)
    if (range === undefined) {
      return unreadable(`${commits} is not a commit or a range from..to`)
    }
    const to = yield* commit(range.to)
    if (to === undefined) {
      return unreadable(`${range.to} is not a commit in this repository`)
    }
    let from: string
    if (range.from === undefined) {
      from = (yield* commit(`${to}^`)) ?? emptyTree
    } else {
      const start = yield* commit(range.from)
      if (start === undefined) {
        return unreadable(`${range.from} is not a commit in this repository`)
      }
      const shared = yield* git(["merge-base", start, to])
      if (shared.exitCode !== 0) {
        return unreadable(`${range.from} and ${range.to} share no history`)
      }
      from = text(shared)
    }
    const files = (yield* read(["diff", "--name-only", "--no-renames", from, to]))
      .split("\n")
      .filter((path) => path.length > 0)
    if (files.length === 0) {
      return unreadable(`the commits ${commits} change no file: there is nothing to review`)
    }
    const diff = yield* read(["diff", "--no-color", "--no-ext-diff", from, to])
    const log = yield* read(
      range.from === undefined
        ? ["log", "-1", "--format=%h %B", to]
        : ["log", "--reverse", "--format=%h %B", `${from}..${to}`]
    )
    return { _tag: "Read", reviewed: { from, to, files }, diff, log }
  })

export const answerJsonSchema: JsonSchema = {
  type: "object",
  properties: {
    answer: { type: "string" },
    anchors: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          line: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          note: { type: "string" }
        },
        required: ["path", "line", "note"]
      }
    }
  },
  required: ["answer", "anchors"]
}

/** What an explore unit's agent is asked; a retry carries what was wrong with the last answer. */
export const explorePrompt = (brief: ExploreBrief, wrong: ReadonlyArray<string>): string =>
  [
    "Answer a question about the code in the current repository. Read the files you need; change nothing, run nothing that writes.",
    "",
    `Question: ${brief.question}`,
    ...((brief.paths ?? []).length === 0
      ? []
      : [`Start looking in: ${(brief.paths ?? []).join(", ")}`]),
    "",
    "Reply with JSON only:",
    '{"answer":"...","anchors":[{"path":"src/file.ts","line":12,"endLine":20,"note":"what is there"}]}',
    "Every anchor names a file of this repository by its path from the repository root and a line that exists in it. Give at least one anchor.",
    ...(wrong.length === 0
      ? []
      : ["", "Your last answer was refused:", ...bullet(wrong), "Answer again."])
  ].join("\n")

const lineCount = (text: string): number => text.replace(/\n$/u, "").split("\n").length

/** Why each anchor cannot stand: a path outside the checkout, a missing file, a line past its end. */
export const anchorProblems = (
  files: PlainFileStoreShape,
  workDir: string,
  answer: UnitAnswer
): Effect.Effect<ReadonlyArray<string>, FlowError> =>
  Effect.gen(function* () {
    const problems: Array<string> = []
    for (const anchor of answer.anchors) {
      const where = `${anchor.path}:${anchor.line}`
      const path = normalize(anchor.path)
      if (isAbsolute(anchor.path) || path.startsWith("..") || path.startsWith(".llm4ts")) {
        problems.push(`${where}: the path must be inside the repository, from its root`)
        continue
      }
      const text = yield* files.read(join(workDir, path))
      if (text === undefined) {
        problems.push(`${where}: no such file`)
        continue
      }
      const lines = lineCount(text)
      const end = anchor.endLine ?? anchor.line
      if (anchor.line > lines || end > lines || end < anchor.line) {
        problems.push(`${where}: the file has ${lines} line(s)`)
      }
    }
    return problems
  })

/**
 * Runs a `review` or `explore` unit to a verdict, or returns the one it
 * already has. It writes nothing but its own state: its agent is the run's
 * read-only coder seat, the judge the run's judge seat.
 */
export const runReadingUnit = Effect.fn("@llm4ts/flow/UnitRun.runReadingUnit")(function* (
  options: ReadingUnitOptions
): Effect.fn.Return<UnitResult, FlowError | UnitBriefChanged | UnitCheckoutDirty> {
  const { brief, context, files } = options
  const limits = limitsOf(brief)
  const tell = say(context, brief)

  const review = (state: UnitState, given: ReviewBrief): Effect.Effect<Stepped, FlowError> =>
    Effect.gen(function* () {
      const read = yield* readCommits(options.processes, context.workDir, given.commits)
      if (read._tag === "Unreadable") {
        return stepped(state, { _tag: "Unable", reason: read.reason, rounds: 0 })
      }
      const configured =
        options.lenses === undefined || options.lenses.length === 0
          ? minimalReviewers
          : options.lenses
      const lenses = configured.filter((lens) => lens.matches(read.reviewed.files))
      const title = `review of ${given.commits}${given.focus === undefined ? "" : ` (${given.focus})`}`
      const diff = cap(read.diff, 60_000).text
      yield* tell(
        `reviewing ${read.reviewed.files.length} file(s) with ${lenses.map((lens) => lens.name).join(", ")} and the judge`
      )
      const reviewed = yield* Effect.forEach(
        lenses,
        (lens) =>
          Effect.map(reviewWith(context.coder, context.events, lens, title, diff), (result) =>
            tagLens(lens.name, result)
          ),
        { concurrency: "unbounded" }
      )
      const { scores, issues } = yield* scoreChange(
        context,
        options.dimensions === undefined || options.dimensions.length === 0
          ? reviewDimensions
          : options.dimensions,
        reviewJudgeQuery(given, read.log),
        read.diff
      )
      const found = mergeReviewResults(reviewed).issues
      const findings = [...found.map(findingOf("review", 1)), ...issues.map(findingOf("judge", 1))]
      const verdict = findings.some((finding) => finding.severity === "Critical") ? "fail" : "pass"
      return stepped(new UnitState({ ...state, findings, judge: scores }), {
        _tag: "Reviewed",
        verdict,
        reviewed: read.reviewed,
        rounds: 1
      })
    })

  const explore = (state: UnitState, given: ExploreBrief): Effect.Effect<Stepped, FlowError> =>
    Effect.gen(function* () {
      const seat = publishing(context.coder, context, "coder")
      let wrong: ReadonlyArray<string> = []
      for (let attempt = 1; attempt <= limits.fixRounds; attempt += 1) {
        const answer = yield* seat
          .executeStructured(explorePrompt(given, wrong), UnitAnswer, answerJsonSchema)
          .pipe(
            Effect.map((value): UnitAnswer | string => value),
            Effect.catch((error) =>
              error._tag === "ParseError"
                ? Effect.succeed(
                    `the reply was not the JSON asked for: ${tail(error.message, 400)}`
                  )
                : Effect.fail(FlowLlmError.from(error))
            )
          )
        wrong =
          typeof answer === "string"
            ? [answer]
            : yield* anchorProblems(files, context.workDir, answer)
        if (typeof answer !== "string" && wrong.length === 0) {
          return stepped(state, { _tag: "Explored", answer, rounds: attempt })
        }
        yield* tell(`answer ${attempt} refused: ${wrong.join("; ")}`)
      }
      return stepped(state, {
        _tag: "Unable",
        reason: `no answer with anchors that exist after ${limits.fixRounds} attempt(s): ${wrong.join("; ")}`,
        rounds: limits.fixRounds
      })
    })

  return yield* runPhases<ReadingPhase>({
    brief,
    answer: undefined,
    context,
    files,
    runId: options.runId,
    spent: options.spent,
    start: startingPhase(brief, ""),
    admit: Effect.void,
    working: isReadingPhase,
    step: (state) => (brief.kind === "review" ? review(state, brief) : explore(state, brief)),
    // A reading unit has no question to ask: out of time, it could not do its work.
    outOfTime: (minutes, phase) => ({
      _tag: "Unable",
      reason: `out of time (${minutes} min) at the ${phaseName(phase)}`,
      rounds: 0
    }),
    changed: () => Effect.succeed([])
  })
})
