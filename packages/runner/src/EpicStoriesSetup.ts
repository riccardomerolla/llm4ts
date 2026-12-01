// @internal: app directory and worktree setup, for EpicStories
// Where the application lives in a checkout, and how a story's worktree is made ready. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import { readdir } from "node:fs/promises"
import { isAbsolute, join, normalize } from "node:path"
import * as Effect from "effect/Effect"
import type { ProcessExecutorShape } from "@llm4ts/core/ProcessExecutor"
import { type FlowError } from "@llm4ts/flow/FlowError"
import { type FlowEventsShape } from "@llm4ts/flow/FlowEvents"
import type { Pack } from "@llm4ts/flow/Pack"
import { settingGiven, settingValue } from "@llm4ts/flow/Settings"
import type { ReviewResult } from "./index.ts"
import { FlowAborted, ScriptUsage, lintCommand } from "./index.ts"

/** Folders never taken for the application: dependencies, build output, llm4ts state. */
const ignoredAppDirs = new Set(["node_modules", "dist", "build", "out", "coverage"])

const hasPackageJson = (dir: string): Effect.Effect<boolean> =>
  Effect.tryPromise(() => readdir(dir)).pipe(
    Effect.map((names) => names.includes("package.json")),
    Effect.catch(() => Effect.succeed(false))
  )

/**
 * Where setup and gates run, relative to a checkout: `LLM4TS_APP_DIR` when set
 * (`.` for the root); otherwise the root when it has a `package.json`, else
 * its ONE first-level subfolder that has one (a Next.js app in `frontend/`).
 * Several candidates, or none, keep the root — the setup error then names it.
 * The value is relative so it applies to every worktree and the epic checkout.
 */
export const appDirFor = (
  workDir: string,
  environment: Readonly<Record<string, string | undefined>>
): Effect.Effect<string, ScriptUsage> =>
  Effect.gen(function* () {
    const configured = settingValue("LLM4TS_APP_DIR", environment)
    if (configured !== undefined) {
      const normalized = normalize(configured)
      const relative = normalized.replace(/[\\/]+$/, "")
      if (isAbsolute(normalized) || relative === ".." || /^\.\.[\\/]/.test(relative)) {
        return yield* ScriptUsage.make({
          message: `LLM4TS_APP_DIR must be a folder inside the repository, got '${configured}'`
        })
      }
      return relative.length === 0 ? "." : relative
    }
    if (yield* hasPackageJson(workDir)) {
      return "."
    }
    const entries = yield* Effect.tryPromise(() => readdir(workDir, { withFileTypes: true })).pipe(
      Effect.catch(() => Effect.succeed([]))
    )
    const candidates: Array<string> = []
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && !ignoredAppDirs.has(entry.name)) {
        if (yield* hasPackageJson(join(workDir, entry.name))) {
          candidates.push(entry.name)
        }
      }
    }
    return candidates.length === 1 ? (candidates[0] ?? ".") : "."
  })

/** Runs a per-checkout step in the app directory of whichever checkout it is given. */
export const inAppDir =
  <A, Rest extends ReadonlyArray<unknown>>(
    appDir: string,
    step: (workDir: string, ...rest: Rest) => Effect.Effect<A, FlowError>
  ) =>
  (workDir: string, ...rest: Rest): Effect.Effect<A, FlowError> =>
    step(appDir === "." ? workDir : join(workDir, appDir), ...rest)

export const defaultWorktreeSetup: ReadonlyArray<string> = ["pnpm", "install", "--offline"]

/**
 * `LLM4TS_WORKTREE_SETUP="pnpm install --offline"` (the default) prepares
 * each story worktree; an empty value disables the step. Unset, a selected
 * pack's `setup:` is the command, and a pack without one runs none: its
 * target is not assumed to be a pnpm project. Offline by default: the
 * runbook warms the pnpm store once, and a workshop stage has no network.
 */
export const worktreeSetupCommand = (
  environment: Readonly<Record<string, string | undefined>>,
  pack?: Pick<Pack, "setup">
): ReadonlyArray<string> | undefined => {
  const given = settingGiven("LLM4TS_WORKTREE_SETUP", environment)
  if (given._tag !== "Read") {
    return pack === undefined ? defaultWorktreeSetup : pack.setup
  }
  const parts = given.value.split(/\s+/).filter((part) => part.length > 0)
  return parts.length === 0 ? undefined : parts
}

/**
 * `LLM4TS_SETUP_AGENT=on`: a failed setup gets one coder turn
 * to make the worktree ready, then runs again as the check. Off by default.
 */
export const setupAgentEnabled = (
  environment: Readonly<Record<string, string | undefined>>
): boolean => settingValue("LLM4TS_SETUP_AGENT", environment)

export const output = (result: ReviewResult): string =>
  result.issues.map((issue) => issue.description).join("\n")

/** Runs the setup command in a worktree; a non-zero exit fails the story with the output. */
export const setupIn =
  (process: ProcessExecutorShape, events: FlowEventsShape, command: ReadonlyArray<string>) =>
  (workDir: string, laneEvents?: FlowEventsShape): Effect.Effect<void, FlowError> =>
    Effect.flatMap(lintCommand(process, laneEvents ?? events, command, workDir), (result) =>
      result.isClean
        ? Effect.void
        : FlowAborted.make({
            message: `worktree setup failed (${command.join(" ")}):\n${output(result)}${
              /ERR_PNPM_NO_PKG_MANIFEST|ENOENT.*package\.json/.test(output(result))
                ? "\n(the application is not at this folder: set LLM4TS_APP_DIR to its subfolder)"
                : ""
            }`
          })
    )
