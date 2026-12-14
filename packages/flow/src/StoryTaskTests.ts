// @internal: a task's tests written before its code, for Stories
/**
 * Test-first, task by task (ADR 0067). A story's tasks are planned first;
 * each task that says what its tests check then gets two turns in one chat:
 * the first writes that task's tests, the second its code. When the first
 * ends, the tests are committed and frozen, so the second cannot bend them,
 * and the whole suite must be green when the task is done. Nothing reviews
 * the tests before the code: the story's code review reads them with it. A
 * task that says it has nothing to test runs without the test gate.
 */
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import type { TaskPrelude, TaskPreludeTurn } from "./Flow.ts"
import type { FlowError } from "./FlowError.ts"
import { Info, type FlowEventsShape } from "./FlowEvents.ts"
import type { GitToolShape } from "./GitTool.ts"
import { saveVersioned, type PlainFileStoreShape } from "./Persistence.ts"
import type { Task } from "./Plan.ts"
import { satisfiesOf, stage } from "./PlanExecution.ts"
import { ReviewResult } from "./ReviewModel.ts"
import {
  RedTests,
  RedTestsVersion,
  redTestsPath,
  taskGreenLead,
  taskNoTestsLead,
  taskRedPrompt,
  taskTestsAsideLead,
  taskTestsOf,
  type StoriesOptions
} from "./StoriesModel.ts"
import type { Story } from "./StoryPlan.ts"
import { stillFrozen } from "./StoryRedTests.ts"
import { criterionTag, criterionTags, testPaths } from "./TestEvidence.ts"

const join = (root: string, path: string): string =>
  `${root.replace(/[\\/]+$/, "")}/${path.replace(/^[\\/]+/, "")}`

export interface TaskTestsDeps {
  readonly story: Story
  readonly options: Pick<StoriesOptions, "testGate" | "oracleRules" | "stateDir">
  /** The story's worktree. */
  readonly worktree: string
  readonly git: GitToolShape
  readonly lane: FlowEventsShape
  readonly files: PlainFileStoreShape
  readonly redTests: Ref.Ref<RedTests | undefined>
  /** The story's gates less the test command; absent when the flow has none. */
  readonly gatesWithoutTests: Effect.Effect<ReviewResult, FlowError> | undefined
  readonly appendFindings: (
    story: Story,
    heading: string,
    result: ReviewResult
  ) => Effect.Effect<void, FlowError>
}

/** The acceptance criteria a task serves, as the tags its tests carry. */
export const taskTags = (
  story: Story,
  task: Pick<Task, "description">
): ReadonlyArray<{ readonly tag: string; readonly outcome: string }> =>
  (satisfiesOf(task.description) ?? []).flatMap((number) => {
    const outcome = story.acceptance[number - 1]
    return outcome === undefined ? [] : [{ tag: criterionTag(story.id, number), outcome }]
  })

