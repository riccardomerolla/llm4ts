import { spawnSync } from "node:child_process"
import * as Clock from "effect/Clock"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Semaphore from "effect/Semaphore"
import type * as Scope from "effect/Scope"
import {
  eventLanes,
  type FlowEvent,
  type FlowEventHub,
  laneOf,
  type LaneRef,
  rosterEventMessage,
  type ReviewFindings
} from "@llm4ts/flow/FlowEvents"
import { atLeast, controlText, presentationOf, type Verbosity } from "./EventPresentation.ts"
import { formatCount } from "./Format.ts"
import { endsStage, makeRunFold, openLane, type RunLane, type RunState } from "./RunFold.ts"

/** Lives in `Format`, which the `watch --web` page shares; kept here for importers. */
export { formatCount }

export const parseVerbosity = (value: string | undefined): Verbosity => {
  switch (value?.trim().toLowerCase()) {
    case "quiet":
      return "Quiet"
    case "verbose":
      return "Verbose"
    case "debug":
      return "Debug"
    default:
      return "Normal"
  }
}

export const rendersEvent = (verbosity: Verbosity, event: FlowEvent): boolean => {
  const { line } = presentationOf(event)
  return typeof line === "function"
    ? line(event, verbosity)
    : line !== "never" && atLeast(verbosity, line)
}

