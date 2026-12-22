import { reviewRulesPreamble } from "./Review.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Sample, type Dimension, type EvalResult, type Evaluator } from "@llm4ts/core/eval/Eval"
import { makeEvaluator } from "@llm4ts/core/eval/Evaluator"
import { judgeWithJudgment } from "@llm4ts/core/eval/Judge"
import type { JudgmentShape } from "@llm4ts/core/judgment/Judgment"
import { budget, capped, lostContext, trackTruncations, withShrink } from "./Context.ts"
import { FlowAborted, FlowLlmError, type FlowError } from "./FlowError.ts"
import {
  FlowEvents,
  Info,
  JudgmentObserved,
  publishJudgmentObserved,
  type FlowEventsShape
} from "./FlowEvents.ts"
import { certaintyOf, decide, type JudgmentMode } from "./Judgment.ts"
import type { GitToolShape } from "./GitTool.ts"
import type { Pack } from "./Pack.ts"
import type { PlainFileStoreShape } from "./Persistence.ts"
import { ReviewIssue, ReviewResult, VerdictStatus, mergeReviewResults } from "./Review.ts"
import { cachedValue, fingerprintOf, type CachedValueOptions } from "./ReviewCache.ts"

// Per-program spec-compliance judging, shared by the implement and review
// phases. A whole-branch judge call carries every spec and every diff hunk in
// the estate, which is what blows a provider's input window. Judging one
// program at a time against only that program's slice of the diff keeps each
// call small, and — wrapped in the review cache — makes the gate resumable: an
// unchanged program reuses its stored verdict with no LLM call.

/** One judged slice: its findings, and what the verdict is worth (ADR 0039). */
export class ProgramVerdict extends ReviewResult.extend<ProgramVerdict>("ProgramVerdict")({
  status: VerdictStatus,
  /** What the verdict covers: blob id by path, so a later reader can tell it still holds. */
  files: Schema.Record(Schema.String, Schema.String)
}) {}

/** Every slice's findings merged, with the status of each by label. */
export class ProgramVerdicts extends ReviewResult.extend<ProgramVerdicts>("ProgramVerdicts")({
  statuses: Schema.Record(Schema.String, VerdictStatus)
}) {}

/** The label of the pass over changed files no program claims. */
export const unassignedLabel = "unassigned"

/** The label of modernize-implement's estate-wide pass over the traceability index. */
export const traceabilityLabel = "traceability"

export type FileBlobs = Readonly<Record<string, string>>

/** Where the modernize flows keep their own records; never implementation to judge. */
const recordsDir = "docs/modernization/"

const isRecord = (pack: Pack, path: string): boolean =>
  path.startsWith(recordsDir) || path.startsWith(`${pack.specsDir}/fixes/`)

const pick = (blobs: FileBlobs, keep: (path: string) => boolean): FileBlobs =>
  Object.fromEntries(Object.entries(blobs).filter(([path]) => keep(path)))

/** What `label` is judged against: its spec, the decisions overlay, and its scenarios. */
const contractFiles = (pack: Pack, label: string, blobs: FileBlobs): FileBlobs => {
  const feature = `/${label}.feature`.toLowerCase()
  return pick(
    blobs,
    (path) =>
      path === `${pack.specsDir}/${label}.md` ||
      path === `${pack.specsDir}/decisions.md` ||
      (path.startsWith(`${pack.featuresDir}/`) && path.toLowerCase().endsWith(feature))
  )
}

/**
 * The implementation a pass answers for. A program answers for every file its
 * regex matches; the unassigned pass for every file no program claims, except
 * Markdown, which no replay depends on.
 */
const implementationFiles = (
  pack: Pack,
  programs: ReadonlyArray<string>,
  label: string,
  blobs: FileBlobs
): FileBlobs => {
  if (label === traceabilityLabel) {
    return {}
  }
  const isContract = (path: string): boolean =>
    path.startsWith(`${pack.specsDir}/`) || path.startsWith(`${pack.featuresDir}/`)
  const claims = programs.map((program) => pack.filesFor(program))
  const own = pack.filesFor(label)
  return pick(blobs, (path) =>
    isRecord(pack, path) || isContract(path)
      ? false
      : label === unassignedLabel
        ? !path.endsWith(".md") && !claims.some((regex) => regex.test(path))
        : own.test(path)
  )
}

export interface GroupedFiles {
  readonly byProgram: Readonly<Record<string, ReadonlyArray<string>>>
  readonly unassigned: ReadonlyArray<string>
}

