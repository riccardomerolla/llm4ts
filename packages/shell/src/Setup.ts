// @internal: `llm4ts setup`, for Cli
// `llm4ts setup <harness>` (ADR 0066 decision 12): writes the llm4ts MCP
// server entry where the harness reads its user servers, and copies the
// swarming-with-llm4ts skill to where it reads skills. It plans first and
// prints the plan; `--print` stops there. Running it again changes nothing.
// An entry or skill it did not write (no hash of it in its own record) is
// left alone unless `--force`. A file with comments is never rewritten
// whole: the entry is added beside the rest, or the plan says what to add
// by hand. A harness with the swarming-with-llm4ts plugin installed gets
// neither: the plugin supplies both, and one setup wrote earlier is named
// for a person to remove.
import { randomUUID } from "node:crypto"
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Argument, Command, Flag } from "effect/cli"
import { PersistenceError } from "@llm4ts/flow/FlowError"
import type { PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { nodePlainFileStore } from "@llm4ts/runner/NodePlainFileStore"
import { contentHash } from "./ConfigTrust.ts"
import {
  harnessFor,
  harnessIds,
  serverArgs,
  serverCommand,
  serverName,
  skillName,
  type HarnessRow,
  type Json,
  type JsonObject
} from "./Harnesses.ts"
import { ShellUsageError } from "./ShellErrors.ts"

type Environment = Readonly<Record<string, string | undefined>>

export interface SetupRequest {
  readonly harness: string
  /** Show the plan and write nothing. */
  readonly print: boolean
  /** Replace an entry or a skill setup did not write. */
  readonly force: boolean
  /** Repositories the server serves; none means `~/.config/llm4ts/mcp.json`'s. */
  readonly repos: ReadonlyArray<string>
}

export interface SetupDeps {
  readonly files: PlainFileStoreShape
  readonly environment: Environment
  readonly cwd: string
  /** The skill as this llm4ts ships it. */
  readonly skill: Effect.Effect<string, PersistenceError>
  /** Writes a file whole, keeping the mode of the file it replaces (`nodeSetupWrite`). */
  readonly write: (
    path: string,
    contents: string,
    mode: number
  ) => Effect.Effect<void, PersistenceError>
}

/**
 * What setup does to one place: add what is not there, update what it wrote
 * before, leave what is the same, replace another's under `--force`, refuse
 * another's without it, leave a file it cannot safely edit to a person, or
 * leave it to the harness's swarming-with-llm4ts plugin, which supplies it.
 */
export type StepStatus =
  "add" | "update" | "unchanged" | "replace" | "refused" | "manual" | "plugin"

export interface SetupStep {
  readonly what: "server" | "skill"
  readonly path: string
  /** Where in the file: `mcpServers.llm4ts`; empty for the skill. */
  readonly at: string
  readonly status: StepStatus
  /** What goes there: the entry as the file spells it, or the skill. */
  readonly snippet: string
  /** Why it is refused or left by hand. */
  readonly reason?: string
  /** The whole file after the step, when setup writes it. */
  readonly next?: string
  /** The hash setup records for what it wrote there. */
  readonly hash: string
}

export interface SetupPlan {
  readonly harness: HarnessRow
  readonly id: string
  /** The harness's record of the swarming-with-llm4ts plugin, when it has it installed. */
  readonly plugin?: string
  readonly steps: ReadonlyArray<SetupStep>
  readonly notes: ReadonlyArray<string>
  readonly recordPath: string
  readonly record: Readonly<Record<string, string>>
}

const set = (environment: Environment, name: string): string | undefined => {
  const value = environment[name]
  return value === undefined || value.length === 0 ? undefined : value
}

const homeOf = (environment: Environment): string => set(environment, "HOME") ?? homedir()

/** What setup wrote and where: `${XDG_STATE_HOME:-~/.local/state}/llm4ts/setup.json`. */
export const setupRecordPath = (environment: Environment): string =>
  join(
    set(environment, "XDG_STATE_HOME") ?? join(homeOf(environment), ".local", "state"),
    "llm4ts",
    "setup.json"
  )

const SetupRecord = Schema.Record(Schema.String, Schema.String)
const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(SetupRecord))

