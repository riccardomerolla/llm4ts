// @internal: the review, judge and rescue of one story, for Stories
/**
 * The last stretch of a story before it merges (ADR 0044, 0054, 0061): the
 * story review with its judge, or the judge loop when lenses run per task,
 * and the rescue turn. Returns the judge's note and what was deferred;
 * fails with `StoryFailed` when the story does not clear.
 */
import { stillFrozen } from "./StoryRedTests.ts"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import { type StorySupervisorShape } from "./StorySupervisor.ts"
import {
  type RedTests,
  StoryVerdict,
  rescuePrompt,
  judgeRecheckLead,
  reviewStatePath,
  deferredLine,
  Verdict,
  issueLines,
  failed,
  type StorySeats,
  type StoriesOptions,
  frozenTestsLead,
  releasedTestsNote
} from "./StoriesModel.ts"
import { type PlainFileStoreShape } from "./Persistence.ts"
import { makeChat } from "./Chat.ts"
import { flowReviewer } from "./Flow.ts"
import { type FlowContextShape } from "./FlowContext.ts"
import { type FlowError } from "./FlowError.ts"
import { Info, StoryJudged, type FlowEventsShape, SupervisorActed } from "./FlowEvents.ts"
import { withTimedRole } from "./Timing.ts"
import { type GitToolShape } from "./GitTool.ts"
import { stage } from "./PlanExecution.ts"
import {
  ReviewIssue,
  ReviewResult,
  applyTriage,
  loadRepoReviewRules,
  reviewAndFixLoop,
  nonBlockingIssues,
  type GateTriageOptions
} from "./Review.ts"
import { clears, holdsBack, type StoryReviewPolicy } from "./StoryReviewPolicy.ts"
import { ReviewMemory } from "./Recheck.ts"
import { cachedValue, fingerprintOf } from "./ReviewCache.ts"
import { type Story } from "./StoryPlan.ts"
import { withKindSpan } from "./Spans.ts"

/** What the review of one story needs from the executor running it. */
export interface StoryReviewDeps {
  readonly story: Story
  readonly policy: StoryReviewPolicy
  readonly options: Pick<StoriesOptions, "judge" | "judgeBar" | "rescue" | "stateDir" | "fix">
  readonly files: PlainFileStoreShape
  /** The story's worktree. */
  readonly git: GitToolShape
  readonly epicBranch: string
  /** Git's empty tree, the base an already-merged story's code is judged against. */
  readonly emptyTree: string
  /** The epic checkout, where the repository's own review rules are read. */
  readonly workDir: string
  readonly storyContext: FlowContextShape
  readonly watchedSeats: StorySeats
  readonly system: string
  readonly events: FlowEventsShape
  /** The story's lane: its stages and notes. */
  readonly lane: FlowEventsShape
  /**
   * What the story's tasks claimed and could not show. The executor's own
   * list, read at each verdict: a revision's task may add to it.
   */
  readonly evidenceNotes: ReadonlyArray<string>
  readonly gates: Effect.Effect<ReviewResult, FlowError>
  readonly triage: GateTriageOptions
  /** The red tests frozen by test-first (ADR 0053), as they stand at each verdict. */
  readonly redTests: Effect.Effect<RedTests | undefined>
  /**
   * Tests written task by task (ADR 0067) get their first reading here: a
   * finding placed in one releases it for the fix turn, and it is frozen
   * again after it. Absent, or for story-level red tests, nothing is released.
   */
  readonly reviewRelease?: {
    readonly release: (
      issues: ReadonlyArray<ReviewIssue>
    ) => Effect.Effect<ReadonlyArray<string>, FlowError>
    readonly refreeze: Effect.Effect<void, FlowError>
  }
  /** The epic's supervisor (ADR 0063), when the caller provided one. */
  readonly supervisor: StorySupervisorShape | undefined
  readonly reviewRounds: number
  readonly judgeRounds: number
  readonly judgePath: string
  readonly reviewCacheDir: string
  readonly appendFindings: (
    story: Story,
    heading: string,
    result: ReviewResult
  ) => Effect.Effect<void, FlowError>
  /** A revision task on the story's plan, for `runTasks` to run. */
  readonly appendRevision: (
    subject: string,
    lead: string,
    verdict: ReviewResult
  ) => Effect.Effect<void, FlowError>
  /** The story's task loop over whatever its plan still holds. */
  readonly runTasks: Effect.Effect<void, FlowError>
  /** One coder turn on the story's worktree; a BLOCKED_ON stops the story as a task's would. */
  readonly fixTurn: (prompt: string) => Effect.Effect<void, FlowError>
  readonly catchUp: Effect.Effect<void, FlowError>
  readonly repairPerimeter: Effect.Effect<void, FlowError>
}