/**
 * Partition `changed` by which program's file regex matches. A file matching
 * several programs is judged with each of them (a shared bridge class is
 * genuinely part of both). The remainder — build files, shared utilities — is
 * returned separately for the unassigned pass.
 */
export const groupFiles = (
  pack: Pack,
  programs: ReadonlyArray<string>,
  allChanged: ReadonlyArray<string>
): GroupedFiles => {
  // The flows' own records would put a stored verdict in front of the next judge.
  const changed = allChanged.filter((file) => !isRecord(pack, file))
  const byProgram = Object.fromEntries(
    programs.map((program) => {
      const matches = pack.filesFor(program)
      return [program, changed.filter((file) => matches.test(file))] as const
    })
  )
  const assigned = new Set(Object.values(byProgram).flat())
  return {
    byProgram,
    unassigned: changed.filter((file) => !assigned.has(file))
  }
}

export interface ProgramJudgeOptions {
  readonly pack: Pack
  readonly judge: Evaluator<Sample>
  /** Observe alongside the generative judge by default; only act replaces its scores. */
  readonly judgment?: { readonly judgment: JudgmentShape; readonly mode?: JudgmentMode }
  readonly dimensions: ReadonlyArray<Dimension>
  readonly git: GitToolShape
  readonly files: PlainFileStoreShape
  /** Directory holding the per-program verdict cache (`<gateDir>/<NAME>.json`). */
  readonly gateDir: string
  readonly base: string
  readonly programs: ReadonlyArray<string>
  /** A program's spec text; the caller owns where specs live. */
  readonly specFor: (program: string) => Effect.Effect<string, FlowError>
  readonly query: string
}

/**
 * Compare typed answers with generative scores without changing the result in
 * observe/advise. Failed questions have no answer to observe; backend failure
 * keeps the generative result. Act uses core's judgment evaluator unchanged.
 */
export const withJudgment = (
  generative: Evaluator<Sample>,
  dimensions: ReadonlyArray<Dimension>,
  options: NonNullable<ProgramJudgeOptions["judgment"]>,
  events: FlowEventsShape
): Evaluator<Sample> => {
  const mode = options.mode ?? "observe"
  if (mode === "act") return judgeWithJudgment(options.judgment, dimensions)
  return makeEvaluator(
    Effect.fn("@llm4ts/flow/ProgramJudge.withJudgment")(function* (sample: Sample) {
      const full = yield* generative.evaluate(sample)
      const observing: JudgmentShape = {
        ...options.judgment,
        judge: (request) =>
          options.judgment.judge(request).pipe(
            Effect.tap(
              Effect.fnUntraced(function* (result) {
                for (const dimension of dimensions) {
                  const answer = result.answers[dimension.name]
                  const score = full.scores.find((entry) => entry.name === dimension.name)
                  if (answer?.type !== "score" || score === undefined) continue
                  yield* publishJudgmentObserved(
                    events,
                    JudgmentObserved.make({
                      consumer: "program-judge",
                      state: request.state,
                      question: request.questions[dimension.name],
                      answer,
                      judgmentIdentity: options.judgment.identity,
                      key: dimension.name,
                      decision: decide(answer),
                      certainty: certaintyOf(answer),
                      support: answer.support,
                      origin: answer.origin,
                      outcome: { _tag: "ProgramJudge", score: score.score },
                      mode
                    })
                  )
                }
              })
            )
          )
      }
      yield* judgeWithJudgment(observing, dimensions)
        .evaluate(sample)
        .pipe(
          Effect.catch(() =>
            events.publish(
              Info.make({
                message: "program judgment unavailable; keeping the generative result"
              })
            )
          )
        )
      return full
    })
  )
}

const join = (root: string, path: string): string =>
  `${root.replace(/[\\/]+$/, "")}/${path.replace(/^[\\/]+/, "")}`

/** The shared review rules (ADR 0027 decision 9) precede every rubric the judge scores with. */
const rubricText = (dimensions: ReadonlyArray<Dimension>): string =>
  `${reviewRulesPreamble}\n\n` +
  dimensions
    .map((dimension) => `${dimension.name} (0..${dimension.maxScore}): ${dimension.rubric}`)
    .join("\n")

/**
 * Sub-bar dimensions as Critical review issues, titled with the program they
 * belong to — the same shape the extract gate produces, so fix loops and
 * `ReviewResult.isClean` work unchanged.
 */