export const makeTaskTests = (deps: TaskTestsDeps) => {
  const { story, options, worktree, git, lane, files, redTests, appendFindings } = deps

  const save = (next: RedTests): Effect.Effect<void, FlowError> =>
    Effect.andThen(
      saveVersioned(
        files,
        redTestsPath(options.stateDir, story.id),
        RedTestsVersion,
        RedTests,
        next
      ),
      Ref.set(redTests, next)
    )

  /** The turn that writes one task's tests, and what freezes them. */
  const writeTests = (task: Task, turn: TaskPreludeTurn): Effect.Effect<TaskPrelude, FlowError> =>
    Effect.gen(function* () {
      const before = yield* Ref.get(redTests)
      const frozen = stillFrozen(before)
      yield* turn.ask(taskRedPrompt(story, task, taskTags(story, task), frozen))
      const changed = yield* git.uncommittedFiles
      // A test an earlier task froze goes back as it was before this one is frozen.
      const bent = changed.filter((path) => frozen.includes(path))
      if (bent.length > 0 && before !== undefined) {
        yield* git.restorePaths(before.commit, bent)
        yield* lane.publish(
          Info.make({
            message: `story ${story.id}: task "${task.title}" changed ${bent.length} frozen test(s) while writing its own; put back: ${bent.join(", ")}`
          })
        )
      }
      const written = testPaths(changed, options.oracleRules).filter(
        (path) => !frozen.includes(path)
      )
      if (written.length === 0) {
        yield* lane.publish(
          Info.make({
            message: `story ${story.id}: task "${task.title}" wrote no test before its code; it runs on the gates alone`
          })
        )
      } else if (options.testGate !== undefined) {
        // Red is what makes them a check: tests that pass before the code say nothing about it.
        const ran = yield* options.testGate(worktree, lane)
        if (ran.isClean) {
          const note = `the tests of task "${task.title}" pass before its code is written: they do not check its change`
          yield* lane.publish(Info.make({ message: `story ${story.id}: ${note}` }))
          yield* appendFindings(story, note, ReviewResult.make({ issues: [] }))
        }
      }
      if ((yield* git.uncommittedFiles).length > 0) {
        yield* git.commitAll(`${story.id}: tests for "${task.title}"`)
      }
      yield* save(
        RedTests.make({
          frozen: [...new Set([...(before?.frozen ?? []), ...written])],
          commit: yield* git.checkpoint,
          parked: [...(before?.parked ?? [])],
          ...(before?.released === undefined ? {} : { released: before.released }),
          tasks: [...(before?.tasks ?? []), { title: task.title, tests: [...written] }]
        })
      )
      if (written.length > 0) {
        yield* lane.publish(
          Info.make({
            message: `story ${story.id}: task "${task.title}" wrote and froze ${written.length} test file(s): ${written.join(", ")}`
          })
        )
      }
      return { lead: taskGreenLead(written, stillFrozen(yield* Ref.get(redTests))) }
    })

  /** `beforeTask` of the story's plan: what a task's `Tests:` line asks for. */
  const beforeTask = (task: Task, turn: TaskPreludeTurn): Effect.Effect<TaskPrelude, FlowError> =>
    Effect.gen(function* () {
      const wanted = taskTestsOf(task.description)
      if (wanted === undefined) {
        return {}
      }
      if (wanted === "none") {
        if (deps.gatesWithoutTests === undefined || !turn.home) {
          return {}
        }
        yield* lane.publish(
          Info.make({
            message: `story ${story.id}: task "${task.title}" has nothing to test; the test gate is skipped for it`
          })
        )
        return { lead: taskNoTestsLead, lint: deps.gatesWithoutTests }
      }
      if (!turn.home) {
        return { lead: taskTestsAsideLead }
      }
      const held = yield* Ref.get(redTests)
      const done = held?.tasks?.find((entry) => entry.title === task.title)
      if (done !== undefined) {
        // Its tests were written before the run was cut off: the code turn alone.
        return { lead: taskGreenLead(done.tests, stillFrozen(held)) }
      }
      return yield* stage(
        lane,
        `story ${story.id}: tests for "${task.title}"`,
        writeTests(task, turn)
      )
    })

  /** After the tasks: acceptance criteria no frozen test names, said and logged for the judge. */
  const noteUncovered: Effect.Effect<void, FlowError> = Effect.gen(function* () {
    const held = yield* Ref.get(redTests)
    if (held?.tasks === undefined || story.acceptance.length === 0) {
      return
    }
    const texts = yield* Effect.forEach(held.frozen, (path) => files.read(join(worktree, path)))
    const all = texts.filter((text): text is string => text !== undefined).join("\n")
    const missing = criterionTags(story.id, story.acceptance).filter((tag) => !all.includes(tag))
    if (missing.length === 0) {
      return
    }
    const note = `no test written before the code names ${missing.join(", ")}`
    yield* lane.publish(Info.make({ message: `story ${story.id}: ${note}` }))
    yield* appendFindings(story, note, ReviewResult.make({ issues: [] }))
  })

  return { beforeTask, noteUncovered }
}
