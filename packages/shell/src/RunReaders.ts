import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Board, BoardVersion } from "@llm4ts/flow/BoardSync"
import { loadCostLedger } from "@llm4ts/flow/CostLedger"
import {
  buildCostReport,
  reconcileWithLedger,
  usageSamplesFromTrace
} from "@llm4ts/flow/CostReport"
import { describeFlowError, type FlowError } from "@llm4ts/flow/FlowError"
import { FlowEvent } from "@llm4ts/flow/FlowEvents"
import { RunOutcome, type TraceLine } from "@llm4ts/flow/FlowRecorder"
import {
  CostsOut,
  Diagnosis,
  RunStatus,
  type LaneStatusOut,
  type MeaningfulEvent,
  type OperatorRunState
} from "@llm4ts/flow/OperatorSchemas"
import { loadVersioned, type PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { parsePlan } from "@llm4ts/flow/Plan"
import { readTrace } from "@llm4ts/flow/Replay"
import { emptyTree, reduceTree, treeInputsOfTrace, type TreeState } from "@llm4ts/runner/AgentTree"
import { digestedTags, presentationOf, type DigestLine } from "@llm4ts/runner/EventPresentation"
import { summarizeTree } from "@llm4ts/runner/RunSummary"
import { loadTranscript, tailLinesOf, type TranscriptFiles } from "@llm4ts/runner/Transcripts"

/**
 * Read-only answers about a run, from the files it writes: how it stands,
 * what happened since a sequence number, why it failed, what it cost. Every
 * reader takes the file store as a parameter, so a test feeds it a memory
 * store and the MCP operator feeds it the real one.
 */

export class TraceUnreadable extends Schema.TaggedError<TraceUnreadable>()("TraceUnreadable", {
  path: Schema.String,
  message: Schema.String
}) {}

export interface RunSources {
  readonly files: PlainFileStoreShape
  /**
   * Relative paths of every regular file under a directory, recursively (e.g.
   * "task-2/1-pnpm-test.log"), never directory names; none when it does not exist.
   */
  readonly listFiles: (directory: string) => ReadonlyArray<string>
}

export interface TraceFold {
  readonly lines: ReadonlyArray<TraceLine>
  readonly state: TreeState
  readonly seq: number
}

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(FlowEvent))
const isOutcome = Schema.is(RunOutcome)

const eventOf = (line: TraceLine): FlowEvent | undefined => {
  const raw = line.fields.event
  return typeof raw === "string" ? Option.getOrUndefined(decodeEvent(raw)) : undefined
}

const unreadable =
  (path: string) =>
  (error: FlowError): TraceUnreadable =>
    TraceUnreadable.make({ path, message: describeFlowError(error) })

const readLines = (
  files: PlainFileStoreShape,
  path: string
): Effect.Effect<ReadonlyArray<TraceLine>, TraceUnreadable> =>
  readTrace(files, path).pipe(Effect.mapError(unreadable(path)))

const lastSeq = (lines: ReadonlyArray<TraceLine>): number => lines[lines.length - 1]?.seq ?? 0

/** The trace folded into the watch TUI's tree, seeded from the epic's board when there is one. */
export const foldTrace = (
  files: PlainFileStoreShape,
  tracePath: string,
  boardDir?: string
): Effect.Effect<TraceFold, TraceUnreadable> =>
  Effect.gen(function* () {
    const lines = yield* readLines(files, tracePath)
    const board =
      boardDir === undefined
        ? undefined
        : yield* loadVersioned(files, join(boardDir, "board.json"), BoardVersion, Board).pipe(
            Effect.catch(() => Effect.succeed(undefined))
          )
    const start = emptyTree(
      board === undefined
        ? {}
        : {
            title: board.title.replace(/^Epic:\s*/u, "epic "),
            stories: board.items.map((item) => ({ id: item.id, status: item.status }))
          }
    )
    const state = treeInputsOfTrace(lines).reduce(reduceTree, start)
    return { lines, state, seq: lastSeq(lines) }
  })