/** The operator's own repository list, which `llm4ts mcp` reads with no `--repo`. */
const mcpConfigPath = (environment: Environment): string =>
  join(
    set(environment, "XDG_CONFIG_HOME") ?? join(homeOf(environment), ".config"),
    "llm4ts",
    "mcp.json"
  )

// ---- JSON with comments ------------------------------------------------------

/**
 * The text with its comments blanked and its trailing commas dropped, so
 * `JSON.parse` reads what a harness's lenient loader reads. Offsets are kept.
 */
export const strictJson = (text: string): string => {
  let out = ""
  let index = 0
  let inString = false
  while (index < text.length) {
    const char = text[index] ?? ""
    const next = text[index + 1] ?? ""
    if (inString) {
      out += char
      if (char === "\\") {
        out += next
        index += 2
        continue
      }
      if (char === '"') inString = false
      index += 1
    } else if (char === '"') {
      inString = true
      out += char
      index += 1
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") {
        out += " "
        index += 1
      }
    } else if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2)
      const stop = end === -1 ? text.length : end + 2
      out += text.slice(index, stop).replace(/[^\n]/gu, " ")
      index = stop
    } else {
      out += char
      index += 1
    }
  }
  return out.replace(/,(\s*[}\]])/gu, " $1")
}

type Parsed =
  | { readonly _tag: "Json"; readonly value: JsonObject }
  | { readonly _tag: "Lenient"; readonly value: JsonObject }
  | { readonly _tag: "Unreadable"; readonly reason: string }

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseJson = (text: string): unknown => JSON.parse(text)