export const terminalSafe = (value: string): string => {
  let safe = ""
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    const escapedCsi = code === 27 && value.charAt(index + 1) === "["
    if (escapedCsi || code === 155) {
      index += escapedCsi ? 2 : 1
      while (index < value.length) {
        const terminator = value.charCodeAt(index)
        if (terminator >= 64 && terminator <= 126) {
          break
        }
        index += 1
      }
      continue
    }
    const escapedOsc = code === 27 && value.charAt(index + 1) === "]"
    if (escapedOsc || code === 157) {
      index += escapedOsc ? 2 : 1
      while (index < value.length) {
        const current = value.charCodeAt(index)
        if (current === 7) {
          break
        }
        if (current === 27 && value.charAt(index + 1) === "\\") {
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    const allowedWhitespace = code === 9 || code === 10 || code === 13
    if (allowedWhitespace || (code >= 32 && !(code >= 127 && code <= 159))) {
      safe += value.charAt(index)
    }
  }
  return safe
}

const Ansi = Object.freeze({
  reset: "\u001b[0m",
  cyan: "\u001b[36m",
  blue: "\u001b[34m",
  magenta: "\u001b[35m",
  yellow: "\u001b[33m",
  greenBold: "\u001b[1;32m",
  boldMagenta: "\u001b[1;35m",
  green: "\u001b[32m",
  red: "\u001b[31m",
  yellowBold: "\u001b[1;33m",
  darkGray: "\u001b[90m"
})

export interface TerminalPalette {
  readonly enabled: boolean
  readonly stageStart: (label: string) => string
  readonly stageDone: (label: string) => string
  readonly fail: (label: string) => string
  readonly warn: (label: string) => string
  readonly info: (label: string) => string
  readonly dim: (text: string) => string
  readonly assistant: (text: string) => string
  readonly toolCall: (tool: string, args: string) => string
  readonly status: (frame: string, label: string) => string
  /** A lane's tag, in the lane's own colour (`index` picks it). */
  readonly lane: (index: number, text: string) => string
}

const laneColours = [Ansi.cyan, Ansi.yellow, Ansi.blue, Ansi.greenBold, Ansi.magenta]

export const makeTerminalPalette = (enabled: boolean): TerminalPalette => {
  const paint = (code: string, text: string): string =>
    enabled ? `${code}${text}${Ansi.reset}` : text
  return {
    enabled,
    stageStart: (label) => `${paint(Ansi.boldMagenta, "▶ ")}${label}`,
    stageDone: (label) => `${paint(Ansi.green, "✔ ")}${label}`,
    fail: (label) => `${paint(Ansi.red, "✖ ")}${label}`,
    warn: (label) => `${paint(Ansi.yellowBold, "▲ ")}${label}`,
    info: (label) => paint(Ansi.darkGray, `· ${label}`),
    dim: (text) => paint(Ansi.darkGray, text),
    assistant: (text) => `${paint(Ansi.boldMagenta, "● ")}${text}`,
    toolCall: (tool, args) => {
      const head = paint(Ansi.yellowBold, `● ${tool}`)
      return args.length === 0 ? head : `${head} ${paint(Ansi.darkGray, `(${args})`)}`
    },
    status: (frame, label) => `${paint(Ansi.boldMagenta, frame)} ${label}`,
    lane: (index, text) => paint(laneColours[index % laneColours.length] ?? Ansi.cyan, text)
  }
}

export const formatDurationMs = (milliseconds: number): string => {
  if (milliseconds < 1_000) {
    return `${Math.max(0, Math.round(milliseconds))}ms`
  }
  const seconds = milliseconds / 1_000
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`
  }
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  return `${minutes}m${rest.toString().padStart(2, "0")}s`
}

export const plainTerminalPalette = makeTerminalPalette(false)

/** Issues listed under a review line at normal verbosity; `--verbose` lists all. */
export const reviewFindingsShown = 5

const severityRank = { Critical: 0, Warning: 1, Info: 2 } as const

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`

/**
 * A review round as the operator reads it: how many issues of each severity
 * and whether the coder is now fixing them, then the most severe ones with
 * where they are.
 */
export const reviewFindingsText = (
  event: ReviewFindings,
  palette: TerminalPalette,
  shown: number
): string => {
  const safe = terminalSafe
  const count = (severity: "Critical" | "Warning" | "Info"): number =>
    event.issues.filter((issue) => issue.severity === severity).length
  const breakdown = [
    [count("Critical"), "critical"],
    [count("Warning"), "warning"],
    [count("Info"), "info"]
  ]
    .filter(([n]) => n !== 0)
    .map(([n, label]) => `${n} ${label}`)
    .join(", ")
  const total = plural(event.issues.length, "issue")
  const head = event.settled
    ? event.issues.length === 0
      ? `review settled after round ${event.round}: clean`
      : `review settled after round ${event.round}: ${total} left (${breakdown})`
    : `review round ${event.round}: ${total} (${breakdown}), fixing`
  const sorted = [...event.issues].sort(
    (left, right) => severityRank[left.severity] - severityRank[right.severity]
  )
  const listed = sorted.slice(0, Math.max(0, shown)).map((issue) => {
    const where =
      issue.file === undefined
        ? ""
        : `${safe(issue.file)}${issue.line === undefined ? "" : `:${issue.line}`} — `
    const title = safe(issue.title).replace(/\s+/g, " ").trim()
    const text = `${where}${title.length > 160 ? `${title.slice(0, 159)}…` : title}`
    return issue.severity === "Critical"
      ? palette.fail(text)
      : issue.severity === "Warning"
        ? palette.warn(text)
        : palette.info(text)
  })
  const rest = sorted.length - listed.length
  return [
    palette.info(head),
    ...listed.map((line) => `  ${line}`),
    ...(rest > 0 ? [`  ${palette.dim(`… ${rest} more (--verbose lists them all)`)}`] : [])
  ].join("\n")
}

export const terminalLine = (
  event: FlowEvent,
  palette: TerminalPalette = plainTerminalPalette,
  verbosity: Verbosity = "Normal"
): string => {
  const safe = terminalSafe
  switch (event._tag) {
    case "ReviewFindings":
      return reviewFindingsText(
        event,
        palette,
        verbosity === "Verbose" || verbosity === "Debug" ? event.issues.length : reviewFindingsShown
      )
    case "JudgmentObserved":
    case "BlackboardRun":
    case "UsageProgress":
    case "StoryJudged":
    case "SupervisorActed":
    case "RoundtableTurn":
    case "BriefReported":
    case "Timed":
    case "TasksPlanned":
    case "TaskStarted":
    case "TaskCompleted":
    case "StoryStatusChanged":
      // Tasks are stages and board moves are outcome lines already; the typed
      // events feed the tree and the trace.
      return ""
    case "Began":
      return event.kind === "gate" ? palette.info(`running ${safe(event.label)}`) : ""
    case "StageStarted":
      return palette.stageStart(safe(event.stage))
    case "StageCompleted":
      return palette.stageDone(safe(event.stage))
    case "StageFailed":
      return palette.fail(`${safe(event.stage)} — ${safe(event.message)}`)
    case "Aborted":
      return palette.fail(`aborted: ${safe(event.message)}`)
    case "Info":
      return palette.info(safe(event.message))
    case "CriterionChecked":
      return palette.info(`criterion ${safe(event.tag)}: ${event.status}`)
    case "ControlApplied":
      return palette.info(`control: ${safe(controlText(event))}`)
    case "ControlRefused":
      return palette.fail(`control: ${safe(controlText(event))}`)
    case "Parked":
      return palette.info(
        `parked${event.mvp ? " (MVP)" : ""}: ${safe(event.story)} — ${safe(event.item)} (${safe(event.reason)})`
      )
    case "ToolUse":
      return palette.toolCall(safe(event.tool), safe(event.args))
    case "AssistantMessage":
      return palette.assistant(safe(event.text).trim())
    case "TokensUsed":
      return palette.info(
        `tokens: ${safe(event.agent)} ${event.usage.prompt} in / ${event.usage.completion} out`
      )
    case "CapabilityUsed":
      return palette.info(`capability ${safe(event.capability)}: ${safe(event.operation)}`)
    case "CapabilityDenied":
      return palette.fail(
        `capability denied: ${safe(event.capability)} for ${safe(event.operation)}`
      )
    case "CapabilityUnenforceable":
      return palette.fail(`capability unenforceable: ${safe(event.detail)}`)
    case "ReviewFindingDemoted":
      return palette.dim(
        `review: ${safe(event.lens)} finding "${safe(event.title)}" ${event.from} → ${event.to} (${safe(event.reason)})`
      )
    case "EvidenceChecked":
      return event.unchecked === true
        ? palette.dim(`evidence: ${safe(event.task)} — no tool transcript, claims not checked`)
        : event.unverified > 0
          ? palette.fail(
              `evidence: ${safe(event.task)} — ${event.unverified} of ${event.claimed} claimed command(s) never ran`
            )
          : palette.dim(
              `evidence: ${safe(event.task)} — ${event.claimed} claimed command(s) ran${event.confidence === undefined ? "" : `, confidence ${event.confidence}`}`
            )
    case "ExecutorLeased":
    case "ExecutorReleased":
    case "ExecutorExcluded":
    case "ExecutorResumed":
    case "ExecutorHandedOver": {
      const message = rosterEventMessage(event)
      return message === undefined ? "" : palette.info(safe(message))
    }
  }
}

export const indentBlock = (depth: number, rendered: string): string => {
  const padding = "  ".repeat(Math.max(0, depth))
  const lines = rendered.split("\n")
  return lines.map((line, index) => `${padding}${index === 0 ? "" : "  "}${line}`).join("\n")
}

export const indentDepths = (events: ReadonlyArray<FlowEvent>): ReadonlyArray<number> => {
  let depth = 0
  return events.map((event) => {
    if (endsStage(event)) {
      depth = Math.max(0, depth - 1)
      return depth
    }
    const current = depth
    if (event._tag === "StageStarted") {
      depth += 1
    }
    return current
  })
}

export interface TerminalSurface {
  readonly palette: TerminalPalette
  readonly log: (line: string) => Effect.Effect<void>
  readonly setStatus: (label: string | undefined) => Effect.Effect<void>
  readonly suspend: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export const makePlainTerminalSurface = (
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)
): TerminalSurface => ({
  palette: plainTerminalPalette,
  log: (line) => Effect.sync(() => write(line)),
  setStatus: (_label) => Effect.void,
  suspend: (effect) => effect
})

const spinnerFrames = Object.freeze(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"])
const clearLine = "\r\u001b[2K"
const clearToEnd = "\u001b[J"
const wrapOff = "\u001b[?7l"
const wrapOn = "\u001b[?7h"

export interface TerminalOutput {
  readonly isTTY?: boolean
  readonly columns?: number
  readonly write: (text: string) => unknown
}

/** Cuts a plain status line to the terminal's width, so a wrapped line never breaks the redraw. */
export const fitToWidth = (line: string, columns: number | undefined): string =>
  columns === undefined || columns < 8 || line.length <= columns - 2
    ? line
    : `${line.slice(0, columns - 3)}…`

export const terminalSupportsColor = (
  output: TerminalOutput,
  environment: Readonly<Record<string, string | undefined>>
): boolean => output.isTTY === true && environment.NO_COLOR === undefined

export const makeLiveTerminalSurface = Effect.fn("@llm4ts/runner/Terminal.makeLive")(function* (
  write: (text: string) => void = (text) => {
    process.stdout.write(text)
  },
  palette: TerminalPalette = makeTerminalPalette(true),
  tick: Duration.Input = "100 millis",
  columns: () => number | undefined = () => process.stdout.columns
): Effect.fn.Return<TerminalSurface, never, Scope.Scope> {
  const lock = yield* Semaphore.make(1)
  const status = yield* Ref.make<string | undefined>(undefined)
  const frame = yield* Ref.make(0)
  const suspended = yield* Ref.make(false)
  // How many lines the status block took when last drawn: a multi-line
  // block (one row per concurrent story) is cleared line by line upwards.
  const drawn = yield* Ref.make(0)
  const emit = (text: string): Effect.Effect<void> => Effect.sync(() => write(text))
  // Back to the block's first line, then clear to the end of the screen.
  // Counting on the rows we drew (not on how the terminal wrapped them) is
  // safe because the block is drawn with line wrap off.
  const clearStatus = Effect.flatMap(Ref.getAndSet(drawn, 0), (lines) =>
    emit(lines <= 1 ? `${clearLine}${clearToEnd}` : `\u001b[${lines - 1}A${clearLine}${clearToEnd}`)
  )
  const drawStatus = Effect.gen(function* () {
    if (yield* Ref.get(suspended)) {
      return
    }
    const label = yield* Ref.get(status)
    if (label !== undefined) {
      const currentFrame = yield* Ref.get(frame)
      const width = columns()
      const rows = label.split("\n")
      // Line wrap is off while the block is drawn: a row wider than the
      // terminal (an ambiguous-width character such as "·" counts two
      // columns in some terminals) is clipped instead of wrapping onto a
      // line the next redraw would not clear.
      yield* emit(
        `${wrapOff}${rows
          .map((row, index) =>
            palette.status(
              index === 0 ? (spinnerFrames[currentFrame % spinnerFrames.length] ?? "·") : " ",
              fitToWidth(row, width === undefined ? undefined : width - 2)
            )
          )
          .join("\n")}${wrapOn}`
      )
      yield* Ref.set(drawn, rows.length)
    }
  })
  const surface: TerminalSurface = {
    palette,
    log: (line) =>
      lock.withPermit(
        clearStatus.pipe(Effect.andThen(emit(`${line}\n`)), Effect.andThen(drawStatus))
      ),
    setStatus: (label) =>
      lock.withPermit(
        clearStatus.pipe(Effect.andThen(Ref.set(status, label)), Effect.andThen(drawStatus))
      ),
    suspend: (effect) =>
      lock
        .withPermit(Ref.set(suspended, true).pipe(Effect.andThen(clearStatus)))
        .pipe(
          Effect.andThen(effect),
          Effect.ensuring(
            lock.withPermit(Ref.set(suspended, false).pipe(Effect.andThen(drawStatus)))
          )
        )
  }
  yield* Effect.sleep(tick).pipe(
    Effect.andThen(Ref.update(frame, (current) => current + 1)),
    Effect.andThen(lock.withPermit(clearStatus.pipe(Effect.andThen(drawStatus)))),
    Effect.forever,
    Effect.forkScoped
  )
  yield* Effect.addFinalizer(() => lock.withPermit(clearStatus))
  return surface
})

const hideCursor = "\u001b[?25l"
const showCursor = "\u001b[?25h"

/** Re-raise only when no other listener remains to handle the signal. */
export const shouldReraise = (otherListeners: number): boolean => otherListeners === 0

/**
 * While the live status block is on screen, keystrokes must not be echoed:
 * an arrow key (or a trackpad scroll the terminal turns into one) echoes as
 * `^[[A` at the cursor, which sits at the end of the last status row, wraps
 * onto a new line, and leaves the row behind as a stale copy. Echo goes off
 * (Ctrl-C still interrupts: only echo changes) and the cursor is hidden;
 * both come back when the surface closes or the process exits.
 */
const quietTerminalInput = (
  write: (text: string) => void
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const input = process.stdin
    const stty = (setting: string): void => {
      if (process.platform !== "win32" && input.isTTY === true) {
        spawnSync("stty", [setting], { stdio: ["inherit", "ignore", "ignore"] })
      }
    }
    let restored = false
    const restore = (): void => {
      if (!restored) {
        restored = true
        stty("echo")
        write(showCursor)
      }
    }
    // A signal kills the process without an "exit" event: restore first,
    // then let the signal do what it would have done.
    const onSignal = (signal: NodeJS.Signals): void => {
      restore()
      if (shouldReraise(process.listenerCount(signal))) process.kill(process.pid, signal)
    }
    yield* Effect.sync(() => {
      stty("-echo")
      write(hideCursor)
      process.once("exit", restore)
      process.once("SIGINT", onSignal)
      process.once("SIGTERM", onSignal)
    })
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.off("exit", restore)
        process.off("SIGINT", onSignal)
        process.off("SIGTERM", onSignal)
        restore()
      })
    )
  })

