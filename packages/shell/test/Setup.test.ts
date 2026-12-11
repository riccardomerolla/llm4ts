import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeMemoryPlainFileStore } from "@llm4ts/flow/Persistence"
import { harnessIds } from "@llm4ts/shell/Harnesses"
import { planSetup, runSetup, strictJson, type SetupRequest } from "@llm4ts/shell/Setup"

/**
 * `llm4ts setup` over a memory store and a made-up HOME: nothing here reads
 * or writes the real home directory.
 */

const home = "/home/u"
const environment = { HOME: home }
const skill = "---\nname: swarming-with-llm4ts\n---\n# Swarming\n"

const request = (harness: string, over: Partial<SetupRequest> = {}): SetupRequest => ({
  harness,
  print: false,
  force: false,
  repos: [],
  ...over
})

const setup = (initial: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const memory = yield* makeMemoryPlainFileStore(initial)
    const written: Array<string> = []
    const printed: Array<string> = []
    const deps = {
      files: memory.store,
      environment,
      cwd: "/work",
      skill: Effect.succeed(skill),
      write: (path: string, contents: string) =>
        Effect.andThen(
          Effect.sync(() => written.push(path)),
          memory.store.writeAtomic(path, contents)
        )
    }
    const run = (asked: SetupRequest) =>
      runSetup(asked, deps, (line) => Effect.sync(() => printed.push(line)))
    return { memory, deps, written, printed, run }
  })

const parsed = (text: string | undefined): unknown => JSON.parse(strictJson(text ?? "{}"))

