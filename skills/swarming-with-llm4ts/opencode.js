// Written by scripts/sync-shell-flows.mjs from packages/shell/src/HarnessPlugin.ts.
// opencode loads it from the package: the llm4ts MCP server, as `llm4ts setup opencode`
// writes it, unless a server of that name is configured already, and the skill.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const skill = fileURLToPath(new URL("./skills/swarming-with-llm4ts/SKILL.md", import.meta.url))

export default {
  id: "swarming-with-llm4ts",
  async setup(ctx) {
    await ctx.mcp.transform((servers) => {
      if (servers.get("llm4ts") === undefined) {
        servers.set("llm4ts", {"type":"local","command":["llm4ts","mcp","--stdio","--allow-run"]})
      }
    })
    const content = readFileSync(skill, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "")
    await ctx.skill.transform((skills) => {
      skills.add({
        id: "swarming-with-llm4ts",
        name: "swarming-with-llm4ts",
        description: "Use when splitting coding work into small tasks to run in parallel through llm4ts units (code, fix, review, explore), one verified run per typed brief, over the llm4ts MCP tools or `llm4ts unit`.",
        path: skill,
        content
      })
    })
  }
}
