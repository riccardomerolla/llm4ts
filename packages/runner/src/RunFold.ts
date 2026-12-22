import {
  laneClosed,
  laneOf,
  laneOpened,
  type Aborted,
  type FlowEvent,
  type LaneKind,
  type LaneName,
  type LaneRef,
  type StageCompleted,
  type StageFailed,
  type StageStarted
} from "@llm4ts/flow/FlowEvents"

/**
 * The run state every view starts from: the run's clock, the stages open
 * outside any lane, and the lanes with their executor and open stages. The
 * terminal, the agent tree and `llm4ts profile` each extend it with the facts
 * only they show.
 *
 * Pure: `makeRunFold` gives a reducer over what a run published. Where the
 * views read the same events differently, the difference is a `RunRules` entry.
 */

export type RunInput =
  | { readonly _tag: "Event"; readonly at: number; readonly event: FlowEvent }
  | { readonly _tag: "RunEnded"; readonly at: number; readonly outcome: string }
  /** The clock moved: a live view's timers run between events. */
  | { readonly _tag: "Tick"; readonly at: number }

export interface RunLane<Stage> {
  readonly id: string
  readonly startedAt: number
  /** The executor its events named last. */
  readonly executor: string | undefined
  /** Its open stages, innermost last. */
  readonly stages: ReadonlyArray<Stage>
}

export interface RunState<Stage, Lane extends RunLane<Stage>> {
  readonly startedAt: number | undefined
  readonly now: number | undefined
  /** Open stages outside any lane, innermost last. */
  readonly stages: ReadonlyArray<Stage>
  /** Lanes in the order they opened; one that opens again moves to the end. */
  readonly lanes: ReadonlyArray<Lane>
}

/** An event that ends a stage. `Aborted` names none: it ends whatever is innermost. */
export type StageEnd = StageCompleted | StageFailed | Aborted

export const endsStage = (event: FlowEvent): event is StageEnd =>
  event._tag === "StageCompleted" || event._tag === "StageFailed" || event._tag === "Aborted"

/** What a lane is before a view adds its own facts. */
export const openLane = (
  id: string,
  startedAt: number,
  executor: string | undefined
): RunLane<never> => ({ id, startedAt, executor, stages: [] })

/** When a view opens and closes its lanes. */
export interface LaneRules<Stage, Lane extends RunLane<Stage>> {
  /** The lane an event belongs to; without one it is the run's own. */
  readonly laneOf: (event: FlowEvent) => LaneRef | undefined
  /**
   * The new lane this event opens, if it opens one. It replaces `known`, the
   * lane already there under the same id.
   */
  readonly open: (
    event: FlowEvent,
    at: number,
    tagged: LaneRef,
    known: Lane | undefined,
    lanes: ReadonlyArray<Lane>
  ) => Lane | undefined
  /**
   * The lane once a stage of it ended and left its open stages: as given when
   * it goes on, changed when it is over, `undefined` when it leaves the view.
   */
  readonly end: (lane: Lane, event: StageEnd, at: number) => Lane | undefined
}

export interface RunRules<Stage, Lane extends RunLane<Stage>> extends LaneRules<Stage, Lane> {
  /** What the view keeps of an opened stage; `undefined` keeps nothing. */
  readonly stage: (event: StageStarted, at: number) => Stage | undefined
  /** The stages still open once this event ended one of them. */
  readonly close: (stages: ReadonlyArray<Stage>, event: StageEnd) => ReadonlyArray<Stage>
}

/**
 * Lanes as the lane protocol announces them: one opens with its `<kind> <id>`
 * stage, stays on the view when that stage ends, and an event on a lane nobody
 * opened (a task run aside, ADR 0034) belongs to nothing.
 */
export const announcedLanes = <
  Stage,
  Lane extends RunLane<Stage> & { readonly kind: LaneKind }
>(rules: {
  readonly fresh: (
    opened: LaneName,
    base: RunLane<never>,
    known: Lane | undefined,
    lanes: ReadonlyArray<Lane>
  ) => Lane
  readonly over: (lane: Lane, status: "done" | "failed", at: number) => Lane
}): LaneRules<Stage, Lane> => ({
  laneOf,
  open: (event, at, tagged, known, lanes) => {
    const opened = laneOpened(event)
    return opened === undefined
      ? undefined
      : rules.fresh(opened, openLane(opened.id, at, tagged.executor), known, lanes)
  },
  end: (lane, event, at) => {
    const closed = laneClosed(event)
    return closed?.kind === lane.kind
      ? rules.over(lane, closed.failed ? "failed" : "done", at)
      : lane
  }
})

/** The reducer from what a run published to its state, under one view's rules. */
export const makeRunFold = <Stage, Lane extends RunLane<Stage>>(rules: RunRules<Stage, Lane>) => {
  const stagesAfter = (
    stages: ReadonlyArray<Stage>,
    event: FlowEvent,
    at: number
  ): ReadonlyArray<Stage> => {
    if (event._tag === "StageStarted") {
      const stage = rules.stage(event, at)
      return stage === undefined ? stages : [...stages, stage]
    }
    return endsStage(event) ? rules.close(stages, event) : stages
  }

  const laneAfter = (
    lane: Lane,
    event: FlowEvent,
    at: number,
    executor: string | undefined
  ): Lane | undefined => {
    const next: Lane = {
      ...lane,
      executor: executor ?? lane.executor,
      stages: stagesAfter(lane.stages, event, at)
    }
    return endsStage(event) ? rules.end(next, event, at) : next
  }

  return <State extends RunState<Stage, Lane>>(before: State, input: RunInput): State => {
    const { at } = input
    const state: State = {
      ...before,
      startedAt: before.startedAt ?? at,
      now: Math.max(before.now ?? at, at)
    }
    if (input._tag !== "Event") {
      return state
    }
    const { event } = input
    const tagged = rules.laneOf(event)
    if (tagged === undefined) {
      return { ...state, stages: stagesAfter(state.stages, event, at) }
    }
    const known = state.lanes.find((lane) => lane.id === tagged.lane)
    const opened = rules.open(event, at, tagged, known, state.lanes)
    const lane = opened ?? known
    if (lane === undefined) {
      return state
    }
    const next = laneAfter(lane, event, at, tagged.executor)
    const kept = next === undefined ? [] : [next]
    return {
      ...state,
      lanes:
        opened === undefined
          ? state.lanes.flatMap((other) => (other.id === lane.id ? kept : [other]))
          : [...state.lanes.filter((other) => other.id !== lane.id), ...kept]
    }
  }
}
