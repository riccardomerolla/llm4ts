// @internal: the epics of a repository, for EpicStories
// The epics of a repository: listing them, choosing one, and what a run of it does next. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import type { LedgerBrief } from "@llm4ts/flow/CoverageLedger"
import {
  parseEpicBrief,
  renderEpicBrief,
  unanswered,
  type BriefStatus
} from "@llm4ts/flow/EpicBrief"
import { EpicBriefInvalid, EpicBriefNotApproved, type FlowError } from "@llm4ts/flow/FlowError"
import { EpicLanded, EpicLandedVersion, landedPath } from "@llm4ts/flow/Landing"
import { countNotPlanned, type RoundProgress } from "@llm4ts/flow/RefineRound"
import { loadVersioned, type PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { StoryState, StoryStateVersion } from "@llm4ts/flow/Stories"
import type { StoryPlan } from "@llm4ts/flow/StoryPlan"
import { makeStoryPlanStore, parseStoryPlan } from "@llm4ts/flow/StoryPlan"
import { validateStoryPlan } from "@llm4ts/flow/StoryPlan"
import { ScriptUsage } from "./index.ts"

/** One epic under `.llm4ts/epics/`, as `--list` shows it. */
export interface EpicSummary {
  /** The state folder's name: the epic's text as a slug plus a hash of it. */
  readonly dir: string
  readonly stateDir: string
  /** The plan's own id (`epic/<epicId>` is its branch). */
  readonly epicId: string
  readonly epic: string
  readonly stories: number
  readonly merged: number
  /** The branch it landed on, once it has. */
  readonly landed: string | undefined
  /** Its refine rounds (ADR 0021), in order. */
  readonly rounds: ReadonlyArray<RoundOnDisk>
}

/** One refine round of an epic as its folder holds it. */
export interface RoundOnDisk {
  readonly round: number
  /** `<epic state>/rounds/<n>`: the round's plan, story states, board and report. */
  readonly stateDir: string
  readonly plan: StoryPlan | undefined
  readonly merged: number
  /** Feedback items the planner left out. */
  readonly notPlanned: number
  /** Why the plan cannot be used, naming the file. */
  readonly unreadable: string | undefined
}

export const roundDir = (stateDir: string, round: number): string =>
  join(stateDir, "rounds", String(round))

const mergedStories = (files: PlainFileStoreShape, stateDir: string, plan: StoryPlan) =>
  Effect.gen(function* () {
    let merged = 0
    for (const story of plan.stories) {
      const state = yield* loadVersioned(
        files,
        join(stateDir, "stories", `${story.id}.json`),
        StoryStateVersion,
        StoryState
      ).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (state?.status === "merged") {
        merged += 1
      }
    }
    return merged
  })

/**
 * The epic's rounds, numbered from 1 without gaps: the first `rounds/<n>`
 * without a plan ends the list. A plan that does not parse, or breaks the
 * plan's rules, is a round that cannot be used, never one silently skipped.
 */
export const loadRounds = (
  files: PlainFileStoreShape,
  stateDir: string
): Effect.Effect<ReadonlyArray<RoundOnDisk>, FlowError> =>
  Effect.gen(function* () {
    const rounds: Array<RoundOnDisk> = []
    for (let round = 1; ; round += 1) {
      const dir = roundDir(stateDir, round)
      const path = join(dir, "plan.md")
      const text = yield* files.read(path)
      if (text === undefined) {
        // A plan missing while the next round has one is a hole, not the end.
        if ((yield* files.read(join(roundDir(stateDir, round + 1), "plan.md"))) === undefined) {
          return rounds
        }
        rounds.push({
          round,
          stateDir: dir,
          plan: undefined,
          merged: 0,
          notPlanned: 0,
          unreadable: `${path} is missing while round ${round + 1} exists`
        })
        continue
      }
      const notPlanned = countNotPlanned((yield* files.read(join(dir, "not-planned.md"))) ?? "")
      const parsed = yield* Effect.result(
        parseStoryPlan(text).pipe(Effect.flatMap(validateStoryPlan))
      )
      if (Result.isSuccess(parsed)) {
        rounds.push({
          round,
          stateDir: dir,
          plan: parsed.success,
          merged: yield* mergedStories(files, dir, parsed.success),
          notPlanned,
          unreadable: undefined
        })
      } else {
        rounds.push({
          round,
          stateDir: dir,
          plan: undefined,
          merged: 0,
          notPlanned,
          unreadable: `${path}: ${parsed.failure.message}`
        })
      }
    }
  })

/** The rounds as the run decision reads them. */
export const roundProgress = (rounds: ReadonlyArray<RoundOnDisk>): ReadonlyArray<RoundProgress> =>
  rounds.map((round) => ({
    round: round.round,
    stories: round.plan?.stories.length ?? 0,
    merged: round.merged,
    ...(round.unreadable === undefined ? {} : { unreadable: round.unreadable })
  }))

const renderRound = (round: RoundOnDisk): string =>
  round.plan === undefined
    ? `round ${round.round}: unreadable plan`
    : `round ${round.round}: ${round.merged}/${round.plan.stories.length} merged${
        round.notPlanned === 0 ? "" : `, ${round.notPlanned} not planned`
      }`

export const epicsDir = (workDir: string): string => join(workDir, ".llm4ts", "epics")

/** Every epic with a plan in this repository, oldest folder name first. */
export const listEpics = (
  files: PlainFileStoreShape,
  workDir: string
): Effect.Effect<ReadonlyArray<EpicSummary>, FlowError> =>
  Effect.gen(function* () {
    const root = epicsDir(workDir)
    const entries = yield* Effect.tryPromise(() => readdir(root, { withFileTypes: true })).pipe(
      Effect.catch(() => Effect.succeed([]))
    )
    const store = makeStoryPlanStore(files)
    const summaries: Array<EpicSummary> = []
    for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory()) {
        continue
      }
      const stateDir = join(root, entry.name)
      const plan = yield* store
        .load(join(stateDir, "plan.md"))
        .pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (plan === undefined) {
        continue
      }
      const merged = yield* mergedStories(files, stateDir, plan)
      const landed = yield* loadVersioned(
        files,
        landedPath(stateDir),
        EpicLandedVersion,
        EpicLanded
      ).pipe(Effect.catch(() => Effect.succeed(undefined)))
      summaries.push({
        dir: entry.name,
        stateDir,
        epicId: plan.epicId,
        epic: plan.epic,
        stories: plan.stories.length,
        merged,
        landed: landed?.target,
        // Rounds that cannot be read are reported, never dropped: an epic
        // must not look free of rounds when it lands.
        rounds: yield* loadRounds(files, stateDir).pipe(
          Effect.catch((error) =>
            Effect.succeed<ReadonlyArray<RoundOnDisk>>([
              {
                round: 1,
                stateDir: roundDir(stateDir, 1),
                plan: undefined,
                merged: 0,
                notPlanned: 0,
                unreadable: `${join(stateDir, "rounds")}: ${error.message}`
              }
            ])
          )
        )
      })
    }
    return summaries
  })