export const runStatusOf = (
  fold: TraceFold,
  run: {
    readonly runId: string
    readonly flow: string
    readonly state: OperatorRunState
  },
  now: number
): RunStatus => {
  const { state } = fold
  const lanes = state.lanes.map((lane): LaneStatusOut => {
    const stage = lane.stages[lane.stages.length - 1]
    return {
      id: lane.id,
      status: lane.status,
      ...(stage === undefined ? {} : { stage }),
      ...(lane.executor === undefined ? {} : { executor: lane.executor }),
      ...(lane.activity === undefined ? {} : { activity: lane.activity.text }),
      lastEventAgeMs: Math.max(0, Math.round(now - lane.lastEventAt)),
      costUsd: lane.costUsd
    }
  })
  const unenforceable = fold.lines.flatMap((line) => {
    const event = eventOf(line)
    return event?._tag === "CapabilityUnenforceable" ? [event.detail] : []
  })
  const end = state.ended === undefined ? now : (state.now ?? now)
  return RunStatus.make({
    runId: run.runId,
    state: run.state,
    ...(state.ended !== undefined && isOutcome(state.ended) ? { ended: state.ended } : {}),
    elapsedMs: state.startedAt === undefined ? 0 : Math.max(0, Math.round(end - state.startedAt)),
    lanes,
    stories: state.stories.map((story) => ({ id: story.id, status: story.status })),
    tokens: Math.round(state.tokens),
    costUsd: state.costUsd,
    warnings: [
      ...unenforceable,
      ...state.exclusions.map((entry) => `${entry.executor} excluded: ${entry.reason}`)
    ],
    seq: fold.seq,
    summary: summarizeTree(state, run.flow)
  })
}

/** Trace kinds a digest shows: the events with a digest line, and the run's end (a trace line, not an event). */
export const meaningfulKinds: ReadonlySet<string> = new Set([...digestedTags, "RunEnded"])

const textOf = (event: FlowEvent): DigestLine | undefined => presentationOf(event).digest?.(event)

export const meaningfulEventsAfter = (
  lines: ReadonlyArray<TraceLine>,
  sinceSeq: number
): ReadonlyArray<MeaningfulEvent> =>
  lines.flatMap((line): ReadonlyArray<MeaningfulEvent> => {
    if (line.seq <= sinceSeq || !meaningfulKinds.has(line.kind)) {
      return []
    }
    if (line.kind === "RunEnded") {
      const outcome = line.fields.outcome
      return [
        {
          seq: line.seq,
          at: line.timestamp,
          kind: line.kind,
          text: `run ${typeof outcome === "string" ? outcome : "completed"}`
        }
      ]
    }
    const event = eventOf(line)
    const rendered = event === undefined ? undefined : textOf(event)
    return rendered === undefined
      ? []
      : [
          {
            seq: line.seq,
            at: line.timestamp,
            kind: line.kind,
            ...(rendered.lane === undefined ? {} : { lane: rendered.lane }),
            text: rendered.text
          }
        ]
  })

export const eventsAfter = (
  lines: ReadonlyArray<TraceLine>,
  sinceSeq: number,
  kinds: ReadonlyArray<string> | undefined,
  limit: number
): ReadonlyArray<TraceLine> =>
  lines
    .filter(
      (line) =>
        line.seq > sinceSeq && (kinds === undefined || kinds.some((kind) => kind === line.kind))
    )
    .slice(0, Math.max(0, limit))

const digestTail = 40
const tailRows = 30
const tailWidth = 120

const quiet = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A | undefined> =>
  effect.pipe(Effect.catch(() => Effect.succeed(undefined)))

const capText = (text: string, remaining: number): string => text.slice(0, Math.max(0, remaining))

/** The last rows of each log in a directory, within what is left of a character budget. */
export const tailGateLogs = (
  sources: RunSources,
  directory: string | undefined,
  budget: number
): Effect.Effect<{
  readonly tails: ReadonlyArray<{ readonly path: string; readonly tail: string }>
  readonly remaining: number
}> =>
  Effect.gen(function* () {
    const tails: Array<{ path: string; tail: string }> = []
    let remaining = budget
    if (directory !== undefined) {
      for (const name of sources.listFiles(directory)) {
        const path = join(directory, name)
        const text = yield* quiet(sources.files.read(path))
        if (text === undefined || remaining <= 0) continue
        const tail = capText(text.trimEnd().split(/\r?\n/u).slice(-tailRows).join("\n"), remaining)
        remaining -= tail.length
        tails.push({ path, tail })
      }
    }
    return { tails, remaining }
  })

/** The last rows of one lane's transcript, capped to what is left of a character budget. */
export const tailTranscript = (
  sources: RunSources,
  directory: string | undefined,
  lane: string,
  budget: number
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const out: Array<string> = []
    if (directory === undefined) return out
    let remaining = budget
    const transcriptFiles: TranscriptFiles = {
      read: (path) => quiet(sources.files.read(path)),
      list: sources.listFiles
    }
    const entries = yield* loadTranscript(transcriptFiles, directory, { lane })
    const rows = tailLinesOf(entries, { lane }, undefined, tailWidth, tailRows) ?? []
    for (const row of rows) {
      if (remaining <= 0) break
      const kept = capText(row, remaining)
      remaining -= kept.length
      out.push(kept)
    }
    return out
  })

