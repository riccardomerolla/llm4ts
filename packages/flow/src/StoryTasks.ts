// @internal: a story's task run beside its held coder, for Stories
import type { GitToolShape } from "./GitTool.ts"
import type { GateTriageOptions } from "./Review.ts"
import type { FlowEventsShape } from "./FlowEvents.ts"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import type { FlowContextShape } from "./FlowContext.ts"
import { type FlowError } from "./FlowError.ts"
import { EvidenceChecked, Info } from "./FlowEvents.ts"
import type { Task } from "./Plan.ts"
import { ReviewResult } from "./Review.ts"
import { withContract, type ContractProfile } from "./AutonomyContract.ts"
import { fabricatedStatusIssues, unverifiedClaims } from "./Evidence.ts"
import type { Trailer } from "./CarriedNotes.ts"
import { type Story } from "./StoryPlan.ts"
import type { StoryState } from "./StoriesModel.ts"
import {
  perimeterRules,
  gateRules,
  watchForBlockedOn,
  join,
  type StoriesOptions
} from "./StoriesModel.ts"

import type { StoryPlan } from "./StoryPlan.ts"
import { type TaskOverrides } from "./Flow.ts"
import { storyGateLogDir } from "./Gates.ts"
import { type AsideOutcome, type AsideRequest } from "./PlanExecution.ts"

/** What a side task needs from the story it belongs to. */
export interface AsideTaskDeps {
  readonly story: Story
  readonly plan: StoryPlan
  /** The story's branch, which a side task branches from and merges back into. */
  readonly state: Pick<StoryState, "branch">
  readonly options: Pick<
    StoriesOptions,
    "worktreeRoot" | "contextFor" | "setup" | "stateDir" | "testGate"
  >
  /** The epic checkout: its git adds and removes worktrees. */
  readonly context: Pick<FlowContextShape, "git" | "workDir">
  readonly roster: FlowContextShape["roster"]
  /** The story's worktree, where a finished side task is merged. */
  readonly git: GitToolShape
  readonly lane: FlowEventsShape
  /** The flow's own system text for the story, if any. */
  readonly extra: string | undefined
  readonly contractProfile: ContractProfile
  readonly startingCode: string | undefined
  readonly gatesAt: (
    workDir: string,
    where: GitToolShape,
    logDir: string,
    task?: { readonly owns: ReadonlyArray<string>; readonly from: string }
  ) => Effect.Effect<ReviewResult, FlowError>
  readonly rootsOf: (workDir: string) => ReadonlyArray<string>
  readonly storyBaseline: GateTriageOptions["baseline"]
  /** Counts the side tasks merged in, so the story's gates rerun on them together. */
  readonly mergedAside: Ref.Ref<number>
}

/**
 * Runs a ready task beside the story's held coder (ADR 0034), for the task
 * loop's `parallel.aside`.
 */