const parseConfig = (text: string | undefined): Parsed => {
  if (text === undefined || text.trim().length === 0) return { _tag: "Json", value: {} }
  try {
    const value = parseJson(text)
    return isObject(value)
      ? { _tag: "Json", value }
      : { _tag: "Unreadable", reason: "it is not a JSON object" }
  } catch {
    try {
      const value = parseJson(strictJson(text))
      return isObject(value)
        ? { _tag: "Lenient", value }
        : { _tag: "Unreadable", reason: "it is not a JSON object" }
    } catch (error) {
      return {
        _tag: "Unreadable",
        reason: `it does not parse: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  }
}

const childOf = (value: Json | undefined, key: string): Json | undefined =>
  isObject(value) ? value[key] : undefined

const nested = (keys: ReadonlyArray<string>, leaf: Json): Json =>
  keys.reduceRight<Json>((inner, key) => ({ [key]: inner }), leaf)

const withPath = (root: JsonObject, keys: ReadonlyArray<string>, leaf: Json): JsonObject => {
  const [key, ...rest] = keys
  if (key === undefined) return root
  const inner = root[key]
  return {
    ...root,
    [key]: rest.length === 0 ? leaf : withPath(isObject(inner) ? inner : {}, rest, leaf)
  }
}

const canonical = (value: Json): string => JSON.stringify(value)

/** Where the root object of a lenient file opens, past leading comments. */
const rootOpening = (text: string): number => strictJson(text).indexOf("{")

/** The root's first member is on a line of its own after `{`; empty roots take no comma. */
const insertMember = (text: string, keys: ReadonlyArray<string>, leaf: Json, empty: boolean) => {
  const opening = rootOpening(text)
  const [first, ...rest] = keys
  if (opening === -1 || first === undefined) return undefined
  const body = JSON.stringify(nested(rest, leaf), undefined, 2).replace(/\n/gu, "\n  ")
  const member = `\n  ${JSON.stringify(first)}: ${body}${empty ? "\n" : ","}`
  return `${text.slice(0, opening + 1)}${member}${text.slice(opening + 1)}`
}

// ---- TOML ----------------------------------------------------------------------

const tomlValue = (value: Json): string =>
  typeof value === "string"
    ? JSON.stringify(value)
    : typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : Array.isArray(value)
        ? `[${value.map(tomlValue).join(", ")}]`
        : isObject(value)
          ? `{ ${Object.entries(value)
              .map(([key, inner]) => `${key} = ${tomlValue(inner)}`)
              .join(", ")} }`
          : '""'

const tomlBlock = (keys: ReadonlyArray<string>, entry: JsonObject): string =>
  [
    `[${[...keys, serverName].join(".")}]`,
    ...Object.entries(entry).map(([key, value]) => `${key} = ${tomlValue(value)}`)
  ].join("\n")

interface TomlFound {
  readonly start: number
  readonly end: number
  readonly block: string
}

/** The server's table, `[mcp_servers.llm4ts]` and its sub-tables, by line. */
const tomlTable = (lines: ReadonlyArray<string>, keys: ReadonlyArray<string>) => {
  const header = [...keys, serverName].join(".")
  const isHeader = (line: string) => line.replace(/\s/gu, "").replace(/"/gu, "") === `[${header}]`
  const start = lines.findIndex(isHeader)
  if (start === -1) return undefined
  let end = start + 1
  while (end < lines.length) {
    const line = (lines[end] ?? "").trim()
    if (line.startsWith("[") && !line.replace(/"/gu, "").startsWith(`[${header}.`)) break
    end += 1
  }
  while (end > start + 1 && (lines[end - 1] ?? "").trim().length === 0) end -= 1
  return { start, end, block: lines.slice(start, end).join("\n") } satisfies TomlFound
}

/** The server named some other way: a dotted key or an inline table. */
const tomlNamedElsewhere = (text: string, keys: ReadonlyArray<string>): boolean => {
  const dotted = new RegExp(`^\\s*${[...keys, serverName].join("\\s*\\.\\s*")}\\s*[.=]`, "mu")
  const inTable = new RegExp(`^\\s*\\[\\s*${keys.join("\\s*\\.\\s*")}\\s*\\]\\s*$`, "mu")
  const member = new RegExp(`^\\s*"?${serverName}"?\\s*=`, "mu")
  return dotted.test(text) || (inTable.test(text) && member.test(text))
}

// ---- The plan ------------------------------------------------------------------

/**
 * With the plugin installed, setup adds nothing; one already there is a
 * second server or skill beside the plugin's, for a person to remove.
 */
const decide = (
  current: string | undefined,
  desired: string,
  recorded: string | undefined,
  force: boolean,
  plugin: string | undefined
): { readonly status: StepStatus; readonly reason?: string } => {
  if (plugin !== undefined) {
    return current === undefined
      ? { status: "plugin", reason: `the ${skillName} plugin supplies it (${plugin})` }
      : {
          status: "manual",
          reason: `the ${skillName} plugin supplies it too (${plugin}): remove this one, so that the plugin's is the only one`
        }
  }
  if (current === undefined) return { status: "add" }
  if (current === desired) return { status: "unchanged" }
  if (recorded !== undefined && contentHash(current) === recorded) return { status: "update" }
  return force
    ? { status: "replace" }
    : { status: "refused", reason: "llm4ts setup did not write what is there; --force replaces it" }
}

const serverStep = (
  harness: HarnessRow,
  deps: SetupDeps,
  entry: JsonObject,
  record: Readonly<Record<string, string>>,
  force: boolean,
  plugin: string | undefined
) =>
  Effect.gen(function* () {
    const candidates = harness.mcpFiles(deps.environment)
    let path = candidates[0] ?? ""
    let text: string | undefined
    for (const candidate of candidates) {
      const found = yield* deps.files.read(candidate)
      if (found !== undefined) {
        path = candidate
        text = found
        break
      }
    }
    const at = [...harness.serversAt, serverName].join(".")
    const key = `${path}#${at}`
    if (harness.format === "toml") {
      const desired = tomlBlock(harness.serversAt, entry)
      const lines = (text ?? "").split("\n")
      const found = tomlTable(lines, harness.serversAt)
      const hash = contentHash(desired)
      if (
        found === undefined &&
        text !== undefined &&
        tomlNamedElsewhere(text, harness.serversAt)
      ) {
        return {
          what: "server",
          path,
          at,
          ...(plugin === undefined
            ? {
                status: "manual",
                reason: `${at} is set another way in this file; replace it with this table by hand`
              }
            : decide(text, desired, undefined, force, plugin)),
          snippet: desired,
          hash
        } satisfies SetupStep
      }
      const decided = decide(found?.block, desired, record[key], force, plugin)
      const before = (text ?? "").replace(/\s*$/u, "")
      const next =
        found === undefined
          ? `${before}${before.length === 0 ? "" : "\n\n"}${desired}\n`
          : `${[...lines.slice(0, found.start), desired, ...lines.slice(found.end)].join("\n")}`
      return {
        what: "server",
        path,
        at,
        ...decided,
        snippet: desired,
        hash,
        ...(decided.status === "add" || decided.status === "update" || decided.status === "replace"
          ? { next }
          : {})
      } satisfies SetupStep
    }
    const snippet = JSON.stringify({ [serverName]: entry }, undefined, 2)
    const desired = canonical(entry)
    const hash = contentHash(desired)
    const parsed = parseConfig(text)
    if (parsed._tag === "Unreadable") {
      return {
        what: "server",
        path,
        at,
        ...(plugin === undefined
          ? { status: "manual", reason: `setup cannot edit it: ${parsed.reason}` }
          : decide(undefined, desired, undefined, force, plugin)),
        snippet,
        hash
      } satisfies SetupStep
    }
    const current = harness.serversAt.reduce<Json | undefined>(
      (value, part) => childOf(value, part),
      parsed.value
    )
    const existing = childOf(current, serverName)
    const decided = decide(
      existing === undefined ? undefined : canonical(existing),
      desired,
      record[key],
      force,
      plugin
    )
    const writes =
      decided.status === "add" || decided.status === "update" || decided.status === "replace"
    if (!writes) return { what: "server", path, at, ...decided, snippet, hash } satisfies SetupStep
    if (parsed._tag === "Json") {
      const next = `${JSON.stringify(withPath(parsed.value, [...harness.serversAt, serverName], entry), undefined, 2)}\n`
      return { what: "server", path, at, ...decided, snippet, hash, next } satisfies SetupStep
    }
    // A file with comments keeps every byte: only a new top-level key is added.
    const [root] = harness.serversAt
    const inserted =
      root === undefined || parsed.value[root] !== undefined || text === undefined
        ? undefined
        : insertMember(
            text,
            harness.serversAt,
            { [serverName]: entry },
            Object.keys(parsed.value).length === 0
          )
    return inserted === undefined
      ? ({
          what: "server",
          path,
          at,
          status: "manual",
          snippet,
          reason: `the file has comments, so setup does not rewrite it; add this under ${harness.serversAt.join(".")} by hand`,
          hash
        } satisfies SetupStep)
      : ({
          what: "server",
          path,
          at,
          ...decided,
          snippet,
          hash,
          next: inserted
        } satisfies SetupStep)
  })

const skillStep = (
  harness: HarnessRow,
  deps: SetupDeps,
  skill: string,
  record: Readonly<Record<string, string>>,
  force: boolean,
  plugin: string | undefined
) =>
  Effect.gen(function* () {
    const path = join(harness.skillsDir(deps.environment), skillName, "SKILL.md")
    const current = yield* deps.files.read(path)
    const decided = decide(current, skill, record[path], force, plugin)
    return {
      what: "skill",
      path,
      at: "",
      ...decided,
      snippet: skill,
      hash: contentHash(skill),
      ...(decided.status === "add" || decided.status === "update" || decided.status === "replace"
        ? { next: skill }
        : {})
    } satisfies SetupStep
  })

/** The first record that shows the harness has the swarming-with-llm4ts plugin installed. */
const pluginRecord = (harness: HarnessRow, deps: SetupDeps) =>
  Effect.gen(function* () {
    for (const path of harness.plugin.records(deps.environment)) {
      const text = yield* deps.files.read(path)
      if (text !== undefined && harness.plugin.installed(text)) return path
    }
    return undefined
  })

/** What `llm4ts setup` would do; it reads, and writes nothing. */
export const planSetup = (
  request: SetupRequest,
  deps: SetupDeps
): Effect.Effect<SetupPlan, ShellUsageError | PersistenceError> =>
  Effect.gen(function* () {
    const harness = harnessFor(request.harness)
    if (harness === undefined) {
      return yield* new ShellUsageError({
        message: `unknown harness '${request.harness}'; expected ${harnessIds.join("|")}`
      })
    }
    const recordPath = setupRecordPath(deps.environment)
    const record = Option.getOrElse(
      decodeRecord((yield* deps.files.read(recordPath)) ?? "{}"),
      (): Readonly<Record<string, string>> => ({})
    )
    const repos = request.repos.map((repo) => resolve(deps.cwd, repo))
    const args = [...serverArgs, ...repos.flatMap((repo) => ["--repo", repo])]
    const entry = harness.entry(serverCommand, args)
    const skill = yield* deps.skill
    const plugin = yield* pluginRecord(harness, deps)
    const steps = [
      yield* serverStep(harness, deps, entry, record, request.force, plugin),
      yield* skillStep(harness, deps, skill, record, request.force, plugin)
    ]
    const notes: Array<string> = []
    const mcpConfig = mcpConfigPath(deps.environment)
    const unserved = (yield* deps.files.read(mcpConfig)) === undefined
    if (plugin !== undefined && repos.length > 0) {
      notes.push(
        `the plugin's server does not take --repo; it serves the repositories in ${mcpConfig}`
      )
    }
    if (unserved && (repos.length === 0 || plugin !== undefined)) {
      notes.push(
        plugin === undefined
          ? `llm4ts mcp serves the repositories in ${mcpConfig}, which does not exist: run setup with --repo <path>, or write that file`
          : `llm4ts mcp serves the repositories in ${mcpConfig}, which does not exist: write it, e.g. {"repos": [{"id": "app", "path": "/path/to/app"}]}`
      )
    }
    if (harness.note !== undefined) notes.push(harness.note)
    return {
      harness,
      id: request.harness,
      ...(plugin === undefined ? {} : { plugin }),
      steps,
      notes,
      recordPath,
      record
    }
  })

const writes = (step: SetupStep): step is SetupStep & { readonly next: string } =>
  step.next !== undefined

/** The plan as a person reads it: what goes where, and why a step will not. */
export const describePlan = (plan: SetupPlan, printing: boolean): string => {
  const width = Math.max(...plan.steps.map((step) => step.status.length))
  const lines = [
    `llm4ts setup ${plan.id} (${plan.harness.name})${printing ? ": --print, nothing is written" : ""}`,
    ...plan.steps.map((step) =>
      [
        `  ${step.status.padEnd(width)}  ${step.what} ${step.path}${step.at.length === 0 ? "" : ` (${step.at})`}`,
        ...(step.reason === undefined ? [] : [`  ${" ".repeat(width)}  ${step.reason}`])
      ].join("\n")
    )
  ]
  const server = plan.steps.find((step) => step.what === "server")
  if (
    server !== undefined &&
    plan.plugin === undefined &&
    (printing || server.status === "manual" || server.status === "refused")
  ) {
    lines.push("", "the server entry:", server.snippet)
  }
  for (const note of plan.notes) lines.push(`note: ${note}`)
  return lines.join("\n")
}

/** Applies the plan's writes and records their hashes; the exit code is 1 when a step was left undone. */
export const applySetup = (
  plan: SetupPlan,
  deps: SetupDeps
): Effect.Effect<number, PersistenceError> =>
  Effect.gen(function* () {
    const written = plan.steps.filter(writes)
    for (const step of written) {
      yield* deps.write(step.path, step.next, step.what === "server" ? 0o600 : 0o644)
    }
    if (written.length > 0) {
      const record = { ...plan.record }
      for (const step of written) {
        record[step.what === "server" ? `${step.path}#${step.at}` : step.path] = step.hash
      }
      yield* deps.write(plan.recordPath, `${JSON.stringify(record, undefined, 2)}\n`, 0o600)
    }
    return plan.steps.some((step) => step.status === "refused" || step.status === "manual") ? 1 : 0
  })

export const setupUsage =
  "usage: llm4ts setup <harness> [--print] [--force] [--repo <path>]…\n" +
  `harnesses: ${harnessIds.join(", ")}`

/** Plans, prints the plan, and unless `--print` writes it; answers the exit code. */
export const runSetup = (
  request: SetupRequest,
  deps: SetupDeps,
  log: (line: string) => Effect.Effect<void>
): Effect.Effect<number, ShellUsageError | PersistenceError> =>
  Effect.gen(function* () {
    const plan = yield* planSetup(request, deps)
    yield* log(describePlan(plan, request.print))
    const undone = plan.steps.some((step) => step.status === "refused" || step.status === "manual")
    if (request.print) return undone ? 1 : 0
    return yield* applySetup(plan, deps)
  })

// ---- Node ----------------------------------------------------------------------

/** The skill shipped beside the shell's flows (`scripts/sync-shell-flows.mjs` copies it). */
const shippedSkillPath = (): string =>
  fileURLToPath(new URL(`../skills/${skillName}/SKILL.md`, import.meta.url))

/**
 * Writes a file through a temporary in its folder, created with the mode of
 * the file it replaces (or `mode` for a new one), so a config file that only
 * its owner reads never becomes readable by others, even for a moment.
 */
export const nodeSetupWrite = (
  path: string,
  contents: string,
  mode: number
): Effect.Effect<void, PersistenceError> =>
  Effect.tryPromise({
    try: async () => {
      const kept = await stat(path).then(
        (found) => found.mode & 0o777,
        () => undefined
      )
      await mkdir(dirname(path), { recursive: true })
      const temporary = join(dirname(path), `.${randomUUID()}.llm4ts-tmp`)
      try {
        await writeFile(temporary, contents, { encoding: "utf8", mode: kept ?? mode })
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
    },
    catch: (cause) =>
      PersistenceError.make({
        message: `failed to write ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause
      })
  })

const nodeSetupDeps = (): SetupDeps => ({
  files: nodePlainFileStore,
  environment: process.env,
  cwd: process.cwd(),
  skill: Effect.flatMap(nodePlainFileStore.read(shippedSkillPath()), (text) =>
    text === undefined
      ? Effect.fail(
          PersistenceError.make({
            message: `this llm4ts ships no ${skillName} skill at ${shippedSkillPath()}; run \`pnpm build\` in a checkout`
          })
        )
      : Effect.succeed(text)
  ),
  write: nodeSetupWrite
})

export const setupCommand = Command.make(
  "setup",
  {
    harness: Argument.String("harness").pipe(
      Argument.withDescription(`The coding harness: ${harnessIds.join(", ")}`)
    ),
    print: Flag.Boolean("print").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Show what would be written, and write nothing")
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Replace an entry or a skill that llm4ts setup did not write")
    ),
    repo: Flag.String("repo").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "A repository the MCP server serves, repeatable (default: those in ~/.config/llm4ts/mcp.json)"
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const code = yield* runSetup(
        { harness: config.harness, print: config.print, force: config.force, repos: config.repo },
        nodeSetupDeps(),
        (line) => Console.log(line)
      )
      yield* Effect.sync(() => {
        process.exitCode = code
      })
    })
).pipe(
  Command.withDescription(
    "Give a coding harness (Claude Code, Codex, agy, pi, opencode, Gemini CLI) the llm4ts MCP server and the swarming-with-llm4ts skill (ADR 0066)"
  )
)