export const makeTerminalSurface = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
  output: TerminalOutput = process.stdout
): Effect.Effect<TerminalSurface, never, Scope.Scope> => {
  const write = (text: string): void => {
    output.write(text)
  }
  return terminalSupportsColor(output, environment)
    ? Effect.andThen(
        quietTerminalInput(write),
        makeLiveTerminalSurface(
          write,
          makeTerminalPalette(true),
          "100 millis",
          () => output.columns
        )
      )
    : Effect.succeed(makePlainTerminalSurface((line) => write(`${line}\n`)))
}

export interface TerminalRunStats {
  readonly stagesCompleted: number
  readonly stagesFailed: number
}

export interface TerminalConsumer {
  readonly stats: Effect.Effect<TerminalRunStats>
  readonly awaitDrained: (timeout?: Duration.Input) => Effect.Effect<void>
}

export interface TerminalConsumerOptions {
  readonly timestamps?: boolean
}

interface OpenStage {
  readonly name: string
  readonly startedAt: number
}

/**
 * The lane an event belongs to on screen (a concurrent story), if it carries
 * one. This is `laneOf` with two exclusions, both kept as they were:
 * - an event whose producer names its lane (a verdict, a roundtable turn, an
 *   evidence check, a parked item) prints, when it prints, as a line of the
 *   run: only the events `withLane` stamps drive a lane's row;
 * - `Timed` and `Began`: one arriving after its lane's last stage closed
 *   would reopen a row that never closes (`UsageProgress` has the same
 *   hazard and is guarded where the consumer reads it).
 */
