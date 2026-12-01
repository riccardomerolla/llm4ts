// @internal: where a story's state lives and what its gates remember, for Stories
/**
 * What every step of the story executor shares about one run: the paths of
 * a story's files under the state folder, the gate baselines (ADR 0027),
 * the findings log, the per-story event lanes, and the check that the epic
 * checkout is clean. Built once per run.
 */
import type { PlainFileStoreShape } from "./Persistence.ts"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import {
  GateBaseline,
  baselineKey,
  ensureBaseline as ensureStoredBaseline,
  failingLinesOf
} from "./GateTriage.ts"
import type { FlowContextShape } from "./FlowContext.ts"
import { EpicCheckoutDirty, type FlowError } from "./FlowError.ts"
import { withLane, type FlowEventsShape } from "./FlowEvents.ts"
import { statusPaths } from "./GitTool.ts"
import type { ReviewResult } from "./Review.ts"
import { type Story } from "./StoryPlan.ts"
import { judgeVerdictPath, join, type StoriesOptions } from "./StoriesModel.ts"

export interface StoryWorkspaceDeps {
  readonly context: Pick<FlowContextShape, "git" | "workDir">
  readonly options: Pick<StoriesOptions, "stateDir" | "appDir" | "gateCommands">
  readonly files: PlainFileStoreShape
  readonly events: FlowEventsShape
}

export const makeStoryWorkspace = (deps: StoryWorkspaceDeps) => {
  const { context, options, files, events } = deps
  const statePath = (story: Story): string => join(options.stateDir, `stories/${story.id}.json`)
  const planPath = (story: Story): string => join(options.stateDir, `stories/${story.id}.plan.md`)
  /** The judge's last verdict beside a fingerprint of what it judged. */
  const judgePath = (story: Story): string => judgeVerdictPath(options.stateDir, story.id)
  /** One file per review lens, beside a fingerprint of the task and diff. */
  const reviewCacheDir = (story: Story): string =>
    join(options.stateDir, `stories/${story.id}.review`)
  /** What reviewers and the judge found, round by round, for people to read. */
  const findingsPath = (story: Story): string =>
    join(options.stateDir, `stories/${story.id}.findings.md`)
  /** What the coder's tasks learned, carried into the next task of the same story. */
  const notesPath = (story: Story): string => join(options.stateDir, `stories/${story.id}.notes.md`)
  // Gates with a memory (ADR 0027): baselines are keyed by the commit a
  // change started from, the app dir and the commands; without commands
  // nothing is recorded and every red line blocks, as before.
  const appDir = options.appDir ?? "."
  const gateCommands = options.gateCommands
  const rootsOf = (workDir: string): ReadonlyArray<string> => [join(workDir, appDir), workDir]
  const keyFor = (commit: string): string =>
    baselineKey({ baseCommit: commit, appDir, commands: gateCommands ?? [] })
  const baselineOf = (
    commit: string,
    result: ReviewResult,
    workDir: string
  ): Effect.Effect<GateBaseline> =>
    Effect.map(Clock.currentTimeMillis, (recordedAt) =>
      GateBaseline.make({
        baseCommit: commit,
        appDir,
        commands: (gateCommands ?? []).map((command) => command.join(" ")),
        failingLines: failingLinesOf(result, rootsOf(workDir)),
        ...(result.passed === undefined ? {} : { passedCount: result.passed }),
        recordedAt
      })
    )
  /** The baseline for `commit`, recording one from `run` when none is stored. */
  const ensureBaseline = (
    commit: string,
    run: Effect.Effect<ReviewResult, FlowError>,
    workDir: string
  ): Effect.Effect<GateBaseline | undefined, FlowError> =>
    gateCommands === undefined
      ? Effect.succeed(undefined)
      : ensureStoredBaseline({
          files,
          stateDir: options.stateDir,
          commit,
          appDir,
          commands: gateCommands,
          run,
          roots: rootsOf(workDir),
          now: Clock.currentTimeMillis
        })
  const findingLines = (result: ReviewResult): ReadonlyArray<string> =>
    result.issues.map((issue) => {
      const where =
        issue.file === undefined
          ? ""
          : ` (${issue.file}${issue.line === undefined ? "" : `:${issue.line}`})`
      const detail = issue.description.trim().length === 0 ? "" : `: ${issue.description.trim()}`
      return `- [${issue.severity}] ${issue.title}${where}${detail}`
    })
  const appendFindings = (
    story: Story,
    heading: string,
    result: ReviewResult
  ): Effect.Effect<void, FlowError> =>
    files.append(
      findingsPath(story),
      [
        `## ${heading}`,
        ...(result.issues.length === 0 ? ["- no issues"] : findingLines(result)),
        ""
      ].join("\n") + "\n"
    )
  /** Git's empty tree: a diff against it is a path's whole current content. */
  const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
  const revisionTitle = /^Revision \d+: /u

  /**
   * The epic checkout must hold nothing uncommitted: every merge and epic
   * gate runs there, and git refuses a merge that would overwrite a stray
   * file. A dirty checkout means a coder escaped its worktree.
   */
  const epicCheckoutClean = (story?: Story): Effect.Effect<void, FlowError> =>
    Effect.gen(function* () {
      const paths = statusPaths(yield* context.git.status)
      if (paths.length > 0) {
        return yield* EpicCheckoutDirty.make({
          checkout: context.workDir,
          paths,
          ...(story === undefined ? {} : { story: story.id })
        })
      }
    })

  /** A story's own events say so (a lane), so concurrent stories stay apart on screen. */
  const lanes = new Map<string, FlowEventsShape>()
  const laneOf = (story: Story): FlowEventsShape => {
    const known = lanes.get(story.id)
    if (known !== undefined) {
      return known
    }
    const lane = withLane(events, { lane: story.id })
    lanes.set(story.id, lane)
    return lane
  }
  return {
    statePath,
    planPath,
    judgePath,
    reviewCacheDir,
    findingsPath,
    notesPath,
    appDir,
    gateCommands,
    rootsOf,
    keyFor,
    baselineOf,
    ensureBaseline,
    appendFindings,
    emptyTree,
    revisionTitle,
    epicCheckoutClean,
    laneOf
  }
}

export type StoryWorkspace = ReturnType<typeof makeStoryWorkspace>
