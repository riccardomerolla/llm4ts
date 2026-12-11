// The perimeter check (ADR 0013): a story branch, or a unit (ADR 0066), may
// only change what it owns. Enforced after the fact on the changed files —
// the prompt states the rule, this is what makes it true.
import * as Effect from "effect/Effect"
import { PerimeterViolation } from "./FlowError.ts"
import type { Task } from "./Plan.ts"
import { ReviewIssue, ReviewResult } from "./Review.ts"
import {
  normalizePath,
  ownerOf,
  pathWithin,
  pathsNamedIn,
  type Story,
  type StoryPlan
} from "./StoryPlan.ts"

/** What a change may touch: an epic's story, or a unit's brief (ADR 0066). */
export interface PerimeterBounds {
  /** Whose change it is, for the violation's message. */
  readonly id: string
  readonly owned: ReadonlyArray<string>
  readonly sharedReadOnly: ReadonlyArray<string>
}

export interface PerimeterCheck {
  /** Changed paths under a `sharedReadOnly` prefix — the worse class, reported first. */
  readonly sharedReadOnly: ReadonlyArray<string>
  /** Changed paths under neither `owned` nor `sharedReadOnly`. */
  readonly outside: ReadonlyArray<string>
}

export const checkPerimeter = (
  changedPaths: ReadonlyArray<string>,
  bounds: PerimeterBounds
): PerimeterCheck => {
  const sharedReadOnly: Array<string> = []
  const outside: Array<string> = []
  for (const path of changedPaths) {
    if (bounds.owned.some((prefix) => pathWithin(path, prefix))) {
      continue
    }
    if (bounds.sharedReadOnly.some((prefix) => pathWithin(path, prefix))) {
      sharedReadOnly.push(path)
    } else {
      outside.push(path)
    }
  }
  return { sharedReadOnly, outside }
}

export const isWithinPerimeter = (check: PerimeterCheck): boolean =>
  check.sharedReadOnly.length === 0 && check.outside.length === 0

export const enforcePerimeter = Effect.fn("@llm4ts/flow/Perimeter.enforce")(function* (
  changedPaths: ReadonlyArray<string>,
  bounds: PerimeterBounds
): Effect.fn.Return<void, PerimeterViolation> {
  const check = checkPerimeter(changedPaths, bounds)
  if (!isWithinPerimeter(check)) {
    return yield* PerimeterViolation.make({
      story: bounds.id,
      outside: check.outside,
      sharedReadOnly: check.sharedReadOnly
    })
  }
})

/**
 * The perimeter as a gate result: a violation is one Critical issue whose
 * text names every stray path, so the task review loop hands it back to the
 * coder to revert before anything is committed. `restoreFrom` says where a
 * changed file's last good copy is: the epic branch for a story, the
 * checkout's HEAD for a unit.
 */
export const perimeterGate = (
  changedPaths: ReadonlyArray<string>,
  bounds: PerimeterBounds,
  restoreFrom = "the epic branch"
): ReviewResult => {
  const check = checkPerimeter(changedPaths, bounds)
  if (isWithinPerimeter(check)) {
    return ReviewResult.make({ issues: [], summary: "perimeter: clean" })
  }
  const violation = PerimeterViolation.make({
    story: bounds.id,
    outside: check.outside,
    sharedReadOnly: check.sharedReadOnly
  })
  return ReviewResult.make({
    issues: [
      ReviewIssue.make({
        severity: "Critical",
        title: "perimeter",
        description: [
          violation.message,
          `Revert these paths (restore a changed file from ${restoreFrom}, delete a file you`,
          "created there) and keep the work inside your owned paths."
        ].join("\n")
      })
    ],
    summary: "perimeter: violated"
  })
}

/** A planned task that names paths outside its story's perimeter. */
export interface StrayTask {
  readonly task: Task
  readonly paths: ReadonlyArray<string>
  /** Some of `paths` are owned by another story — the task is that story's work. */
  readonly foreign: boolean
}

const fileLike = /\.[A-Za-z0-9]{1,5}$/

const allowed = (story: Story, path: string): boolean =>
  story.owned.some((prefix) => pathWithin(path, prefix)) ||
  story.sharedReadOnly.some((prefix) => pathWithin(path, prefix)) ||
  // A bare directory above an owned path ("inside src/features/conto") is a
  // location, not a target.
  (!fileLike.test(normalizePath(path)) && story.owned.some((prefix) => pathWithin(prefix, path)))

/**
 * The incomplete tasks of a story's plan that name paths the story may not
 * touch. Checked before any coder turn is spent on them: a task such as
 * "register the screen in src/App.tsx" is another story's job.
 */
export const strayTasks = (
  plan: StoryPlan,
  story: Story,
  tasks: ReadonlyArray<Task>
): ReadonlyArray<StrayTask> =>
  tasks.flatMap((task) => {
    if (task.completed) {
      return []
    }
    const paths = pathsNamedIn(plan, `${task.title}\n${task.description}`).filter(
      (path) => !allowed(story, path)
    )
    if (paths.length === 0) {
      return []
    }
    const foreign = paths.some((path) => {
      const owner = ownerOf(plan, path)
      return owner !== undefined && owner.id !== story.id
    })
    return [{ task, paths, foreign }]
  })

/** A task's `Owns:` entry as a path prefix: `src/session/*` and `src/routes/**` own their directory. */
const ownedPrefix = (entry: string): string => entry.replace(/\/?\*+$/u, "")

/**
 * A task run aside (ADR 0034) as a gate over what it changed: every path
 * outside its `Owns:` entries is one Critical issue handed back to its
 * coder, so two tasks running at once keep to their own files. A task that
 * names no paths is not checked; the story's perimeter still is.
 */
export const taskOwnsGate = (
  changedPaths: ReadonlyArray<string>,
  owns: ReadonlyArray<string>
): ReviewResult => {
  if (owns.length === 0) {
    return ReviewResult.make({ issues: [], summary: "" })
  }
  const prefixes = owns.map(ownedPrefix)
  const stray = changedPaths.filter((path) => !prefixes.some((prefix) => pathWithin(path, prefix)))
  return stray.length === 0
    ? ReviewResult.make({ issues: [], summary: "task owns: clean" })
    : ReviewResult.make({
        issues: [
          ReviewIssue.make({
            severity: "Critical",
            title: "task owns",
            description: [
              `This task owns ${owns.join(", ")} and changed paths outside them: ${stray.join(", ")}.`,
              "Another task may be changing those right now. Revert them and keep this task's",
              "work inside the paths it owns."
            ].join("\n")
          })
        ],
        summary: "task owns: violated"
      })
}