export const laneOfEvent = (event: FlowEvent): LaneRef | undefined =>
  eventLanes[event._tag].lane !== "stamped" || event._tag === "Timed" || event._tag === "Began"
    ? undefined
    : laneOf(event)

/** `bonifici-list · lemonade-deepseek` — how a lane is named on screen. */
export const laneLabel = (lane: string, executor: string | undefined): string =>
  executor === undefined ? lane : `${lane} · ${executor}`

/**
 * Whether a laned event is printed as its own line. With several stories
 * running, tool calls are counted on each story's status row instead;
 * `Verbose` prints them all, tagged.
 */
export const rendersLanedEvent = (verbosity: Verbosity, event: FlowEvent): boolean =>
  event._tag === "ToolUse"
    ? verbosity === "Verbose" || verbosity === "Debug"
    : rendersEvent(verbosity, event)

/** Tokens of the completed calls, and of each call still streaming. */
interface Usage {
  readonly tokens: TokenTally
  readonly inFlight: ReadonlyMap<string, TokenTally>
}

/**
 * A concurrent story on screen, with a stage stack of its own: one shared stack
 * would interleave the stories' stages and close the wrong one.
 */
interface TerminalLane extends RunLane<OpenStage>, Usage {
  /** Picks its colour: how many lanes were on screen when it opened. */
  readonly index: number
  readonly tools: number
  readonly lastTool: { readonly tool: string; readonly at: number } | undefined
}