export const renderEpicList = (epics: ReadonlyArray<EpicSummary>): string =>
  epics.length === 0
    ? "no epics in this repository yet: give an epic's text to plan one"
    : [
        `epics (${epics.length}):`,
        ...epics.flatMap((epic) => [
          `- ${epic.epicId} · ${epic.merged}/${epic.stories} stories merged · ${
            epic.landed === undefined
              ? epic.merged === epic.stories
                ? "finished, not landed"
                : "in progress"
              : `landed on ${epic.landed}`
          }${epic.rounds.map((round) => ` · ${renderRound(round)}`).join("")}  (--epic ${epic.epicId})`,
          `  "${epic.epic.length > 110 ? `${epic.epic.slice(0, 109)}…` : epic.epic}"`
        ])
      ].join("\n")

/** Which epic a run works on. */
export type EpicChoice =
  | { readonly _tag: "Text"; readonly prompt: string }
  | { readonly _tag: "Existing"; readonly epic: EpicSummary }
  /** A folder `epic-design` wrote a brief into, not planned yet. */
  | { readonly _tag: "Brief"; readonly dir: string; readonly request: string }

/** An epic folder holding a brief (`epic-design`), whatever its plan's state. */
export interface BriefSummary {
  readonly dir: string
  readonly request: string
  readonly status: BriefStatus
}

/** The names of the epic folders of a repository. */
export const epicDirs = (workDir: string): Effect.Effect<ReadonlyArray<string>> =>
  Effect.tryPromise(() => readdir(epicsDir(workDir), { withFileTypes: true })).pipe(
    Effect.map((entries): ReadonlyArray<string> =>
      entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    ),
    Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([]))
  )

