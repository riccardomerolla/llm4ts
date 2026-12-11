// @internal: the harness table `llm4ts setup` reads (ADR 0066 decision 12)
// One row per outer coding harness `llm4ts setup` can install into: where it
// reads its user MCP servers, the shape of a server entry there, and where it
// reads user skills. Every row was checked on a machine with that harness
// installed or in its vendor's current docs (`verified`); a harness that
// could not be checked has no row.
import { homedir } from "node:os"
import { join } from "node:path"

type Environment = Readonly<Record<string, string | undefined>>

/** The server's name in every harness, and the skill's folder name. */
export const serverName = "llm4ts"
export const skillName = "swarming-with-llm4ts"

/** What starts the server, as setup and every plugin write it; setup adds a `--repo` per repository. */
export const serverCommand = "llm4ts"
export const serverArgs: ReadonlyArray<string> = ["mcp", "--stdio", "--allow-run"]

/** A JSON value, as a server entry is made of. */
export type Json =
  string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json }

export type JsonObject = { readonly [key: string]: Json }

export interface HarnessRow {
  /** The name a person knows the harness by. */
  readonly name: string
  /**
   * The file its user MCP servers live in. With several, the first that
   * exists is edited, else the first is created.
   */
  readonly mcpFiles: (environment: Environment) => ReadonlyArray<string>
  /** JSON (comments allowed, as the harness's own loader allows them) or TOML. */
  readonly format: "json" | "toml"
  /** The keys from the file's root to the table of servers; the server's name comes after. */
  readonly serversAt: ReadonlyArray<string>
  /** The entry that starts `command args…` over stdio. */
  readonly entry: (command: string, args: ReadonlyArray<string>) => JsonObject
  /** The folder it reads user skills from: one `<name>/SKILL.md` per skill. */
  readonly skillsDir: (environment: Environment) => string
  /** What setup tells a person about this harness after writing. */
  readonly note?: string
  /** How this row was checked, and when. */
  readonly verified: string
}

const set = (environment: Environment, name: string): string | undefined => {
  const value = environment[name]
  return value === undefined || value.length === 0 ? undefined : value
}

const home = (environment: Environment): string => set(environment, "HOME") ?? homedir()

const claudeDir = (environment: Environment): string =>
  set(environment, "CLAUDE_CONFIG_DIR") ?? join(home(environment), ".claude")
const codexDir = (environment: Environment): string =>
  set(environment, "CODEX_HOME") ?? join(home(environment), ".codex")
const piDir = (environment: Environment): string =>
  set(environment, "PI_CODING_AGENT_DIR") ?? join(home(environment), ".pi", "agent")
const opencodeDir = (environment: Environment): string =>
  join(set(environment, "XDG_CONFIG_HOME") ?? join(home(environment), ".config"), "opencode")
const geminiDir = (environment: Environment): string => join(home(environment), ".gemini")

const stdio = (command: string, args: ReadonlyArray<string>): JsonObject => ({ command, args })

export const harnessTable = {
  claude: {
    name: "Claude Code",
    // With CLAUDE_CONFIG_DIR set, both the state file and the skills move there.
    mcpFiles: (environment) => [
      set(environment, "CLAUDE_CONFIG_DIR") === undefined
        ? join(home(environment), ".claude.json")
        : join(claudeDir(environment), ".claude.json")
    ],
    format: "json",
    serversAt: ["mcpServers"],
    entry: (command, args) => ({ type: "stdio", command, args, env: {} }),
    skillsDir: (environment) => join(claudeDir(environment), "skills"),
    note: "Claude Code rewrites ~/.claude.json while it runs: start a new session to load the server",
    verified:
      "Claude Code 2.1.337, 2026-12-11: `claude mcp add --scope user` in a scratch HOME writes this entry and `claude mcp get` reads setup's back; skills in ~/.claude/skills per its docs"
  },
  codex: {
    name: "Codex CLI",
    mcpFiles: (environment) => [join(codexDir(environment), "config.toml")],
    format: "toml",
    serversAt: ["mcp_servers"],
    entry: stdio,
    skillsDir: (environment) => join(codexDir(environment), "skills"),
    verified:
      "codex-cli 0.160.1, 2026-12-11: `codex mcp add` in a scratch HOME writes this table and `codex mcp list` shows setup's enabled; skills in $CODEX_HOME/skills per its docs"
  },
  agy: {
    name: "Antigravity CLI (agy)",
    mcpFiles: (environment) => [join(geminiDir(environment), "config", "mcp_config.json")],
    format: "json",
    serversAt: ["mcpServers"],
    entry: (command, args) => ({ command, args, disabled: false }),
    skillsDir: (environment) => join(geminiDir(environment), "config", "skills"),
    verified:
      "agy 1.5.29, 2026-12-11: `agy mcp add` in a scratch HOME writes this entry and `agy mcp list` shows setup's enabled; the skills folder is from its docs and binary, not seen loading (that needs a sign-in)"
  },
  pi: {
    name: "pi",
    mcpFiles: (environment) => [join(piDir(environment), "mcp.json")],
    format: "json",
    serversAt: ["mcpServers"],
    // Direct exposure: the tools are called by name, not through pi's code mode.
    entry: (command, args) => ({ command, args, exposure: "direct" }),
    skillsDir: (environment) => join(piDir(environment), "skills"),
    verified:
      "pi 1.6.0, 2026-12-11: `pi mcp add --exposure direct` in a scratch HOME writes this entry and `pi mcp list` connects to setup's; skills in $PI_CODING_AGENT_DIR/skills per its docs"
  },
  opencode: {
    name: "opencode",
    // opencode edits opencode.json when it exists or when neither does.
    mcpFiles: (environment) => [
      join(opencodeDir(environment), "opencode.json"),
      join(opencodeDir(environment), "opencode.jsonc")
    ],
    format: "json",
    serversAt: ["mcp", "servers"],
    entry: (command, args) => ({ type: "local", command: [command, ...args] }),
    skillsDir: (environment) => join(opencodeDir(environment), "skills"),
    verified:
      "opencode 2.0.16, 2026-12-11: `opencode mcp add --global` in a scratch HOME writes this entry, in opencode.json unless only opencode.jsonc exists, and `opencode debug config` reads setup's; `opencode mcp list` answers no servers even for its own add's entry; skills in ~/.config/opencode/skills per its docs"
  },
  gemini: {
    name: "Gemini CLI",
    mcpFiles: (environment) => [join(geminiDir(environment), "settings.json")],
    format: "json",
    serversAt: ["mcpServers"],
    entry: stdio,
    skillsDir: (environment) => join(geminiDir(environment), "skills"),
    note: "Gemini CLI starts user MCP servers only in a folder you trust",
    verified:
      "Gemini CLI 0.65.0, 2026-12-11: `gemini mcp add --scope user` in a scratch HOME writes this entry and `gemini mcp list` shows setup's; skills in ~/.gemini/skills per its docs"
  }
} as const satisfies Record<string, HarnessRow>

export type HarnessId = keyof typeof harnessTable

export const harnessIds: ReadonlyArray<HarnessId> = Object.freeze(
  Object.keys(harnessTable).filter((id): id is HarnessId => id in harnessTable)
)

export const harnessFor = (id: string): HarnessRow | undefined => {
  const known = harnessIds.find((candidate) => candidate === id)
  return known === undefined ? undefined : harnessTable[known]
}
