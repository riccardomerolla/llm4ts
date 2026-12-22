import { assert, describe, it } from "@effect/vitest"
import {
  Aborted,
  Info,
  StageCompleted,
  StageFailed,
  StageStarted,
  laneOf,
  type FlowEvent,
  type LaneKind
} from "@llm4ts/flow/FlowEvents"
import {
  announcedLanes,
  makeRunFold,
  openLane,
  type RunLane,
  type RunState
} from "@llm4ts/runner/RunFold"

interface AnnouncedLane extends RunLane<string> {
  readonly kind: LaneKind
  readonly status: "running" | "done" | "failed"
}

const announced = makeRunFold<string, AnnouncedLane>({
  ...announcedLanes<string, AnnouncedLane>({
    fresh: ({ kind }, base) => ({ ...base, kind, status: "running" }),
    over: (lane, status) => ({ ...lane, status })
  }),
  stage: (event) => event.stage,
  close: (stages, event) =>
    event._tag === "Aborted" ? stages : stages.filter((stage) => stage !== event.stage)
})

/** Lanes any event opens, gone with their last stage: the terminal's rules. */
const mentioned = makeRunFold<string, RunLane<string>>({
  laneOf,
  open: (_event, at, tagged, known) =>
    known === undefined ? openLane(tagged.lane, at, tagged.executor) : undefined,
  end: (lane) => (lane.stages.length === 0 ? undefined : lane),
  stage: (event) => event.stage,
  close: (stages) => stages.slice(0, -1)
})

const empty = { startedAt: undefined, now: undefined, stages: [], lanes: [] }

const foldAnnounced = (events: ReadonlyArray<FlowEvent>) =>
  events.reduce<RunState<string, AnnouncedLane>>(
    (state, event, at) => announced(state, { _tag: "Event", at, event }),
    empty
  )

const foldMentioned = (events: ReadonlyArray<FlowEvent>) =>
  events.reduce<RunState<string, RunLane<string>>>(
    (state, event, at) => mentioned(state, { _tag: "Event", at, event }),
    empty
  )

const opened = (id: string, executor?: string): FlowEvent =>
  StageStarted.make({
    stage: `story ${id}`,
    lane: id,
    ...(executor === undefined ? {} : { executor })
  })

describe("makeRunFold", () => {
  it("keeps the first instant and never moves the clock back", () => {
    const state = [30, 50, 40].reduce<RunState<string, AnnouncedLane>>(
      (before, at) => announced(before, { _tag: "Tick", at }),
      empty
    )
    assert.strictEqual(state.startedAt, 30)
    assert.strictEqual(state.now, 50)
  })

  it("keeps the run's stages apart from a lane's", () => {
    const state = foldAnnounced([
      StageStarted.make({ stage: "plan" }),
      opened("a"),
      StageStarted.make({ stage: "code", lane: "a" }),
      StageStarted.make({ stage: "test", lane: "a" }),
      StageCompleted.make({ stage: "code", lane: "a" })
    ])
    assert.deepStrictEqual(state.stages, ["plan"])
    assert.deepStrictEqual(state.lanes[0]?.stages, ["story a", "test"])
  })

  it("follows the executor a lane's events name last", () => {
    const state = foldAnnounced([
      opened("a", "codex"),
      Info.make({ message: "handed over", lane: "a", executor: "claude" }),
      Info.make({ message: "still going", lane: "a" })
    ])
    assert.strictEqual(state.lanes[0]?.executor, "claude")
  })

  it("keeps an announced lane once it ended, with how it ended", () => {
    const state = foldAnnounced([
      opened("a"),
      opened("b"),
      StageCompleted.make({ stage: "story a", lane: "a" }),
      StageFailed.make({ stage: "story b", lane: "b", message: "red" })
    ])
    assert.deepStrictEqual(
      state.lanes.map((lane) => [lane.id, lane.status]),
      [
        ["a", "done"],
        ["b", "failed"]
      ]
    )
  })

  it("starts an announced lane afresh when it opens again, after the others", () => {
    const state = foldAnnounced([
      opened("a", "codex"),
      opened("b"),
      StageFailed.make({ stage: "story a", lane: "a", message: "red" }),
      opened("a")
    ])
    assert.deepStrictEqual(
      state.lanes.map(({ id, status, startedAt, executor }) => ({
        id,
        status,
        startedAt,
        executor
      })),
      [
        { id: "b", status: "running", startedAt: 1, executor: undefined },
        { id: "a", status: "running", startedAt: 3, executor: undefined }
      ]
    )
  })

  it("gives a stage of a lane nobody announced to neither the lanes nor the run", () => {
    const state = foldAnnounced([StageStarted.make({ stage: "task 2", lane: "aside" })])
    assert.deepStrictEqual(state.lanes, [])
    assert.deepStrictEqual(state.stages, [])
  })

  it("opens and drops lanes as the view's rules say", () => {
    const working = [
      StageStarted.make({ stage: "task 2", lane: "aside" }),
      Info.make({ message: "x", lane: "b" })
    ]
    assert.deepStrictEqual(
      foldMentioned(working).lanes.map((lane) => lane.id),
      ["aside", "b"]
    )
    assert.deepStrictEqual(
      foldMentioned([
        ...working,
        StageCompleted.make({ stage: "task 2", lane: "aside" })
      ]).lanes.map((lane) => lane.id),
      ["b"]
    )
  })

  it("ends a stage of the run on an abort when the view's rules do", () => {
    const events = [StageStarted.make({ stage: "plan" }), Aborted.make({ message: "stop" })]
    assert.deepStrictEqual(foldMentioned(events).stages, [])
    assert.deepStrictEqual(foldAnnounced(events).stages, ["plan"])
  })
})