const issues = (
  scored: EvalResult,
  dimensions: ReadonlyArray<Dimension>,
  program: string
): ReviewResult => {
  const subBar = scored.scores.filter(
    (score) =>
      score.score < (dimensions.find((dimension) => dimension.name === score.name)?.maxScore ?? 2)
  )
  return ReviewResult.make({
    issues: subBar.map((score) =>
      ReviewIssue.make({
        severity: "Critical",
        title: `judge[${program}]: ${score.name} scored ${score.score}`,
        description: score.reasoning
      })
    ),
    summary: `judge:${program}`
  })
}

/**
 * A spec'd program with NO matching changed file is a deterministic gate
 * failure, not a silent pass. Skipping it would let the branch clear a bar the
 * old whole-branch judge would have failed. It also surfaces a mis-set
 * `program-files:` immediately — the top documented risk of the per-program
 * design — instead of quietly degrading coverage.
 */
export const unimplemented = (programs: ReadonlyArray<string>): ReviewResult =>
  ReviewResult.make({
    issues: programs.map((program) =>
      ReviewIssue.make({
        severity: "Critical",
        title: `judge[${program}]: spec'd but no implementation files changed`,
        description:
          `${program} has a committed spec but no file on this branch matches the pack's ` +
          "program-files regex for it. Either the program is unimplemented, or the pack's " +
          "`program-files:` template does not match this repo's layout — check that before " +
          "assuming the former."
      })
    ),
    summary: "judge:unimplemented"
  })

const verdictPath = (gateDir: string, label: string): string => join(gateDir, `${label}.json`)

/**
 * Evaluate one bounded judge call and store its verdict at
 * `gateDir/<label>.json`. The status is `truncated` whenever the call cut its
 * context, whatever the scores say: the findings stand, the pass does not.
 * An entry stored before statuses or file records existed does not decode, so
 * it is judged again.
 */
export const storedVerdict = <R>(
  options: Pick<ProgramJudgeOptions, "files" | "gateDir" | "dimensions">,
  label: string,
  fingerprint: ReadonlyArray<string>,
  covered: FileBlobs,
  evaluate: Effect.Effect<EvalResult, FlowError, R>,
  cache: CachedValueOptions = {}
): Effect.Effect<ProgramVerdict, FlowError, R> =>
  cachedValue(
    options.files,
    verdictPath(options.gateDir, label),
    ProgramVerdict,
    fingerprintOf([
      ...fingerprint,
      ...Object.keys(covered)
        .sort()
        .map((path) => `${path}:${covered[path] ?? ""}`)
    ]),
    trackTruncations(evaluate).pipe(
      Effect.map(({ value, recorded }) => {
        const result = issues(value, options.dimensions, label)
        return ProgramVerdict.make({
          issues: result.issues,
          summary: result.summary,
          status: lostContext(recorded) ? "truncated" : result.isClean ? "pass" : "fail",
          files: covered
        })
      })
    ),
    cache
  ).pipe(Effect.map((cached) => cached.value))

/** What the traceability pass covers, for `storedVerdict`. */
export const traceabilityFiles = (pack: Pack, blobs: FileBlobs): FileBlobs =>
  contractFiles(pack, traceabilityLabel, blobs)

const StoredEntry = Schema.fromJsonString(Schema.Struct({ result: ProgramVerdict }))

const readVerdict = Effect.fn("@llm4ts/flow/ProgramJudge.readVerdict")(function* (
  files: PlainFileStoreShape,
  gateDir: string,
  label: string
): Effect.fn.Return<ProgramVerdict | "missing" | "unreadable", FlowError> {
  const contents = yield* files.read(verdictPath(gateDir, label))
  if (contents === undefined) {
    return "missing"
  }
  return yield* Schema.decodeUnknownEffect(StoredEntry)(contents).pipe(
    Effect.map((entry) => entry.result),
    Effect.orElseSucceed(() => "unreadable" as const)
  )
})

/**
 * The files a judge can vouch for. It reads the diff of HEAD, so a file with
 * uncommitted edits is left out: it was not judged as it is.
 */
export const committedFiles = (git: GitToolShape): Effect.Effect<FileBlobs, FlowError> =>
  Effect.gen(function* () {
    const dirty = new Set(yield* git.uncommittedFiles)
    return pick(yield* git.headBlobs, (path) => !dirty.has(path))
  })