/** The briefs among `dirs`; a folder without one, or with one that does not parse, is skipped. */
export const listBriefs = (
  files: PlainFileStoreShape,
  workDir: string,
  dirs: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<BriefSummary>, FlowError> =>
  Effect.gen(function* () {
    const briefs: Array<BriefSummary> = []
    for (const dir of dirs) {
      const text = yield* files.read(join(epicsDir(workDir), dir, "brief.md"))
      if (text === undefined) continue
      const brief = yield* parseEpicBrief(text).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (brief !== undefined) briefs.push({ dir, request: brief.request, status: brief.status })
    }
    return briefs
  })

/**
 * Every brief of the repository, parsed, for the coverage ledger. A folder
 * without a brief is skipped; a brief that does not parse is reported with
 * the first thing wrong in it, never dropped silently.
 */
export const loadBriefs = (
  files: PlainFileStoreShape,
  workDir: string,
  dirs: ReadonlyArray<string>
): Effect.Effect<
  {
    readonly briefs: ReadonlyArray<LedgerBrief>
    readonly unreadable: ReadonlyArray<{ readonly dir: string; readonly reason: string }>
  },
  FlowError
> =>
  Effect.gen(function* () {
    const briefs: Array<LedgerBrief> = []
    const unreadable: Array<{ readonly dir: string; readonly reason: string }> = []
    for (const dir of dirs) {
      const path = join(epicsDir(workDir), dir, "brief.md")
      const text = yield* files.read(path)
      if (text === undefined) continue
      const parsed = yield* Effect.result(parseEpicBrief(text, path))
      if (Result.isSuccess(parsed)) {
        briefs.push({ epicId: dir, brief: parsed.success })
      } else {
        unreadable.push({ dir, reason: parsed.failure.violations[0] ?? "does not parse" })
      }
    }
    return { briefs, unreadable }
  })

/**
 * What the story planner reads in place of the one-line epic: the approved
 * brief in the epic's folder. Undefined when the plan is already written (the
 * brief has done its job) or there is no brief. A draft, or an approved brief
 * with an unanswered open point, stops the run: planning from the bare
 * sentence beside an unfinished brief would silently ignore it.
 */
export const plannerInput = (
  files: PlainFileStoreShape,
  stateDir: string,
  planPath: string
): Effect.Effect<string | undefined, FlowError> =>
  Effect.gen(function* () {
    if ((yield* files.read(planPath)) !== undefined) return undefined
    const path = join(stateDir, "brief.md")
    const text = yield* files.read(path)
    if (text === undefined) return undefined
    const brief = yield* parseEpicBrief(text, path)
    if (brief.status !== "approved") {
      return yield* EpicBriefNotApproved.make({ path })
    }
    const pending = unanswered(brief)
    if (pending.length > 0) {
      return yield* EpicBriefInvalid.make({
        path,
        violations: [
          `the brief is approved with unanswered open points: ${pending.map((point) => point.number).join(", ")}`
        ]
      })
    }
    return renderEpicBrief(brief)
  })

/**
 * The epic text given wins (a new epic, or the existing one with that exact
 * text); `--epic` picks an existing one; with neither, the one epic not yet
 * landed is chosen. Several candidates, or none left, stop the run with the
 * list — never a silent guess. With no epic at all, the flow's default text.
 */
export const chooseEpic = (args: {
  readonly text: string
  readonly epic: string | undefined
  readonly epics: ReadonlyArray<EpicSummary>
  /** Folders with a brief; one with no plan yet is reachable by `--epic`. */
  readonly briefs?: ReadonlyArray<BriefSummary>
  readonly defaultEpic: string
}): Effect.Effect<EpicChoice, ScriptUsage> => {
  if (args.epic !== undefined) {
    const found = args.epics.find((epic) => epic.dir === args.epic || epic.epicId === args.epic)
    const brief = (args.briefs ?? []).find((candidate) => candidate.dir === args.epic)
    if (found === undefined && brief !== undefined) {
      return Effect.succeed({ _tag: "Brief", dir: brief.dir, request: brief.request })
    }
    return found === undefined
      ? Effect.fail(
          ScriptUsage.make({
            message: `no epic '${args.epic}' in this repository\n${renderEpicList(args.epics)}`
          })
        )
      : Effect.succeed({ _tag: "Existing", epic: found })
  }
  if (args.text.trim().length > 0) {
    return Effect.succeed({ _tag: "Text", prompt: args.text })
  }
  const open = args.epics.filter((epic) => epic.landed === undefined)
  // A folder `epic-design` wrote a brief into and nobody planned yet is an open
  // epic too: alone it is the one to run, beside others it is never guessed.
  const planned = new Set(args.epics.map((epic) => epic.dir))
  const briefOnly = (args.briefs ?? []).filter((brief) => !planned.has(brief.dir))
  const [onlyBrief] = briefOnly
  if (briefOnly.length === 1 && open.length === 0 && onlyBrief !== undefined) {
    return Effect.succeed({ _tag: "Brief", dir: onlyBrief.dir, request: onlyBrief.request })
  }
  if (briefOnly.length > 0) {
    return Effect.fail(
      ScriptUsage.make({
        message: [
          "several epics are open here; pick one with --epic <id>, or give an epic's text",
          ...(open.length === 0 ? [] : [renderEpicList(open)]),
          ...briefOnly.map((brief) => `${brief.dir}  brief ${brief.status}  ${brief.request}`)
        ].join("\n")
      })
    )
  }
  if (open.length === 1 && open[0] !== undefined) {
    return Effect.succeed({ _tag: "Existing", epic: open[0] })
  }
  if (open.length > 1) {
    return Effect.fail(
      ScriptUsage.make({
        message: `several epics are open here; pick one with --epic <id>, or give an epic's text\n${renderEpicList(open)}`
      })
    )
  }
  if (args.epics.length > 0) {
    return Effect.fail(
      ScriptUsage.make({
        message: `every epic here has landed; give the new epic's text to plan it\n${renderEpicList(args.epics)}`
      })
    )
  }
  return Effect.succeed({ _tag: "Text", prompt: args.defaultEpic })
}