/** The shared run state; its own usage is that of events outside any lane. */
interface TerminalState extends RunState<OpenStage, TerminalLane>, Usage {
  readonly stats: TerminalRunStats
}

/** Tokens in and out so far; `estimated` once any report was an estimate. */
export interface TokenTally {
  readonly input: number
  readonly output: number
  readonly estimated: boolean
}

const noUsage: Usage = {
  tokens: { input: 0, output: 0, estimated: false },
  inFlight: new Map()
}

/** The completed calls' tally plus every call still streaming. */
const withInFlight = ({ tokens, inFlight }: Usage): TokenTally => {
  let input = tokens.input
  let output = tokens.output
  for (const call of inFlight.values()) {
    input += call.input
    output += call.output
  }
  return { input, output, estimated: tokens.estimated }
}

/** The usage once an event reported some: a finished call adds, a streaming one replaces itself. */
const usageAfter = (usage: Usage, event: FlowEvent): Usage => {
  if (event._tag === "TokensUsed") {
    const { tokens } = usage
    return {
      ...usage,
      tokens: {
        input: tokens.input + event.usage.prompt,
        output: tokens.output + event.usage.completion,
        estimated: tokens.estimated || event.model?.startsWith("estimated:") === true
      }
    }
  }
  if (event._tag !== "UsageProgress") {
    return usage
  }
  const inFlight = new Map(usage.inFlight)
  if (event.done === true || event.usage === undefined) {
    inFlight.delete(event.call)
  } else {
    inFlight.set(event.call, {
      input: event.usage.prompt,
      output: event.usage.completion,
      estimated: false
    })
  }
  return { ...usage, inFlight }
}