/** The files as they are now: what is committed, with uncommitted paths marked as such. */
export const currentFiles = (git: GitToolShape): Effect.Effect<FileBlobs, FlowError> =>
  Effect.gen(function* () {
    const dirty = yield* git.uncommittedFiles
    return {
      ...(yield* git.headBlobs),
      ...Object.fromEntries(dirty.map((path) => [path, "uncommitted"]))
    }
  })

export interface VerdictLookup {
  readonly files: PlainFileStoreShape
  readonly gateDir: string
  readonly pack: Pack
  readonly programs: ReadonlyArray<string>
  /** From `currentFiles`. */
  readonly current: FileBlobs
}

export interface StoredVerdict {
  /** `unknown` when the entry is unreadable, or does not cover the files as they are. */
  readonly status: VerdictStatus
  /** Paths the verdict does not cover: edited, added or removed since, or never judged. */
  readonly uncovered: ReadonlyArray<string>
}

/** What is stored for `label`, checked against the current files; `undefined` when nothing is. */
export const lookupVerdict = Effect.fn("@llm4ts/flow/ProgramJudge.lookupVerdict")(function* (
  lookup: VerdictLookup,
  label: string
): Effect.fn.Return<StoredVerdict | undefined, FlowError> {
  const { current, pack, programs } = lookup
  const verdict = yield* readVerdict(lookup.files, lookup.gateDir, label)
  if (verdict === "missing") {
    return undefined
  }
  if (verdict === "unreadable") {
    return { status: "unknown", uncovered: [] }
  }
  const expected = {
    ...contractFiles(pack, label, current),
    ...implementationFiles(pack, programs, label, current)
  }
  const uncovered = [...new Set([...Object.keys(verdict.files), ...Object.keys(expected)])]
    .filter((path) => verdict.files[path] !== current[path])
    .sort()
  return { status: uncovered.length > 0 ? "unknown" : verdict.status, uncovered }
})

/**
 * The commit to judge from: the one `named` (LLM4TS_JUDGE_BASE), else the
 * default branch. Naming the commit before the implementation is how a target
 * that has already merged is judged again.
 */
export const judgeBase = Effect.fn("@llm4ts/flow/ProgramJudge.judgeBase")(function* (
  git: GitToolShape,
  named: string | undefined
): Effect.fn.Return<string, FlowError> {
  if (named === undefined) {
    return yield* git.defaultBase
  }
  const commit = yield* git.resolveCommit(named)
  if (commit === undefined) {
    return yield* FlowAborted.make({ message: `LLM4TS_JUDGE_BASE names no commit: ${named}` })
  }
  return commit
})

/** The labels whose verdict neither passed nor failed, as `NAME status`. */
export const inconclusive = (
  statuses: Readonly<Record<string, VerdictStatus>>
): ReadonlyArray<string> =>
  Object.entries(statuses).flatMap(([label, status]) =>
    status === "pass" || status === "fail" ? [] : [`${label} ${status}`]
  )

const judgeSlice = Effect.fn("@llm4ts/flow/ProgramJudge.judgeSlice")(function* (
  options: ProgramJudgeOptions,
  label: string,
  spec: string,
  diff: string,
  covered: FileBlobs
): Effect.fn.Return<ProgramVerdict, FlowError, FlowEvents> {
  const events = yield* FlowEvents
  const rubric = rubricText(options.dimensions)
  const judge =
    options.judgment === undefined
      ? options.judge
      : withJudgment(options.judge, options.dimensions, options.judgment, events)
  // A mode switch (especially act back to observe) must not reuse the other
  // path's verdict. Checkpoint changes must run the comparison again too.
  const judgmentKey =
    options.judgment === undefined
      ? []
      : [options.judgment.mode ?? "observe", options.judgment.judgment.identity]
  // A verdict cut to the budget must not outlive a larger one.
  const limit = budget()
  const budgetKey = spec.length > limit || diff.length > limit ? [`budget:${limit}`] : []
  return yield* storedVerdict(
    options,
    label,
    [spec, diff, rubric, ...judgmentKey, ...budgetKey],
    covered,
    events.publish(Info.make({ message: `judging ${label}` })).pipe(
      Effect.andThen(
        withShrink(`judge[${label}]`, (cap) =>
          Effect.gen(function* () {
            const cappedSpec = yield* capped(`spec[${label}]`, spec, cap)
            const cappedDiff = yield* capped(`diff[${label}]`, diff, cap)
            return yield* judge
              .evaluate(
                Sample.make({ response: cappedDiff, context: cappedSpec, query: options.query })
              )
              .pipe(Effect.mapError(FlowLlmError.from))
          })
        )
      )
    )
  )
})

