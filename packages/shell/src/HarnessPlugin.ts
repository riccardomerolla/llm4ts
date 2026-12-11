// @internal: the plugin files scripts/sync-shell-flows.mjs writes (ADR 0066)
// The swarming-with-llm4ts skill folder is also the plugin every harness with
// a plugin format installs (ADR 0066, third delivery). Claude Code and Codex
// read `.claude-plugin/plugin.json` and `.mcp.json`; Gemini CLI reads
// `gemini-extension.json`, and agy converts the folder from it; pi and
// opencode read `package.json` and the module it names. Every format but
// Claude Code's reads a plugin's skill from `skills/<name>/SKILL.md`, so the
// skill is copied there. Each server entry is the harness row's own, so a
// plugin starts the server `llm4ts setup` writes.
import * as Schema from "effect/Schema"
import {
  harnessTable,
  serverArgs,
  serverCommand,
  serverName,
  skillName,
  type HarnessId,
  type JsonObject
} from "./Harnesses.ts"

/** A file of the plugin, by its path from the skill folder. */
export interface PluginFile {
  readonly path: string
  readonly contents: string
}

/** The plugin's identity, as `.claude-plugin/plugin.json` gives it. */
const PluginManifest = Schema.Struct({
  name: Schema.Literal(skillName),
  description: Schema.String,
  version: Schema.String
})
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PluginManifest))

const generated =
  "Written by scripts/sync-shell-flows.mjs from packages/shell/src/HarnessPlugin.ts."

const json = (value: JsonObject): string => `${JSON.stringify(value, undefined, 2)}\n`

const entryOf = (id: HarnessId): string =>
  JSON.stringify(harnessTable[id].entry(serverCommand, serverArgs))

/** The skill's `description:` line, which opencode is handed with the skill. */
const descriptionOf = (skill: string): string =>
  /^description:\s*(.*)$/mu.exec(/^---\n([\s\S]*?)\n---\n/u.exec(skill)?.[1] ?? "")?.[1] ?? ""

const piModule = [
  `// ${generated}`,
  "// pi loads it from the package: the llm4ts MCP server, as `llm4ts setup pi` writes it.",
  "export default function llm4ts(pi) {",
  `  pi.registerMcpServer(${JSON.stringify(serverName)}, ${entryOf("pi")})`,
  "}",
  ""
].join("\n")

const opencodeModule = (skill: string): string =>
  [
    `// ${generated}`,
    "// opencode loads it from the package: the llm4ts MCP server, as `llm4ts setup opencode`",
    "// writes it, unless a server of that name is configured already, and the skill.",
    'import { readFileSync } from "node:fs"',
    'import { fileURLToPath } from "node:url"',
    "",
    `const skill = fileURLToPath(new URL(${JSON.stringify(`./skills/${skillName}/SKILL.md`)}, import.meta.url))`,
    "",
    "export default {",
    `  id: ${JSON.stringify(skillName)},`,
    "  async setup(ctx) {",
    "    await ctx.mcp.transform((servers) => {",
    `      if (servers.get(${JSON.stringify(serverName)}) === undefined) {`,
    `        servers.set(${JSON.stringify(serverName)}, ${entryOf("opencode")})`,
    "      }",
    "    })",
    '    const content = readFileSync(skill, "utf8").replace(/^---\\n[\\s\\S]*?\\n---\\n/, "")',
    "    await ctx.skill.transform((skills) => {",
    "      skills.add({",
    `        id: ${JSON.stringify(skillName)},`,
    `        name: ${JSON.stringify(skillName)},`,
    `        description: ${JSON.stringify(descriptionOf(skill))},`,
    "        path: skill,",
    "        content",
    "      })",
    "    })",
    "  }",
    "}",
    ""
  ].join("\n")

/**
 * The files the plugin needs beside the skill, `README.md` and
 * `.claude-plugin/plugin.json`, from that manifest and the skill's text.
 */
export const harnessPluginFiles = (manifest: string, skill: string): ReadonlyArray<PluginFile> => {
  const { description, version } = decodeManifest(manifest)
  return [
    {
      path: ".mcp.json",
      contents: json({
        mcpServers: { [serverName]: harnessTable.claude.entry(serverCommand, serverArgs) }
      })
    },
    {
      path: "gemini-extension.json",
      contents: json({
        name: skillName,
        version,
        description,
        mcpServers: { [serverName]: harnessTable.gemini.entry(serverCommand, serverArgs) }
      })
    },
    {
      path: "package.json",
      contents: json({
        name: `@llm4ts/${skillName}`,
        version,
        description,
        private: true,
        type: "module",
        keywords: ["pi-package"],
        exports: { ".": "./opencode.js" },
        pi: { extensions: ["./pi.js"], skills: ["./skills"] }
      })
    },
    { path: "pi.js", contents: piModule },
    { path: "opencode.js", contents: opencodeModule(skill) },
    { path: `skills/${skillName}/SKILL.md`, contents: skill }
  ]
}