/**
 * Any event of a lane puts it on screen, and it leaves with its last open
 * stage. A stage's end closes the innermost one, whatever its name.
 */
const foldRun = makeRunFold<OpenStage, TerminalLane>({
  laneOf: laneOfEvent,
  open: (_event, at, tagged, known, lanes) =>
    known === undefined
      ? {
          ...openLane(tagged.lane, at, tagged.executor),
          ...noUsage,
          index: lanes.length,
          tools: 0,
          lastTool: undefined
        }
      : undefined,
  end: (lane) => (lane.stages.length === 0 ? undefined : lane),
  stage: (event, at) => ({ name: terminalSafe(event.stage), startedAt: at }),
  close: (stages) => stages.slice(0, -1)
})

const emptyTerminal: TerminalState = {
  startedAt: undefined,
  now: undefined,
  stages: [],
  lanes: [],
  ...noUsage,
  stats: { stagesCompleted: 0, stagesFailed: 0 }
}

const statsAfter = (stats: TerminalRunStats, event: FlowEvent): TerminalRunStats =>
  event._tag === "StageCompleted"
    ? { ...stats, stagesCompleted: stats.stagesCompleted + 1 }
    : event._tag === "StageFailed"
      ? { ...stats, stagesFailed: stats.stagesFailed + 1 }
      : stats

const reduceTerminal = (before: TerminalState, at: number, event: FlowEvent): TerminalState => {
  const folded = foldRun(before, { _tag: "Event", at, event })
  const state = { ...folded, stats: statsAfter(folded.stats, event) }
  const tagged = laneOfEvent(event)
  return tagged === undefined
    ? { ...state, ...usageAfter({ tokens: state.tokens, inFlight: state.inFlight }, event) }
    : {
        ...state,
        lanes: state.lanes.map((lane) =>
          lane.id !== tagged.lane
            ? lane
            : {
                ...lane,
                ...usageAfter({ tokens: lane.tokens, inFlight: lane.inFlight }, event),
                ...(event._tag === "ToolUse"
                  ? { tools: lane.tools + 1, lastTool: { tool: terminalSafe(event.tool), at } }
                  : {})
              }
        )
      }
}

/** `3.5k tokens` (in and out together), `~` when estimated; empty before any report. */
export const formatTally = (tally: TokenTally | undefined): string => {
  if (tally === undefined || (tally.input === 0 && tally.output === 0)) {
    return ""
  }
  return `${tally.estimated ? "~" : ""}${formatCount(tally.input + tally.output)} tokens`
}

/** How long after a tool call a lane still reads as "Running <tool>…". */
export const toolActivityWindowMs = 15_000

/** What a lane is doing right now, in two words. */
export const activityOf = (
  lastTool: { readonly tool: string; readonly at: number } | undefined,
  now: number
): string =>
  lastTool !== undefined && now - lastTool.at <= toolActivityWindowMs
    ? `Running ${lastTool.tool}…`
    : "Thinking…"

/** One status row per active lane, the run's own stage (if any) first. */
export const statusBlock = (
  globalStage: string | undefined,
  lanes: ReadonlyArray<{
    readonly lane: string
    readonly executor: string | undefined
    readonly stage: string | undefined
    readonly elapsedMs: number
    readonly tools: number
    readonly tokens?: TokenTally
    readonly activity?: string
  }>,
  globalTokens?: TokenTally
): string | undefined => {
  // Time, tokens and what it is doing first — the stage title last, so a
  // narrow terminal cuts the title, not the signs of life.
  const rows = lanes
    .filter((lane) => lane.stage !== undefined)
    .map((lane) =>
      [
        laneLabel(lane.lane, lane.executor),
        formatDurationMs(lane.elapsedMs),
        formatTally(lane.tokens),
        lane.activity ?? "",
        lane.stage ?? ""
      ]
        .filter((part) => part.length > 0)
        .join(" · ")
    )
  const tally = formatTally(globalTokens)
  const head =
    globalStage === undefined
      ? []
      : [tally.length === 0 ? globalStage : `${globalStage} · ${tally}`]
  const block = [...head, ...rows]
  return block.length === 0 ? undefined : block.join("\n")
}