/**
 * What a program's verdict may claim: its contract, the files in this diff,
 * and files an earlier PASSING verdict covered that have not changed since. A
 * file that matches the program but was in neither has never been judged, and
 * leaving it out is what makes that visible to `lookupVerdict`.
 */
const coveredByProgram = Effect.fn("@llm4ts/flow/ProgramJudge.coveredByProgram")(function* (
  options: ProgramJudgeOptions,
  program: string,
  inDiff: ReadonlyArray<string>,
  blobs: FileBlobs
): Effect.fn.Return<FileBlobs, FlowError> {
  const previous = yield* readVerdict(options.files, options.gateDir, program)
  const passed = typeof previous !== "string" && previous.status === "pass" ? previous.files : {}
  const judged = new Set(inDiff)
  return {
    ...contractFiles(options.pack, program, blobs),
    ...pick(
      implementationFiles(options.pack, options.programs, program, blobs),
      (path) => judged.has(path) || passed[path] === blobs[path]
    )
  }
})

/** Nothing to judge against: the stored verdict must say so rather than keep an older pass. */
const withoutSpec = (
  options: ProgramJudgeOptions,
  program: string
): Effect.Effect<ProgramVerdict, FlowError> =>
  cachedValue(
    options.files,
    verdictPath(options.gateDir, program),
    ProgramVerdict,
    fingerprintOf([]),
    Effect.succeed(
      ProgramVerdict.make({
        issues: [
          ReviewIssue.make({
            severity: "Critical",
            title: `judge[${program}]: spec is empty`,
            description: `${program} has a spec file with no content, so nothing could be judged.`
          })
        ],
        summary: `judge:${program}`,
        status: "unknown",
        files: {}
      })
    )
  ).pipe(Effect.map((cached) => cached.value))

/**
 * Judge every program whose files changed, plus one pass over the unassigned
 * remainder. Each verdict is cached at `gateDir/<NAME>.json`, fingerprinted
 * over the spec, the diff slice, and the rubric it judged — so re-running
 * after a crash re-judges only what changed.
 */
export const judgeAllPrograms = Effect.fn("@llm4ts/flow/ProgramJudge.judgeAll")(function* (
  options: ProgramJudgeOptions
): Effect.fn.Return<ProgramVerdicts, FlowError, FlowEvents> {
  const changed = yield* options.git.changedFilesVsBase(options.base)
  const { byProgram, unassigned } = groupFiles(options.pack, options.programs, changed)
  const active = options.programs.filter((program) => (byProgram[program] ?? []).length > 0)
  const untouched = options.programs.filter((program) => (byProgram[program] ?? []).length === 0)

  const blobs = yield* committedFiles(options.git)

  const perProgram: Array<ProgramVerdict> = []
  const statuses: Record<string, VerdictStatus> = Object.fromEntries(
    untouched.map((program) => [program, "unknown"])
  )
  for (const program of active) {
    const spec = yield* options.specFor(program)
    // The file slice comes from groupFiles — re-deriving it per program would
    // be N+1 git invocations for the same answer.
    const diff = yield* options.git.diffVsBaseScoped(options.base, byProgram[program] ?? [])
    const verdict =
      spec.trim().length === 0
        ? yield* withoutSpec(options, program)
        : yield* judgeSlice(
            options,
            program,
            spec,
            diff,
            yield* coveredByProgram(options, program, byProgram[program] ?? [], blobs)
          )
    perProgram.push(verdict)
    statuses[program] = verdict.status
  }

  if (unassigned.length > 0) {
    const diff = yield* options.git.diffVsBaseScoped(options.base, unassigned)
    const specs = yield* Effect.forEach(options.programs, options.specFor).pipe(
      Effect.map((all) => all.join("\n\n"))
    )
    const verdict = yield* judgeSlice(
      options,
      unassignedLabel,
      specs,
      diff,
      implementationFiles(options.pack, options.programs, unassignedLabel, blobs)
    )
    perProgram.push(verdict)
    statuses[unassignedLabel] = verdict.status
  }

  const merged = mergeReviewResults([...perProgram, unimplemented(untouched)])
  return ProgramVerdicts.make({ issues: merged.issues, summary: merged.summary, statuses })
})
