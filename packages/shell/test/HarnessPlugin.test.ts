import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeMemoryPlainFileStore } from "@llm4ts/flow/Persistence"
import { harnessPluginFiles } from "@llm4ts/shell/HarnessPlugin"
import { planSetup } from "@llm4ts/shell/Setup"

/**
 * The swarming-with-llm4ts skill folder is the plugin every harness with a
 * plugin format installs (ADR 0066). Its generated files are committed, so
 * they are pinned here to what scripts/sync-shell-flows.mjs writes, and the
 * server each one starts to the entry `llm4ts setup` writes.
 */
const pluginDir = fileURLToPath(new URL("../../../skills/swarming-with-llm4ts/", import.meta.url))
const read = (path: string): string => readFileSync(`${pluginDir}${path}`, "utf8")
const files = harnessPluginFiles(read(".claude-plugin/plugin.json"), read("SKILL.md"))
const generated = (path: string): string => files.find((file) => file.path === path)?.contents ?? ""

/** The server entry `llm4ts setup <harness>` writes, with no `--repo`. */
const setupEntry = (harness: string) =>
  Effect.gen(function* () {
    const memory = yield* makeMemoryPlainFileStore()
    const plan = yield* planSetup(
      { harness, print: true, force: false, repos: [] },
      {
        files: memory.store,
        environment: { HOME: "/home/u" },
        cwd: "/work",
        skill: Effect.succeed("---\nname: swarming-with-llm4ts\n---\n"),
        write: () => Effect.void
      }
    )
    return plan.steps.find((step) => step.what === "server")?.snippet ?? ""
  })

const at = (text: string, keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>(
    (inner, key) =>
      typeof inner === "object" && inner !== null && key in inner
        ? Object.entries(inner).find(([name]) => name === key)?.[1]
        : undefined,
    JSON.parse(text)
  )

/** The `llm4ts` entry in a setup snippet, `{ "llm4ts": {…} }`. */
const llm4tsOf = (snippet: string): unknown => at(snippet, ["llm4ts"])

describe("the swarming-with-llm4ts plugin", () => {
  it("is what scripts/sync-shell-flows.mjs writes", () => {
    assert.isNotEmpty(files)
    for (const file of files) {
      assert.strictEqual(
        read(file.path),
        file.contents,
        `skills/swarming-with-llm4ts/${file.path} is stale: run \`node --experimental-strip-types scripts/sync-shell-flows.mjs\``
      )
    }
    assert.strictEqual(read("skills/swarming-with-llm4ts/SKILL.md"), read("SKILL.md"))
  })

  it.effect("starts, in each harness, the server llm4ts setup writes there", () =>
    Effect.gen(function* () {
      const server = ["mcpServers", "llm4ts"]
      const claude = at(generated(".mcp.json"), server)
      const gemini = at(generated("gemini-extension.json"), server)
      // Claude Code reads .mcp.json, Gemini CLI its extension, as setup writes them.
      assert.deepStrictEqual(claude, llm4tsOf(yield* setupEntry("claude")))
      assert.deepStrictEqual(gemini, llm4tsOf(yield* setupEntry("gemini")))
      // pi and opencode register setup's entry from code.
      for (const harness of ["pi", "opencode"]) {
        const module = generated(`${harness}.js`)
        assert.include(module, JSON.stringify(llm4tsOf(yield* setupEntry(harness))), harness)
      }
      // Codex reads .mcp.json too, the same command as setup's TOML table.
      const codex = yield* setupEntry("codex")
      const command = at(generated(".mcp.json"), [...server, "command"])
      const args = at(generated(".mcp.json"), [...server, "args"])
      assert.include(codex, `command = ${JSON.stringify(command)}`)
      assert.include(codex, `args = ${JSON.stringify(args).replaceAll(",", ", ")}`)
      // agy converts the Gemini extension; setup adds only `disabled: false`.
      const agy = llm4tsOf(yield* setupEntry("agy"))
      assert.deepStrictEqual(agy, { command, args, disabled: false })
      assert.deepStrictEqual(gemini, { command, args })
    })
  )
})