const entryAt = (value: unknown, keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>(
    (inner, key) =>
      typeof inner === "object" && inner !== null && key in inner
        ? Object.entries(inner).find(([name]) => name === key)?.[1]
        : undefined,
    value
  )

const where: Readonly<Record<string, readonly [string, string]>> = {
  claude: [`${home}/.claude.json`, `${home}/.claude/skills/swarming-with-llm4ts/SKILL.md`],
  codex: [`${home}/.codex/config.toml`, `${home}/.codex/skills/swarming-with-llm4ts/SKILL.md`],
  agy: [
    `${home}/.gemini/config/mcp_config.json`,
    `${home}/.gemini/config/skills/swarming-with-llm4ts/SKILL.md`
  ],
  pi: [`${home}/.pi/agent/mcp.json`, `${home}/.pi/agent/skills/swarming-with-llm4ts/SKILL.md`],
  opencode: [
    `${home}/.config/opencode/opencode.json`,
    `${home}/.config/opencode/skills/swarming-with-llm4ts/SKILL.md`
  ],
  gemini: [`${home}/.gemini/settings.json`, `${home}/.gemini/skills/swarming-with-llm4ts/SKILL.md`]
}

/** Each harness's record of an installed swarming-with-llm4ts plugin, as its own CLI writes it. */
const pluginInstalled: Readonly<Record<string, readonly [string, string]>> = {
  claude: [
    `${home}/.claude/plugins/installed_plugins.json`,
    JSON.stringify({
      version: 2,
      plugins: {
        "swarming-with-llm4ts@llm4ts-skills": [{ scope: "user", version: "1.0.0" }]
      }
    })
  ],
  codex: [
    `${home}/.codex/config.toml`,
    '[marketplaces.llm4ts-skills]\nsource_type = "git"\n\n[plugins."swarming-with-llm4ts@llm4ts-skills"]\nenabled = true\n'
  ],
  agy: [
    `${home}/.gemini/config/plugins/swarming-with-llm4ts/plugin.json`,
    '{"name":"swarming-with-llm4ts"}'
  ],
  pi: [
    `${home}/.pi/agent/settings.json`,
    JSON.stringify({ packages: ["../../src/llm4ts/skills/swarming-with-llm4ts"] })
  ],
  opencode: [
    `${home}/.config/opencode/opencode.json`,
    JSON.stringify({
      plugins: ["github:riccardomerolla/llm4ts#main::path:skills/swarming-with-llm4ts"]
    })
  ],
  gemini: [
    `${home}/.gemini/extensions/swarming-with-llm4ts/.gemini-extension-install.json`,
    '{"source":"/src/llm4ts/skills/swarming-with-llm4ts","type":"local"}'
  ]
}

describe("llm4ts setup", () => {
  it.effect("leaves the server and the skill to an installed plugin, in every harness", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual([...harnessIds].sort(), Object.keys(pluginInstalled).sort())
      for (const id of harnessIds) {
        const [record, text] = pluginInstalled[id] ?? ["", ""]
        const { written, printed, run } = yield* setup({ [record]: text })
        assert.strictEqual(yield* run(request(id)), 0, id)
        assert.deepStrictEqual(written, [], id)
        const out = printed.join("\n")
        assert.include(out, "plugin  server", id)
        assert.include(out, "plugin  skill", id)
        assert.include(out, `the swarming-with-llm4ts plugin supplies it (${record})`, id)
        assert.notInclude(out, "the server entry:", id)
      }
    })
  )

  it.effect("writes as usual when the record shows no such plugin in use", () =>
    Effect.gen(function* () {
      const elsewhere: ReadonlyArray<readonly [string, string, string]> = [
        [
          "claude",
          `${home}/.claude/plugins/installed_plugins.json`,
          JSON.stringify({
            version: 2,
            plugins: {
              "swarming-with-llm4ts@llm4ts-skills": [{ scope: "project", projectPath: "/work" }]
            }
          })
        ],
        [
          "codex",
          `${home}/.codex/config.toml`,
          '[plugins."swarming-with-llm4ts@llm4ts-skills"]\nenabled = false\n'
        ],
        ["pi", `${home}/.pi/agent/settings.json`, JSON.stringify({ packages: ["npm:other"] })],
        [
          "opencode",
          `${home}/.config/opencode/opencode.json`,
          JSON.stringify({ plugins: ["other-plugin"] })
        ]
      ]
      for (const [id, record, text] of elsewhere) {
        const { written, printed, run } = yield* setup({ [record]: text })
        assert.strictEqual(yield* run(request(id)), 0, id)
        assert.include(printed.join("\n"), "add  server", id)
        assert.lengthOf(written, 3, id)
      }
    })
  )

  it.effect("names what it wrote before as a second one once the plugin is installed", () =>
    Effect.gen(function* () {
      const { run, memory, written, printed } = yield* setup()
      assert.strictEqual(yield* run(request("codex")), 0)
      const config = (yield* memory.files)[`${home}/.codex/config.toml`] ?? ""
      yield* memory.store.writeAtomic(
        `${home}/.codex/config.toml`,
        `${config}\n[plugins."swarming-with-llm4ts@llm4ts-skills"]\nenabled = true\n`
      )
      written.length = 0
      printed.length = 0
      assert.strictEqual(yield* run(request("codex")), 1)
      assert.deepStrictEqual(written, [])
      const out = printed.join("\n")
      assert.include(out, "manual  server")
      assert.include(out, "manual  skill")
      assert.include(out, "remove this one, so that the plugin's is the only one")
    })
  )

  it.effect("says where the plugin's server finds its repositories, which --repo cannot set", () =>
    Effect.gen(function* () {
      const [record, text] = pluginInstalled.gemini ?? ["", ""]
      const { run, printed, written } = yield* setup({ [record]: text })
      assert.strictEqual(yield* run(request("gemini", { repos: ["/srv/app"] })), 0)
      assert.deepStrictEqual(written, [])
      const out = printed.join("\n")
      assert.include(out, "the plugin's server does not take --repo")
      assert.include(out, `${home}/.config/llm4ts/mcp.json, which does not exist: write it`)
    })
  )

  it.effect("prints, for every harness in the table, what it would write, and writes nothing", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual([...harnessIds].sort(), Object.keys(where).sort())
      for (const id of harnessIds) {
        const { written, printed, run, memory } = yield* setup()
        const code = yield* run(request(id, { print: true }))
        assert.strictEqual(code, 0)
        assert.deepStrictEqual(written, [])
        assert.deepStrictEqual(yield* memory.files, {})
        const [server, skillPath] = where[id] ?? ["", ""]
        const text = printed.join("\n")
        assert.include(text, `add  server ${server}`)
        assert.include(text, `add  skill ${skillPath}`)
        assert.include(text, "--print, nothing is written")
        assert.include(text, "the server entry:")
        assert.include(text, '"--allow-run"')
      }
    })
  )

  it.effect("writes the entry and the skill once; run again, it changes nothing", () =>
    Effect.gen(function* () {
      const claudeState = JSON.stringify({
        numStartups: 3,
        mcpServers: { other: { command: "x" } }
      })
      const { written, printed, run, memory } = yield* setup({
        [`${home}/.claude.json`]: claudeState
      })
      assert.strictEqual(yield* run(request("claude", { repos: ["app"] })), 0)
      const files = yield* memory.files
      const state = parsed(files[`${home}/.claude.json`])
      assert.deepStrictEqual(entryAt(state, ["mcpServers", "llm4ts"]), {
        type: "stdio",
        command: "llm4ts",
        args: ["mcp", "--stdio", "--allow-run", "--repo", "/work/app"],
        env: {}
      })
      assert.deepStrictEqual(entryAt(state, ["mcpServers", "other"]), { command: "x" })
      assert.strictEqual(entryAt(state, ["numStartups"]), 3)
      assert.strictEqual(files[`${home}/.claude/skills/swarming-with-llm4ts/SKILL.md`], skill)
      assert.include(
        files[`${home}/.local/state/llm4ts/setup.json`] ?? "",
        ".claude.json#mcpServers.llm4ts"
      )
      assert.strictEqual(written.length, 3)

      written.length = 0
      printed.length = 0
      assert.strictEqual(yield* run(request("claude", { repos: ["app"] })), 0)
      assert.deepStrictEqual(written, [])
      assert.deepStrictEqual(yield* memory.files, files)
      assert.include(printed.join("\n"), "unchanged  server")
      assert.include(printed.join("\n"), "unchanged  skill")
    })
  )

  it.effect("updates what it wrote, and leaves another's entry alone unless --force", () =>
    Effect.gen(function* () {
      const { run, memory, printed } = yield* setup()
      yield* run(request("pi"))
      // Its own entry, with another repository: an update, no --force needed.
      assert.strictEqual(yield* run(request("pi", { repos: ["/srv/app"] })), 0)
      const mine = parsed((yield* memory.files)[`${home}/.pi/agent/mcp.json`])
      assert.deepStrictEqual(entryAt(mine, ["mcpServers", "llm4ts", "args"]), [
        "mcp",
        "--stdio",
        "--allow-run",
        "--repo",
        "/srv/app"
      ])
      assert.strictEqual(entryAt(mine, ["mcpServers", "llm4ts", "exposure"]), "direct")

      // Someone else's llm4ts entry and skill: refused, exit 1, nothing written.
      const theirs = JSON.stringify({ mcpServers: { llm4ts: { command: "/opt/llm4ts" } } })
      const other = yield* setup({
        [`${home}/.gemini/settings.json`]: theirs,
        [`${home}/.gemini/skills/swarming-with-llm4ts/SKILL.md`]: "my own notes\n"
      })
      assert.strictEqual(yield* other.run(request("gemini")), 1)
      assert.deepStrictEqual(other.written, [])
      assert.include(other.printed.join("\n"), "refused  server")
      assert.include(other.printed.join("\n"), "--force replaces it")
      assert.strictEqual(yield* other.run(request("gemini", { force: true })), 0)
      const forced = yield* other.memory.files
      assert.deepStrictEqual(
        entryAt(parsed(forced[`${home}/.gemini/settings.json`]), [
          "mcpServers",
          "llm4ts",
          "command"
        ]),
        "llm4ts"
      )
      assert.strictEqual(forced[`${home}/.gemini/skills/swarming-with-llm4ts/SKILL.md`], skill)
      // Replaced once, it is setup's own from then on.
      other.written.length = 0
      assert.strictEqual(yield* other.run(request("gemini")), 0)
      assert.deepStrictEqual(other.written, [])
      assert.isAbove(printed.length, 0)
    })
  )

  it.effect(
    "adds beside the comments of a JSONC file, and leaves an edit it cannot make to a person",
    () =>
      Effect.gen(function* () {
        const jsonc = '{\n  // my theme\n  "theme": "dark",\n}\n'
        const { run, memory } = yield* setup({ [`${home}/.config/opencode/opencode.jsonc`]: jsonc })
        assert.strictEqual(yield* run(request("opencode")), 0)
        const text = (yield* memory.files)[`${home}/.config/opencode/opencode.jsonc`] ?? ""
        assert.include(text, "// my theme")
        assert.include(text, '"theme": "dark",')
        assert.deepStrictEqual(entryAt(parsed(text), ["mcp", "servers", "llm4ts"]), {
          type: "local",
          command: ["llm4ts", "mcp", "--stdio", "--allow-run"]
        })
        assert.isUndefined((yield* memory.files)[`${home}/.config/opencode/opencode.json`])

        const crowded = yield* setup({
          [`${home}/.config/opencode/opencode.jsonc`]:
            '{\n  // servers\n  "mcp": { "servers": { "x": { "type": "local", "command": ["x"] } } }\n}\n'
        })
        assert.strictEqual(yield* crowded.run(request("opencode")), 1)
        const out = crowded.printed.join("\n")
        assert.include(out, "manual  server")
        assert.include(out, "add this under mcp.servers by hand")
        assert.include(out, '"llm4ts": {')
        assert.deepStrictEqual(
          crowded.written.filter((path) => path.endsWith("opencode.jsonc")),
          []
        )
      })
  )

  it.effect("appends a TOML table, keeps the rest, and refuses a table it did not write", () =>
    Effect.gen(function* () {
      const config = 'model = "o5"\n\n[mcp_servers.other]\ncommand = "x"\n'
      const { run, memory } = yield* setup({ [`${home}/.codex/config.toml`]: config })
      assert.strictEqual(yield* run(request("codex")), 0)
      const text = (yield* memory.files)[`${home}/.codex/config.toml`] ?? ""
      assert.strictEqual(
        text,
        `${config}\n[mcp_servers.llm4ts]\ncommand = "llm4ts"\nargs = ["mcp", "--stdio", "--allow-run"]\n`
      )
      assert.strictEqual(yield* run(request("codex", { repos: ["/srv/b"] })), 0)
      const updated = (yield* memory.files)[`${home}/.codex/config.toml`] ?? ""
      assert.include(updated, '[mcp_servers.other]\ncommand = "x"')
      assert.include(updated, 'args = ["mcp", "--stdio", "--allow-run", "--repo", "/srv/b"]')
      assert.strictEqual(updated.match(/\[mcp_servers\.llm4ts\]/gu)?.length, 1)

      const foreign = yield* setup({
        [`${home}/.codex/config.toml`]: '[mcp_servers.llm4ts]\ncommand = "/opt/llm4ts"\n'
      })
      assert.strictEqual(yield* foreign.run(request("codex")), 1)
      assert.include(foreign.printed.join("\n"), "refused  server")
      const dotted = yield* setup({
        [`${home}/.codex/config.toml`]: '[mcp_servers]\nllm4ts = { command = "x" }\n'
      })
      assert.strictEqual(yield* dotted.run(request("codex")), 1)
      assert.include(dotted.printed.join("\n"), "manual  server")
    })
  )

  it.effect("reads an empty file as no servers, and says when the server has no repositories", () =>
    Effect.gen(function* () {
      const { run, memory, printed } = yield* setup({
        [`${home}/.gemini/config/mcp_config.json`]: ""
      })
      assert.strictEqual(yield* run(request("agy")), 0)
      assert.deepStrictEqual(
        entryAt(parsed((yield* memory.files)[`${home}/.gemini/config/mcp_config.json`]), [
          "mcpServers",
          "llm4ts"
        ]),
        { command: "llm4ts", args: ["mcp", "--stdio", "--allow-run"], disabled: false }
      )
      assert.include(
        printed.join("\n"),
        "note: llm4ts mcp serves the repositories in /home/u/.config/llm4ts/mcp.json"
      )
      const served = yield* setup({ [`${home}/.config/llm4ts/mcp.json`]: '{"repos":[]}' })
      yield* served.run(request("agy", { print: true }))
      assert.notInclude(served.printed.join("\n"), "note: llm4ts mcp serves")
    })
  )

  it.effect("refuses a harness it has no row for, naming the ones it has", () =>
    Effect.gen(function* () {
      const { deps } = yield* setup()
      const refused = yield* Effect.flip(planSetup(request("cursor"), deps))
      assert.strictEqual(refused._tag, "ShellUsage")
      assert.include(
        refused.message,
        "unknown harness 'cursor'; expected claude|codex|agy|pi|opencode|gemini"
      )
    })
  )
})
