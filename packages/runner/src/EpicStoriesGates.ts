// @internal: an epic's gates, for EpicStories
// The gates of an epic: which commands, read from where, and how they run. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import { join } from "node:path"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { Pack } from "@llm4ts/flow/Pack"
import { type PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { type FixPromptOptions } from "@llm4ts/flow/Review"
import { gatesIn, type GateRunOptions } from "@llm4ts/flow/Gates"
import { settingValue } from "@llm4ts/flow/Settings"
import { defaultStallRepeats, type StallOptions } from "@llm4ts/flow/Stall"
import { openPack } from "./index.ts"

export const defaultGateCommands: ReadonlyArray<ReadonlyArray<string>> = [
  ["pnpm", "typecheck"],
  ["pnpm", "lint"],
  ["pnpm", "test"],
  ["pnpm", "build"]
]

/** The part of an application's package.json the gates care about. */
const PackageScripts = Schema.fromJsonString(
  Schema.Struct({
    scripts: Schema.optional(Schema.Record(Schema.String, Schema.String))
  })
)

/**
 * The script names in `<appRoot>/package.json`; undefined when it is missing
 * or unreadable, which keeps every default gate (the failure then says why).
 */
export const appScripts = (
  files: PlainFileStoreShape,
  appRoot: string
): Effect.Effect<ReadonlySet<string> | undefined> =>
  files.read(join(appRoot, "package.json")).pipe(
    Effect.flatMap((text) =>
      text === undefined
        ? Effect.succeed(undefined)
        : Effect.map(
            Schema.decodeUnknownEffect(PackageScripts)(text),
            (manifest) => new Set(Object.keys(manifest.scripts ?? {}))
          )
    ),
    Effect.catch(() => Effect.succeed(undefined))
  )

/**
 * `LLM4TS_GATES="pnpm typecheck;pnpm test"` wins. Otherwise `packGates` —
 * the selected pack's `## Gates`, in manifest order — are the commands, and
 * an empty list stays empty (it is not filled with the defaults). With no
 * pack, a default gate runs only when the application defines that script:
 * a Next.js app has `lint` and `build` but seldom `typecheck`, and
 * `pnpm typecheck` there fails with "Command not found", not a red gate.
 */
export const gateCommands = (
  environment: Readonly<Record<string, string | undefined>>,
  scripts?: ReadonlySet<string>,
  packGates?: ReadonlyArray<ReadonlyArray<string>>
): ReadonlyArray<ReadonlyArray<string>> => {
  const override = settingValue("LLM4TS_GATES", environment)
  if (override !== undefined) {
    return override.map((command) => command.split(/\s+/))
  }
  if (packGates !== undefined) {
    return packGates
  }
  return scripts === undefined
    ? defaultGateCommands
    : defaultGateCommands.filter((command) => scripts.has(command[1] ?? ""))
}

/** What one epic-stories run will execute, and where the list came from. */
export interface EpicGateCommands {
  readonly commands: ReadonlyArray<ReadonlyArray<string>>
  readonly source: "override" | "pack" | "defaults"
  readonly packName?: string
}

/**
 * The pack `LLM4TS_PACK` names (what `llm4ts run --pack` forwards), opened
 * before any seat is resolved so a wrong name fails before the planner
 * spends anything. Unset, there is none — a pack is never implied:
 * `openPack` would otherwise load `cobol-springboot`, which is the
 * modernization flows' default, not an epic's.
 */
export const selectedPack = (options: {
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly launchDir: string
  readonly flowDir: string
}) =>
  settingValue("LLM4TS_PACK", options.environment) === undefined
    ? Effect.succeed(undefined)
    : Effect.map(
        openPack({
          environment: options.environment,
          launchDir: options.launchDir,
          flowDir: options.flowDir
        }),
        (opened): Pack => opened.pack
      )

/** The run's gates: `LLM4TS_GATES`, else the selected pack's `## Gates`, else the defaults. */
export const epicGateCommands = (options: {
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly scripts: ReadonlySet<string> | undefined
  readonly pack: Pack | undefined
}): EpicGateCommands => {
  const override = settingValue("LLM4TS_GATES", options.environment) !== undefined
  return {
    commands: gateCommands(
      options.environment,
      options.scripts,
      options.pack === undefined
        ? undefined
        : (options.pack.gateList ?? Object.values(options.pack.gates))
    ),
    source: override ? "override" : options.pack === undefined ? "defaults" : "pack",
    ...(options.pack === undefined ? {} : { packName: options.pack.name })
  }
}

/** The line the run prints before the first gate. */
export const gateListMessage = (resolved: EpicGateCommands): string => {
  if (resolved.commands.length === 0) {
    return resolved.source === "pack"
      ? `gates: none (pack '${resolved.packName ?? ""}' defines none; set LLM4TS_GATES)`
      : "gates: none (the app defines none of typecheck, lint, test, build; set LLM4TS_GATES)"
  }
  const listed = resolved.commands.map((command) => command.join(" ")).join(" · ")
  return resolved.source === "pack"
    ? `gates: ${listed} (pack ${resolved.packName})`
    : `gates: ${listed}`
}

/** The gate runner lives in `@llm4ts/flow/Gates` (ADR 0027); re-exported for forks and tests. */
export { gatesIn }

/** `LLM4TS_GATE_TIMEOUT` in seconds (default 1200): a gate still running after it is a hang. */
export const gateTimeoutSeconds = (
  environment: Readonly<Record<string, string | undefined>>
): number => Duration.toSeconds(settingValue("LLM4TS_GATE_TIMEOUT", environment))

/** `LLM4TS_GATE_TAIL_CHARS` (default 4000): how much gate output the fix prompt carries. */
export const gateTailChars = (environment: Readonly<Record<string, string | undefined>>): number =>
  settingValue("LLM4TS_GATE_TAIL_CHARS", environment)

/** `LLM4TS_REVIEW_VOTES` (default 1): independent votes of the adversarial lens per round. */
export const reviewVotes = (
  environment: Readonly<Record<string, string | undefined>>
): { readonly votes?: number } => {
  const votes = settingValue("LLM4TS_REVIEW_VOTES", environment)
  return votes !== undefined && votes > 1 ? { votes } : {}
}

/** `LLM4TS_REVIEW_FIXER=separate`: review findings go to a fresh fixer chat, not the implementer's. */
export const reviewFixer = (
  environment: Readonly<Record<string, string | undefined>>
): { readonly fixer?: "separate" } =>
  settingValue("LLM4TS_REVIEW_FIXER", environment) === "separate" ? { fixer: "separate" } : {}

/**
 * `LLM4TS_STALL_REPEATS` (default 5) ends a coder turn that repeats one tool
 * call that many times in a row; `LLM4TS_STALL_MINUTES` (unset: off) ends a
 * turn with no output for that long. ADR 0027 decision 11.
 */
export const stallOptions = (
  environment: Readonly<Record<string, string | undefined>>
): StallOptions => {
  const repeats = settingValue("LLM4TS_STALL_REPEATS", environment)
  const silence = settingValue("LLM4TS_STALL_MINUTES", environment)
  return {
    repeats: repeats >= 2 ? repeats : defaultStallRepeats,
    ...(silence === undefined ? {} : { silence })
  }
}

/** `LLM4TS_SUPERVISOR_SLOW_MINUTES`: when a coder turn is shown to the supervisor (ADR 0065). */
export const slowTurnOption = (
  environment: Readonly<Record<string, string | undefined>>
): { readonly slowTurn?: Duration.Duration } => {
  const minutes = settingValue("LLM4TS_SUPERVISOR_SLOW_MINUTES", environment)
  return minutes > 0 ? { slowTurn: Duration.minutes(minutes) } : {}
}

export const gateRunOptions = (
  environment: Readonly<Record<string, string | undefined>>
): GateRunOptions => ({ timeout: Duration.seconds(gateTimeoutSeconds(environment)) })

/** The gate command that runs the tests, for the one flaky rerun; undefined when none does. */
export const testGateCommand = (
  commands: ReadonlyArray<ReadonlyArray<string>>
): ReadonlyArray<string> | undefined =>
  commands.find((command) =>
    command.some((part, index) => index > 0 && /(?:^|[^a-z])(?:test|vitest|jest)/iu.test(part))
  )

/** The gates less the test command (ADR 0043): a draft defers its tests, not its build. */
export const withoutTestGate = (commands: ReadonlyArray<ReadonlyArray<string>>): SelectedGates => {
  const test = testGateCommand(commands)
  return test === undefined
    ? { commands, note: "test gate: none recognised, every gate kept" }
    : {
        commands: commands.filter((command) => command !== test),
        note: `test gate deferred: ${test.join(" ")}`
      }
}

/** What a policy's `selectGates` keeps, and the line the run prints about it. */
export interface SelectedGates {
  readonly commands: ReadonlyArray<ReadonlyArray<string>>
  readonly note?: string
}

/**
 * How gate output reaches the coder: a capped tail, and the log's path. The
 * epic-stories coders are CLI harnesses that can open a file; an API coder
 * still gets the tail and ignores the path.
 */
export const fixPromptOptions = (
  environment: Readonly<Record<string, string | undefined>>
): FixPromptOptions => ({ tailChars: gateTailChars(environment), showPaths: true })