export const consumeTerminalEvents = Effect.fn("@llm4ts/runner/Terminal.consume")(function* (
  events: FlowEventHub,
  surface: TerminalSurface,
  verbosity: Verbosity = "Normal",
  options: TerminalConsumerOptions = {}
): Effect.fn.Return<TerminalConsumer, never, Scope.Scope> {
  const run = yield* Ref.make(emptyTerminal)
  const palette = surface.palette
  const timestampPrefix =
    options.timestamps === true
      ? Clock.currentTimeMillis.pipe(
          Effect.map((now) => `${palette.dim(new Date(now).toISOString().slice(11, 19))} `)
        )
      : Effect.succeed("")

  const refreshStatus = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const state = yield* Ref.get(run)
    yield* surface.setStatus(
      statusBlock(
        state.stages.at(-1)?.name,
        state.lanes.map((lane) => ({
          lane: lane.id,
          executor: lane.executor,
          stage: lane.stages.at(-1)?.name,
          elapsedMs: now - lane.startedAt,
          tools: lane.tools,
          tokens: withInFlight(lane),
          activity: activityOf(lane.lastTool, now)
        })),
        withInFlight(state)
      )
    )
  })

  const withDuration = (event: FlowEvent, line: string, closed: OpenStage | undefined) =>
    Effect.gen(function* () {
      if (
        closed === undefined ||
        (event._tag !== "StageCompleted" && event._tag !== "StageFailed")
      ) {
        return line
      }
      const now = yield* Clock.currentTimeMillis
      return `${line} ${palette.dim(`(${formatDurationMs(now - closed.startedAt)})`)}`
    })

  const consumer = yield* events.consume("terminal", (event) =>
    Effect.gen(function* () {
      const tagged = laneOfEvent(event)
      const before = yield* Ref.get(run)
      const lane = before.lanes.find((open) => open.id === tagged?.lane)
      if (tagged !== undefined && event._tag === "UsageProgress" && lane === undefined) {
        // A call that ends after its story's row closed: nothing to show.
        return
      }
      const now = yield* Clock.currentTimeMillis
      yield* Ref.update(run, (state) => reduceTerminal(state, now, event))
      // The line is about the stages open before the event: the one it closes included.
      const open = tagged === undefined ? before.stages : (lane?.stages ?? [])
      const closed = endsStage(event) ? open.at(-1) : undefined
      const depth = endsStage(event) ? Math.max(0, open.length - 1) : open.length
      const lineOf = withDuration(event, terminalLine(event, palette, verbosity), closed)
      if (tagged !== undefined) {
        if (rendersLanedEvent(verbosity, event)) {
          const label = laneLabel(tagged.lane, tagged.executor ?? lane?.executor)
          const tag = palette.lane(lane?.index ?? before.lanes.length, `[${label}]`)
          const line = yield* lineOf
          const prefix = yield* timestampPrefix
          yield* surface.log(`${prefix}${tag} ${indentBlock(depth, line)}`)
        }
        yield* refreshStatus
        return
      }
      if (
        event._tag === "TokensUsed" ||
        event._tag === "UsageProgress" ||
        event._tag === "StageStarted" ||
        endsStage(event)
      ) {
        yield* refreshStatus
      }
      if (rendersEvent(verbosity, event)) {
        const line = yield* lineOf
        const prefix = yield* timestampPrefix
        yield* surface.log(`${prefix}${indentBlock(depth, line)}`)
      }
    })
  )
  // Elapsed time and "Running <tool>…" age between events too.
  yield* Effect.sleep("1 second").pipe(
    Effect.andThen(
      Effect.flatMap(Ref.get(run), ({ lanes }) =>
        lanes.length === 0 ? Effect.void : refreshStatus
      )
    ),
    Effect.forever,
    Effect.forkScoped
  )
  // Display only, so a drain that gives up just means a trailing line was
  // never printed; the hub already bounds the wait.
  const awaitDrained = (timeout?: Duration.Input): Effect.Effect<void> =>
    Effect.asVoid(consumer.caughtUp(timeout))
  return { stats: Effect.map(Ref.get(run), ({ stats }) => stats), awaitDrained }
})