export interface StoryReviewOutcome {
  /** The judge's note for the report; undefined when no judge ran. */
  readonly note: string | undefined
  /** The branch had no changes and the story's code was already on the epic. */
  readonly inPlace: boolean
  /** What waits for a refine round (ADR 0031), as lines of the story's deferred list. */
  readonly deferred: ReadonlyArray<string>
}

export const reviewStoryBranch = Effect.fnUntraced(function* (
  deps: StoryReviewDeps
): Effect.fn.Return<StoryReviewOutcome, FlowError> {
  const {
    story,
    policy,
    options,
    files,
    git,
    epicBranch,
    emptyTree,
    workDir,
    storyContext,
    watchedSeats,
    system,
    events,
    lane,
    evidenceNotes,
    gates,
    triage,
    redTests,
    reviewRelease,
    supervisor,
    reviewRounds,
    judgeRounds,
    judgePath,
    reviewCacheDir,
    appendFindings,
    appendRevision,
    runTasks,
    fixTurn,
    catchUp,
    repairPerimeter
  } = deps
  const deferred: Array<string> = []
  // A judge finding becomes a revision task on the story's own plan, run by
  // the task loop like any other: coder, review, gates, commit.
  const addRevision = (verdict: ReviewResult, empty: boolean): Effect.Effect<void, FlowError> =>
    appendRevision(
      "close the judge's findings",
      empty
        ? `The story "${story.title}" has no changes yet, and what it must provide is not all in place on the epic branch.`
        : `The story "${story.title}" was judged short of done.`,
      verdict
    )

  /**
   * One judge round over the story's branch: the verdict, published on the
   * lane, logged in the findings and kept beside a fingerprint of what was
   * judged. `empty` says the branch had no changes, so its owned code was
   * judged instead.
   */
  const judgeOnce = (
    judge: NonNullable<StoriesOptions["judge"]>,
    round: number,
    /** Its own standing findings when this run re-checks a fix (ADR 0061). */
    prior: ReadonlyArray<ReviewIssue> = []
  ): Effect.Effect<{ readonly verdict: ReviewResult; readonly empty: boolean }, FlowError> =>
    Effect.gen(function* () {
      const diff = yield* git.diffVsBase(epicBranch)
      // No changes is not a failure by itself: the story's code may already
      // be on the epic (an earlier story or run put it there). Judge that
      // code instead: the owned paths against the empty tree.
      const empty = diff.trim().length === 0
      const judgedCode = empty ? yield* git.diffVsBaseScoped(emptyTree, story.owned, false) : diff
      // What the coder claimed and could not show travels with the subject
      // (ADR 0027 decision 6): the judge weighs the code knowing the
      // story's own account of its testing is not evidence.
      const held = yield* redTests
      const subject = [
        // A re-check is held to what it found before (ADR 0061): the judge
        // closes its own findings instead of scoring the story afresh.
        ...judgeRecheckLead(prior),
        // No fix can change the red tests: the story is not judged on how
        // they are written.
        // Tests written task by task were read by nobody yet (ADR 0067): the judge reads them too.
        ...(held?.tasks === undefined ? frozenTestsLead(stillFrozen(held)) : []),
        ...(evidenceNotes.length === 0
          ? []
          : [
              "Evidence notes from the run (not part of the diff):",
              ...evidenceNotes.map((note) => `- ${note}`),
              ""
            ]),
        judgedCode
      ].join("\n")
      // The verdict is kept beside a fingerprint of what was judged: a
      // rerun that finds the same diff gets the same answer without a
      // model call, and the last verdict is on disk to read. Only the
      // first round reuses it; a later round follows a revision and asks.
      // The round is an EVALUATOR span (ADR 0026): the verdict's scores and
      // findings land on it, so a trace shows why a story was sent back.
      const judged = yield* withKindSpan(
        `story ${story.id}: judge ${round}`,
        { kind: "EVALUATOR" },
        Effect.gen(function* () {
          const outcome =
            empty && subject.trim().length === 0
              ? // Nothing to judge is decided here, not asked of a model.
                {
                  value: ReviewResult.make({
                    issues: [
                      ReviewIssue.make({
                        severity: "Critical",
                        title: `nothing exists yet under ${story.owned.join(", ")}`,
                        description: "The story's owned paths are empty on the epic branch."
                      })
                    ],
                    summary: `judge:${story.id}`
                  }),
                  reused: false
                }
              : yield* cachedValue(
                  files,
                  judgePath,
                  Verdict,
                  fingerprintOf([
                    empty ? "code" : "diff",
                    subject,
                    story.id,
                    story.title,
                    story.description,
                    story.provides.join("\n"),
                    // Absent for the default bar: verdicts stored before 2.52 stay valid.
                    ...(options.judgeBar === undefined ? [] : [options.judgeBar])
                  ]),
                  withTimedRole(
                    "judge",
                    judge(story, subject, watchedSeats, empty ? "code" : "diff")
                  ),
                  { reuse: round === 1 }
                )
          const scored = outcome.value instanceof StoryVerdict ? outcome.value.dimensions : []
          yield* Effect.annotateCurrentSpan({
            "llm4ts.judge.cleared": outcome.value.isClean,
            "llm4ts.judge.reused": outcome.reused,
            ...Object.fromEntries(scored.map((d) => [`llm4ts.judge.${d.id}`, d.score]))
          })
          const now = yield* Clock.currentTimeNanos
          yield* Effect.option(Effect.currentSpan).pipe(
            Effect.map((span) => {
              if (span._tag === "Some") {
                for (const issue of outcome.value.issues) {
                  span.value.event("judge finding", now, {
                    title: issue.title,
                    severity: issue.severity
                  })
                }
              }
            })
          )
          return outcome
        })
      )
      const verdict = judged.value
      if (judged.reused) {
        yield* lane.publish(
          Info.make({
            lane: story.id,
            message: `judge round ${round}: reused the verdict for an unchanged ${empty ? "code" : "diff"}`
          })
        )
      }
      yield* appendFindings(
        story,
        `judge round ${round} — ${verdict.isClean ? "cleared" : "not cleared"}${
          verdict instanceof StoryVerdict
            ? ` (${verdict.dimensions.map((d) => `${d.id} ${d.score}/${d.max}`).join(", ")})`
            : ""
        }${judged.reused ? ", reused" : ""}`,
        verdict
      )
      yield* lane.publish(
        StoryJudged.make({
          lane: story.id,
          round,
          cleared: verdict.isClean,
          issues: verdict.issues.length,
          dimensions: verdict instanceof StoryVerdict ? verdict.dimensions : []
        })
      )
      return { verdict, empty }
    })

  /**
   * The rescue (ADR 0054): the story's last round left `standing` open, so
   * the judge's agent takes the coder's seat for one turn, then the gates
   * and one judge verdict decide. Undefined when no rescue is configured;
   * the story's note when it cleared; the story fails otherwise.
   */
  const rescue = (
    standing: ReviewResult,
    why: string,
    round: number,
    /** The judge's own findings among `standing`: what its verdict after the rescue re-checks. */
    judged: ReadonlyArray<ReviewIssue>
  ): Effect.Effect<string | undefined, FlowError> =>
    Effect.gen(function* () {
      const rescuer = storyContext.rescuer
      if (options.rescue !== true || rescuer === undefined) {
        return undefined
      }
      const red = yield* redTests
      yield* lane.publish(
        Info.make({
          lane: story.id,
          message: `story ${story.id}: ${why}; the judge's agent takes the coder's seat for one rescue turn`
        })
      )
      yield* stage(
        lane,
        `story ${story.id}: rescue`,
        Effect.flatMap(makeChat(rescuer, { system, events, agent: "rescuer" }), (chat) =>
          chat.ask(rescuePrompt(story, why, standing, stillFrozen(red)))
        )
      )
      // The rescue may not change a frozen red test either (ADR 0053). One it
      // changed is put back as the red phase froze it, so the gates that
      // follow judge its production code and not a rewritten test.
      if (red !== undefined) {
        const touched = new Set([
          ...(yield* git.changedFilesVsBase(red.commit)),
          ...(yield* git.uncommittedFiles)
        ])
        const changed = stillFrozen(red).filter((path) => touched.has(path))
        if (changed.length > 0) {
          yield* git.restorePaths(red.commit, changed)
          yield* lane.publish(
            Info.make({
              lane: story.id,
              message: `story ${story.id}: the rescue changed ${changed.length} frozen red test(s); put back as frozen: ${changed.join(", ")}`
            })
          )
        }
      }
      if ((yield* git.uncommittedFiles).length > 0) {
        yield* git.commitAll(`${story.id}: rescue`)
      }
      yield* repairPerimeter
      const reported = yield* Ref.make<ReadonlySet<string>>(new Set())
      const regated = yield* applyTriage(yield* gates, triage, lane, reported)
      if (!regated.isClean) {
        return yield* failed(
          story,
          "rescue",
          `${why}; the rescue left its gates red:\n${issueLines(regated)}`
        )
      }
      if (options.judge === undefined) {
        return "gates green after a rescue"
      }
      // A re-check, like every verdict after the first (ADR 0061): the rescue
      // answered these findings, so the judge says whether they are closed.
      const { verdict } = yield* judgeOnce(options.judge, round, judged)
      if (!clears(policy, verdict)) {
        return yield* failed(
          story,
          "rescue",
          `${why}; judge not cleared after a rescue:\n${issueLines(verdict)}`
        )
      }
      const waiting = nonBlockingIssues(verdict)
      for (const issue of waiting) {
        deferred.push(deferredLine(`judge after rescue`, issue))
      }
      return `judge cleared after a rescue (round ${round}${
        waiting.length === 0 ? "" : `, ${waiting.length} finding(s) deferred`
      })`
    })

  /**
   * The story review (ADR 0044): every lens and the judge on the story's
   * diff, one fix turn per round, re-checks after the first. Returns the
   * judge's note; fails the story when the judge is still not cleared.
   */
  const reviewStory = (): Effect.Effect<string | undefined, FlowError> =>
    Effect.gen(function* () {
      const statePath = reviewStatePath(options.stateDir, story.id)
      const repoRules = yield* loadRepoReviewRules(files, workDir)
      const lenses = [...policy.lenses, ...(repoRules === undefined ? [] : [repoRules])]
      const judge = options.judge
      const latest = yield* Ref.make<ReviewResult | undefined>(undefined)
      const lastStanding = yield* Ref.make<ReviewResult | undefined>(undefined)
      // The fix turn is a fresh chat: it gets the story and where each finding points.
      const storyFixPrompt = (prompt: string, standing: ReviewResult | undefined): string => {
        const located = (standing?.issues ?? []).flatMap((issue) =>
          issue.file === undefined
            ? []
            : [
                `- ${issue.title} (${issue.lens ?? "gates"}): ${issue.file}${
                  issue.line === undefined ? "" : `:${issue.line}`
                }`
              ]
        )
        return [
          `Story ${story.id}: ${story.title}`,
          story.description,
          ...(story.acceptance.length === 0
            ? []
            : ["Done when:", ...story.acceptance.map((line) => `- ${line}`)]),
          "",
          prompt,
          ...(located.length === 0 ? [] : ["", "Where the findings point:", ...located])
        ].join("\n")
      }
      const judgeRuns = yield* Ref.make(0)
      const lastRound = yield* Ref.make(0)
      /** How many findings each round left, to see a review that is not converging. */
      const counts = yield* Ref.make<ReadonlyArray<number>>([])
      const advised = yield* Ref.make(false)
      /**
       * One note from the supervisor (ADR 0063) for the fix turn after a round
       * that left as many findings as the one before; nothing otherwise.
       */
      const stalledAdvice = (open: ReviewResult | undefined): Effect.Effect<string, FlowError> =>
        Effect.gen(function* () {
          const seen = yield* Ref.get(counts)
          const last = seen.at(-1)
          const before = seen.at(-2)
          if (
            supervisor === undefined ||
            open === undefined ||
            last === undefined ||
            before === undefined ||
            last < before ||
            (yield* Ref.get(advised))
          ) {
            return ""
          }
          yield* Ref.set(advised, true)
          const advice = yield* supervisor
            .onStalledReview({ story, round: seen.length, findings: issueLines(open) })
            .pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (advice === undefined || advice.trim().length === 0) {
            return ""
          }
          yield* lane.publish(
            SupervisorActed.make({
              lane: story.id,
              action: "advised",
              note: advice.trim(),
              tasks: 0
            })
          )
          yield* appendFindings(
            story,
            `supervisor advice after round ${seen.length}: ${advice.trim()}`,
            ReviewResult.make({ issues: [] })
          )
          return `\n\nFrom the epic's supervisor, who sees every story:\n${advice.trim()}`
        })
      // A judge that scores `provides` at 0 is owed a piece no fix turn writes.
      const missingPiece = (verdict: ReviewResult | undefined): verdict is StoryVerdict =>
        verdict instanceof StoryVerdict &&
        verdict.dimensions.some((d) => d.id === "provides" && d.score <= 0)
      const result = yield* reviewAndFixLoop({
        reviewers: lenses,
        reviewerService: flowReviewer(storyContext),
        coder: yield* makeChat(storyContext.coder, { system, events, agent: "coder" }),
        taskTitle: `story ${story.id}: ${story.title}`,
        currentDiff: git.diffVsBase(epicBranch),
        events: storyContext.events,
        lint: gates,
        triage,
        maxRounds: reviewRounds,
        ...(policy.settle === "blocking" ? { settle: policy.settle } : {}),
        ...(options.fix === undefined ? {} : { fix: options.fix }),
        cache: { files, dir: reviewCacheDir },
        fixWith: (prompt) =>
          Effect.gen(function* () {
            const verdict = yield* Ref.get(latest)
            if (missingPiece(verdict)) {
              // Used once: a later round's fix answers that round, not this verdict.
              yield* Ref.set(latest, undefined)
              yield* addRevision(verdict, false)
              yield* runTasks
              yield* catchUp
              yield* repairPerimeter
              return ""
            }
            // A BLOCKED_ON from the fix turn stops the story like a task's would.
            const open = yield* Ref.get(lastStanding)
            const released =
              reviewRelease === undefined || open === undefined
                ? []
                : yield* reviewRelease.release(open.issues)
            if (released.length > 0) {
              yield* lane.publish(
                Info.make({
                  message: `story ${story.id}: the review placed findings in ${released.length} test(s) written before the code; released for this fix: ${released.join(", ")}`
                })
              )
            }
            yield* fixTurn(
              `${storyFixPrompt(prompt, open)}${releasedTestsNote(released)}${yield* stalledAdvice(open)}`
            )
            yield* git.commitAll(`${story.id}: story review fixes`)
            if (released.length > 0 && reviewRelease !== undefined) {
              yield* reviewRelease.refreeze
            }
            return ""
          }),
        onRound: (round, standing, settled) =>
          Effect.andThen(
            Effect.andThen(
              Ref.update(counts, (all) => [...all, standing.issues.length]),
              Effect.andThen(Ref.set(lastRound, round), Ref.set(lastStanding, standing))
            ),
            appendFindings(
              story,
              `story review round ${round} — ${
                standing.isClean ? "clean" : `${standing.issues.length} issue(s)`
              }${settled ? "" : ", fixing"}`,
              standing
            )
          ),
        recheck: {
          extra:
            judge === undefined
              ? []
              : [
                  {
                    name: "judge",
                    review: (_diff, prior) =>
                      Effect.gen(function* () {
                        const round = yield* Ref.updateAndGet(judgeRuns, (n) => n + 1)
                        const { verdict } = yield* judgeOnce(judge, round, prior)
                        yield* Ref.set(latest, verdict)
                        return verdict
                      })
                  }
                ],
          memory: {
            load: Effect.map(files.read(statePath), (text) => {
              if (text === undefined) return undefined
              try {
                return Schema.decodeUnknownSync(ReviewMemory)(JSON.parse(text))
              } catch {
                // An unreadable state starts the review over.
                return undefined
              }
            }),
            save: (memory) =>
              files.writeAtomic(
                statePath,
                JSON.stringify(Schema.encodeSync(ReviewMemory)(memory), null, 2)
              )
          }
        }
      })
      const rounds = yield* Ref.get(lastRound)
      const reviewed = result.issues
      // Lenses and the judge always name themselves: a finding with no
      // lens is a gate's (target gates, oracle, perimeter, frozen tests).
      const gateOpen = reviewed.filter((issue) => issue.lens === undefined)
      const judgeOpen = reviewed.filter(
        (issue) => issue.lens === "judge" && holdsBack(policy, issue)
      )
      const roundsRan = `${rounds} story review round${rounds === 1 ? "" : "s"}`
      const rescued =
        gateOpen.length === 0 && judgeOpen.length === 0
          ? undefined
          : yield* rescue(
              ReviewResult.make({ issues: [...gateOpen, ...judgeOpen] }),
              gateOpen.length > 0
                ? `its gates are still red after ${roundsRan}`
                : `judge not cleared after ${roundsRan}`,
              (yield* Ref.get(judgeRuns)) + 1,
              judgeOpen
            )
      // A rescue that cleared the story answered the gates and the judge.
      const left =
        rescued === undefined
          ? reviewed
          : reviewed.filter((issue) => issue.lens !== undefined && issue.lens !== "judge")
      const gateLeft = left.filter((issue) => issue.lens === undefined)
      if (gateLeft.length > 0) {
        return yield* failed(
          story,
          "gates",
          `its gates are still red after ${rounds} story review round${rounds === 1 ? "" : "s"}:\n${issueLines(
            ReviewResult.make({ issues: gateLeft })
          )}`
        )
      }
      const judgeLeft = left.filter((issue) => issue.lens === "judge" && holdsBack(policy, issue))
      if (judgeLeft.length > 0) {
        return yield* failed(
          story,
          "judge",
          `judge not cleared after ${rounds} story review round${rounds === 1 ? "" : "s"}:\n${issueLines(
            ReviewResult.make({ issues: judgeLeft })
          )}`
        )
      }
      const waiting = policy.leftovers === "defer" ? left : []
      for (const issue of waiting) {
        deferred.push(deferredLine("story review", issue))
      }
      // A foundation story's non-blocking findings are carried whoever raised them.
      const carried =
        policy.leftovers === "defer"
          ? []
          : left.filter((issue) => policy.leftovers === "carry" || issue.lens !== "judge")
      // Rounds that ran out still owe a fix (ADR 0061): what the lenses left
      // open becomes one last revision task, run and gated by the task loop
      // like a retro's, and is not reviewed again. Info findings and a
      // foundation story's leftovers are only logged.
      const owed =
        policy.leftovers === "revise" ? carried.filter((issue) => issue.severity !== "Info") : []
      const logged = carried.filter((issue) => !owed.includes(issue))
      if (logged.length > 0) {
        yield* appendFindings(
          story,
          policy.leftovers === "carry"
            ? "carried: foundation story"
            : "carried: review rounds ran out",
          ReviewResult.make({ issues: logged })
        )
      }
      if (owed.length > 0) {
        const open = ReviewResult.make({ issues: owed })
        yield* appendRevision(
          "close the review's open findings",
          `The review of the story "${story.title}" ran out of rounds with these findings open.`,
          open
        )
        yield* runTasks
        yield* catchUp
        yield* repairPerimeter
        yield* appendFindings(story, "closed by a last revision, not reviewed again", open)
      }
      return (
        rescued ??
        (judge === undefined
          ? undefined
          : `judge cleared (story review round ${rounds}${
              waiting.length === 0 ? "" : `, ${waiting.length} finding(s) deferred`
            })`)
      )
    })

  /** Lenses per task, or nothing to review: the judge alone, each verdict short of clear a revision. */
  const judgeLoop = Effect.fnUntraced(function* (
    judge: NonNullable<StoriesOptions["judge"]>
  ): Effect.fn.Return<{ readonly note: string; readonly inPlace: boolean }, FlowError> {
    for (let round = 1; ; round += 1) {
      const { verdict, empty } = yield* judgeOnce(judge, round)
      // Deferring, a verdict with nothing blocking clears: what it found
      // waits for the follow-up round instead of another revision.
      if (clears(policy, verdict)) {
        const waiting = nonBlockingIssues(verdict)
        for (const issue of waiting) {
          deferred.push(deferredLine(`judge round ${round}`, issue))
        }
        return {
          note: `${empty ? "verified already in place" : "judge cleared"} (round ${round}${
            waiting.length === 0 ? "" : `, ${waiting.length} finding(s) deferred`
          })`,
          inPlace: empty
        }
      }
      if (round >= judgeRounds) {
        const revisions = `${round - 1} revision${round === 2 ? "" : "s"}`
        const rescued = yield* rescue(
          verdict,
          empty
            ? `the story's code is not in place after ${revisions}`
            : `judge not cleared after ${revisions}`,
          round + 1,
          verdict.issues
        )
        if (rescued !== undefined) {
          return { note: rescued, inPlace: false }
        }
        return yield* failed(
          story,
          "judge",
          empty
            ? `the story's code is not in place after ${revisions}, and its branch has no changes:\n${issueLines(verdict)}`
            : `judge not cleared after ${revisions}:\n${issueLines(verdict)}`
        )
      }
      yield* addRevision(verdict, empty)
      yield* runTasks
      yield* catchUp
      yield* repairPerimeter
    }
  })

  const storyDiff = policy.at === "story" ? yield* git.diffVsBase(epicBranch) : ""
  if (policy.at === "story" && storyDiff.trim().length > 0) {
    const note = yield* stage(lane, `story ${story.id}: review`, reviewStory())
    return { note, inPlace: false, deferred }
  }
  if (options.judge === undefined) {
    return { note: undefined, inPlace: false, deferred }
  }
  return { ...(yield* judgeLoop(options.judge)), deferred }
})