export const asideTaskRunner = (deps: AsideTaskDeps) => {
  const {
    story,
    plan,
    state,
    options,
    context,
    roster,
    git,
    lane,
    extra,
    contractProfile,
    startingCode,
    gatesAt,
    rootsOf,
    storyBaseline,
    mergedAside
  } = deps
  /**
   * A ready task beside the held coder (ADR 0034): a coder free now, a
   * worktree on its own branch from the story branch, the task's whole
   * body there — coder, review, gates with its `Owns:` — then a merge
   * into the story branch while no task runs at home. Anything short of
   * a clean merge hands the task back to the held coder; a conflict
   * hands it back to run after the others.
   */
  const runAside = (
    request: AsideRequest,
    run: (at: FlowContextShape, overrides: TaskOverrides) => Effect.Effect<void, FlowError>
  ): Effect.Effect<AsideOutcome, FlowError> => {
    const { node } = request
    const where = join(options.worktreeRoot, `${story.id}.task-${node.index}`)
    const branch = `${state.branch}--task-${node.index}`
    const said = (message: string) =>
      lane.publish(Info.make({ message: `story ${story.id}: task ${node.index} ${message}` }))
    const cleanUp = Effect.gen(function* () {
      yield* context.git.removeWorktree(where, true).pipe(Effect.ignore)
      if (yield* context.git.branchExists(branch).pipe(Effect.orElseSucceed(() => false))) {
        yield* context.git.deleteBranch(branch).pipe(Effect.ignore)
      }
    })
    const attempt = Effect.gen(function* () {
      // No disk work while no coder is free: the held coder takes the task.
      if (roster !== undefined && (yield* roster.available("coder")) === 0) {
        return "declined" as const
      }
      // A previous run's leftovers go first. The worktree and its branch are
      // then held by the scope: released when the task merges, hands back,
      // fails or is interrupted, and when creating them stops halfway.
      yield* cleanUp
      yield* Effect.acquireRelease(
        context.git
          .addWorktreeNewBranch(where, branch, state.branch)
          .pipe(Effect.onError(() => cleanUp)),
        () => cleanUp
      )
      // The coder is held for the work only: its slot is free again before
      // the merge waits for the story's coder to finish its own task.
      const blockedOn = yield* Effect.scoped(
        Effect.gen(function* () {
          const asideSeats = yield* options.contextFor(where, {
            label: `${story.id}#t${node.index}`,
            ifFree: true
          })
          const asideRoster = asideSeats.context.roster
          yield* request.announce({
            ...(asideRoster === undefined
              ? {}
              : {
                  ...(yield* Effect.map(asideRoster.executor, (executor) =>
                    executor === undefined ? {} : { executor }
                  )),
                  ...(asideRoster.clone === undefined
                    ? {}
                    : yield* Effect.map(asideRoster.clone, (clone) =>
                        clone === undefined ? {} : { clone }
                      ))
                })
          })
          if (options.setup !== undefined) {
            yield* options.setup(where, lane)
          }
          const asideBlocked = yield* Ref.make<string | undefined>(undefined)
          const asideContext: FlowContextShape = {
            ...asideSeats.context,
            coder: watchForBlockedOn(asideSeats.context.coder, asideBlocked)
          }
          const asideGit = asideContext.git
          const asideSystem = [
            withContract(
              [
                perimeterRules(story, { plan, worktree: where, epicCheckout: context.workDir }),
                gateRules,
                extra,
                node.owns.length === 0
                  ? undefined
                  : `This task owns ${node.owns.join(", ")}: another task of this story may be changing other files right now, so change nothing else.`
              ]
                .filter((part): part is string => part !== undefined && part.trim().length > 0)
                .join("\n\n"),
              contractProfile
            ),
            startingCode
          ]
            .filter((part): part is string => part !== undefined)
            .join("\n\n")
          yield* run(asideContext, {
            lint: gatesAt(
              where,
              asideGit,
              join(storyGateLogDir(options.stateDir, story.id), `task-${node.index}`),
              { owns: node.owns, from: state.branch }
            ),
            triage: {
              baseline: storyBaseline,
              roots: rootsOf(where),
              ...(options.testGate === undefined
                ? {}
                : { rerunTest: options.testGate(where, lane) })
            },
            // Its tool calls are on its own lane's transcript, not the story's.
            onTaskReply: undefined,
            system: asideSystem
          })
          return yield* Ref.get(asideBlocked)
        })
      )
      if (blockedOn !== undefined) {
        yield* said("stopped on BLOCKED_ON aside; the story's coder takes it")
        return "declined" as const
      }
      return yield* request.exclusive(
        Effect.gen(function* () {
          yield* git.merge(branch, `${story.id}: merge task ${node.index} (${node.task.title})`)
          yield* Ref.update(mergedAside, (n) => n + 1)
          yield* said(`merged from beside the story's coder`)
          return "merged" as const
        })
      )
    })
    return Effect.scoped(attempt).pipe(
      Effect.catch((error) =>
        error._tag === "MergeConflict"
          ? Effect.as(
              said("conflicted merging back; the story's coder runs it last"),
              "conflict" as const
            )
          : error._tag === "RosterExhausted"
            ? Effect.succeed("declined" as const)
            : Effect.as(
                said(
                  `could not finish aside (${error.message.split("\n")[0] ?? ""}); the story's coder takes it`
                ),
                "declined" as const
              )
      )
    )
  }
  return runAside
}

export interface EvidenceCheckDeps {
  readonly story: Story
  readonly options: Pick<StoriesOptions, "toolCalls">
  readonly lane: FlowEventsShape
  readonly appendFindings: (
    story: Story,
    heading: string,
    result: ReviewResult
  ) => Effect.Effect<void, FlowError>
}

/**
 * Checks what each task's coder claimed to have run against the tool calls
 * its transcript shows (ADR 0027 decision 6). `notes` collects what was
 * claimed and not shown, task by task, for the judge to read.
 */
export const makeEvidenceCheck = (deps: EvidenceCheckDeps) => {
  const { story, options, lane, appendFindings } = deps
  const evidenceNotes: Array<string> = []
  const checkEvidence = (
    task: Task,
    trailer: Trailer,
    startedAt: number
  ): Effect.Effect<void, FlowError> =>
    Effect.gen(function* () {
      const calls =
        options.toolCalls === undefined ? undefined : yield* options.toolCalls(story, startedAt)
      const confidence = trailer.confidence === undefined ? {} : { confidence: trailer.confidence }
      if (calls === undefined) {
        yield* lane.publish(
          EvidenceChecked.make({
            task: task.title,
            claimed: trailer.verified.length,
            unverified: 0,
            unchecked: true,
            lane: story.id,
            ...confidence
          })
        )
        return
      }
      const unverified = unverifiedClaims(trailer.verified, calls)
      yield* lane.publish(
        EvidenceChecked.make({
          task: task.title,
          claimed: trailer.verified.length,
          unverified: unverified.length,
          lane: story.id,
          ...confidence
        })
      )
      if (unverified.length > 0) {
        evidenceNotes.push(
          `task "${task.title}": claimed ${unverified.map((command) => `\`${command}\``).join(", ")} — no tool call ran it`
        )
        yield* appendFindings(
          story,
          `evidence "${task.title}" — ${unverified.length} claimed command(s) never ran`,
          ReviewResult.make({ issues: fabricatedStatusIssues(unverified), summary: "" })
        )
      }
      if (trailer.confidence === "low") {
        evidenceNotes.push(`task "${task.title}": the coder said confidence: low`)
      }
    })
  const notes: ReadonlyArray<string> = evidenceNotes
  return { checkEvidence, notes }
}