export const runDiagnosisOf = (
  sources: RunSources,
  args: {
    readonly runId: string
    readonly tracePath: string
    readonly planPath: string | undefined
    readonly transcriptsDir: string | undefined
    readonly gateLogDir: string | undefined
    readonly budget: number
  }
): Effect.Effect<Diagnosis, TraceUnreadable> =>
  Effect.gen(function* () {
    const lines = yield* readLines(sources.files, args.tracePath)
    const events = lines.flatMap((line) => {
      const event = eventOf(line)
      return event === undefined ? [] : [event]
    })
    const failed = events.filter(
      (event) => event._tag === "StageFailed" || event._tag === "Aborted"
    )
    const last = failed[failed.length - 1]
    const failure =
      last === undefined
        ? undefined
        : last._tag === "StageFailed"
          ? {
              stage: last.stage,
              message: last.message,
              ...(last.lane === undefined ? {} : { lane: last.lane })
            }
          : last._tag === "Aborted"
            ? { message: last.message }
            : undefined

    const markdown =
      args.planPath === undefined ? undefined : yield* quiet(sources.files.read(args.planPath))
    const plan = markdown === undefined ? undefined : yield* quiet(parsePlan(markdown))
    const taskLines = (plan?.tasks ?? []).map(
      (task) => `- [${task.completed ? "x" : " "}] ${task.title}`
    )
    const recent = events
      .flatMap((event) =>
        event._tag === "Info"
          ? [event.message]
          : event._tag === "StageFailed"
            ? [`${event.stage} failed: ${event.message}`]
            : []
      )
      .slice(-digestTail)
    const digest = capText([...taskLines, ...recent].join("\n"), args.budget)
    const remaining = args.budget - digest.length

    const gateTails = yield* tailGateLogs(sources, args.gateLogDir, remaining)
    const transcript = yield* tailTranscript(
      sources,
      args.transcriptsDir,
      "run",
      gateTails.remaining
    )

    return Diagnosis.make({
      runId: args.runId,
      digest,
      ...(failure === undefined ? {} : { failure }),
      gateLogTails: gateTails.tails,
      transcriptTail: transcript
    })
  })

const ledgerTolerance = 0.005

const costOf = (report: {
  readonly measured: { readonly costUsd?: number }
  readonly estimated: { readonly costUsd?: number }
}): number => (report.measured.costUsd ?? 0) + (report.estimated.costUsd ?? 0)

/** A run whose costs are read: its trace, and the ledger its line may be in. */
export interface RunCostSource {
  readonly tracePath: string
  readonly ledgerPath: string
  readonly runId: string
}

/**
 * Runs' costs as one (a single run, or a swarm's units): each trace folded
 * and topped up from its run's `costs.jsonl` line
 * (`CostReport.reconcileWithLedger`), so `total` is what the runs themselves
 * printed even when a trace lost lines; `fromLedger` is how much of it the
 * ledger supplied. `ledger` is the ledger lines' sum when every run has one.
 * `differs` is left for a run whose trace says more than its ledger line,
 * which no line can fill.
 */
export const costsOfRuns = (
  files: PlainFileStoreShape,
  runs: ReadonlyArray<RunCostSource>
): Effect.Effect<CostsOut, TraceUnreadable> =>
  Effect.gen(function* () {
    const parts = yield* Effect.forEach(runs, (run) =>
      Effect.gen(function* () {
        const traced = usageSamplesFromTrace(yield* readLines(files, run.tracePath))
        const records = yield* loadCostLedger(files, run.ledgerPath).pipe(
          Effect.mapError(unreadable(run.ledgerPath))
        )
        const record = records.find((candidate) => candidate.runId === run.runId)
        const reconciled =
          record === undefined ? traced : reconcileWithLedger(traced, [record]).samples
        return {
          traced,
          reconciled,
          total: costOf(buildCostReport(reconciled)),
          ledger: record?.totalCostUsd
        }
      })
    )
    const report = buildCostReport(parts.flatMap((part) => part.reconciled))
    const total = costOf(report)
    const fromLedger = total - costOf(buildCostReport(parts.flatMap((part) => part.traced)))
    const ledgers = parts.flatMap((part) => (part.ledger === undefined ? [] : [part.ledger]))
    const ledger =
      parts.length > 0 && ledgers.length === parts.length
        ? ledgers.reduce((sum, value) => sum + value, 0)
        : undefined
    return CostsOut.make({
      report,
      total,
      ...(ledger === undefined ? {} : { ledger }),
      ...(fromLedger > ledgerTolerance ? { fromLedger } : {}),
      differs: parts.some(
        (part) => part.ledger !== undefined && Math.abs(part.total - part.ledger) > ledgerTolerance
      )
    })
  })
