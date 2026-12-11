/**
 * Packs every workspace package, installs the tarballs into a throwaway
 * consumer project, and imports the public entry points. This exercises the
 * published artifact (exports maps, dist output, dependency metadata) instead
 * of the workspace src aliases used by tests. Run after `pnpm build`.
 */
import { execFileSync, spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const packages = readdirSync(path.join(repoRoot, "packages")).filter((name) =>
  existsSync(path.join(repoRoot, "packages", name, "package.json"))
)
// The consumer installs the same exact effect the packages were built against.
const effectPin = JSON.parse(
  readFileSync(path.join(repoRoot, "packages", "core", "package.json"), "utf8")
).peerDependencies.effect

const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...options
  })

/**
 * Starts `llm4ts watch --web`, fetches what the page loads, and stops it with
 * SIGINT; fails unless every file is there and the server says `detached`.
 */
const serveWebWatch = (bin, { cwd, env, args }) =>
  new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let checked
    const fail = (error) => {
      child.kill("SIGKILL")
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error(`watch --web did not finish: ${out}`)), 20_000)
    child.stderr.on("data", (chunk) => (out += chunk))
    child.stdout.on("data", (chunk) => {
      out += chunk
      const address = /open (http:\/\/127\.0\.0\.1:\d+)\//u.exec(out)?.[1]
      if (address === undefined || checked !== undefined) return
      const get = async (file) => {
        const response = await fetch(`${address}/${file}`)
        if (!response.ok) throw new Error(`watch --web: /${file} answered ${response.status}`)
        return response
      }
      checked = (async () => {
        const page = await (await get("")).text()
        if (!page.includes('src="app.js"')) throw new Error("watch --web: the page has no app.js")
        const app = await (await get("app.js")).arrayBuffer()
        const fonts = await Promise.all(
          ["fonts/Geist-Variable.woff2", "fonts/GeistMono-Variable.woff2"].map(async (font) => {
            const response = await get(font)
            if (response.headers.get("content-type") !== "font/woff2") {
              throw new Error(`watch --web: ${font} is ${response.headers.get("content-type")}`)
            }
            return (await response.arrayBuffer()).byteLength
          })
        )
        const run = await (await get("api/run")).json()
        child.kill("SIGINT")
        return {
          appBytes: app.byteLength,
          fontBytes: fonts.reduce((a, b) => a + b, 0),
          steps: run.steps.length
        }
      })().catch(fail)
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      if (code !== 0 || !out.includes("detached")) {
        reject(new Error(`watch --web exited ${code}: ${out}`))
        return
      }
      checked.then(resolve, reject)
    })
  })

const workDir = mkdtempSync(path.join(tmpdir(), "llm4ts-pack-smoke-"))
try {
  const tarballs = {}
  for (const name of packages) {
    const output = run("pnpm", ["pack", "--pack-destination", workDir], {
      cwd: path.join(repoRoot, "packages", name)
    })
    const lines = output.trim().split("\n")
    tarballs[`@llm4ts/${name}`] = lines[lines.length - 1].trim()
  }

  const fileDeps = Object.fromEntries(
    Object.entries(tarballs).map(([pkg, tarball]) => [pkg, `file:${tarball}`])
  )
  writeFileSync(
    path.join(workDir, "package.json"),
    JSON.stringify(
      {
        name: "llm4ts-pack-smoke",
        private: true,
        type: "module",
        dependencies: { ...fileDeps, effect: effectPin },
        overrides: fileDeps
      },
      null,
      2
    )
  )

  // Every src module either resolves through the packed exports map or is
  // refused by it (ADR 0050): internal modules and the whole shell.
  const surface = packages.flatMap((name) => {
    const exported = JSON.parse(
      readFileSync(path.join(repoRoot, "packages", name, "package.json"), "utf8")
    ).exports
    const sourceDir = path.join(repoRoot, "packages", name, "src")
    const walk = (dir) =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? walk(path.join(dir, entry.name))
          : entry.name.endsWith(".ts")
            ? [path.relative(sourceDir, path.join(dir, entry.name)).replace(/\.ts$/, "")]
            : []
      )
    return walk(sourceDir)
      .filter((subpath) => subpath !== "index")
      .map((subpath) => ({
        specifier: `@llm4ts/${name}/${subpath}`,
        open: `./${subpath}` in exported
      }))
  })
  writeFileSync(path.join(workDir, "surface.json"), JSON.stringify(surface))

  writeFileSync(
    path.join(workDir, "smoke.mjs"),
    `
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ConnectorIds, Message } from "@llm4ts/core/Models"
import { ApiConnectorConfig } from "@llm4ts/core/ConnectorConfig"
import { collect } from "@llm4ts/core/Streaming"
import { FlowContext } from "@llm4ts/flow/FlowContext"
import { AssistantMessage } from "@llm4ts/flow/FlowEvents"
import { runNode } from "@llm4ts/runner/FlowRunner"
import { runFlowMain, resolveFlowInput, completeAndPublish } from "@llm4ts/runner"
import { requireApproval } from "@llm4ts/flow/Approval"
import { choice, truth } from "@llm4ts/core/judgment/Schemas"
import { makeFakeJudgment } from "@llm4ts/core/judgment/FakeJudgment"
import { makeKey } from "@llm4ts/core/blackboard/Fact"
import { derive, on } from "@llm4ts/core/blackboard/Rule"
import { makeRuleset } from "@llm4ts/core/blackboard/Ruleset"
import { runRuleset } from "@llm4ts/core/blackboard/Run"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { verbalizedScoreLabels } from "@llm4ts/core/LabelScoring"
import { makeMlxLmProvider } from "@llm4ts/core/providers/MlxLmProvider"
import { decide, defaultJudgmentPolicy } from "@llm4ts/flow/Judgment"
import { createClient } from "@llm4ts/js"
import { existsSync } from "node:fs"
import { flowWorkerOptions } from "@llm4ts/temporal"
import { installedCli } from "@llm4ts/temporal/NodeFlowHost"
import { flowActivityOptions } from "@llm4ts/temporal/Policy"

assert.equal(typeof runNode, "function")
assert.equal(typeof runFlowMain, "function")
assert.equal(typeof resolveFlowInput, "function")
assert.equal(typeof completeAndPublish, "function")
assert.equal(typeof requireApproval, "function")
assert.equal(typeof collect, "function")
assert.ok(ConnectorIds.Mock)
assert.ok(Message)
assert.ok(FlowContext)
assert.ok(AssistantMessage)
assert.ok(ApiConnectorConfig)
assert.equal(typeof makeFakeJudgment, "function")
assert.equal(typeof verbalizedScoreLabels, "function")
assert.equal(typeof makeMlxLmProvider, "function")
assert.equal(typeof decide, "function")
assert.ok(defaultJudgmentPolicy.verbalized.act > defaultJudgmentPolicy.logprobs.act)
assert.equal(choice("q", { a: "x" }).type, "choice")
assert.equal(truth("s").type, "truth")

const size = makeKey("size", Schema.Number)
const big = makeKey("big", Schema.Boolean)
const bigRule = derive({ name: "big", condition: on(size), produces: [big], derive: (n) => [big.of(n > 1)] })
const ruleset = await Effect.runPromise(makeRuleset({ name: "smoke", imports: [size], exports: [big], rules: [bigRule] }))
const run = await Effect.runPromise(runRuleset(ruleset, [size.of(2)]))
assert.equal(run.board.facts.big, true)
assert.equal(run.trace.length, 1)

const client = createClient({ provider: "mock", model: "mock" })
const response = await client.complete("Say hello")
assert.equal(typeof response.content, "string")
assert.ok(response.content.length > 0)
const health = await client.health()
assert.ok(health.availability)

// The Temporal package loads from an install, not only resolves: its
// activities import the flow and runner subpaths they are built on, the
// workflow file is where the worker's bundler will look, and the bin it
// starts is the installed shell's.
const temporal = flowWorkerOptions()
assert.equal(typeof temporal.activities.runFlow, "function")
assert.ok(existsSync(temporal.workflowsPath), temporal.workflowsPath)
assert.ok(existsSync(installedCli()), installedCli())
assert.equal(flowActivityOptions().retry.maximumAttempts, 4)

const surface = JSON.parse(readFileSync(new URL("./surface.json", import.meta.url), "utf8"))
for (const { specifier, open } of surface) {
  let code = "resolved"
  try {
    import.meta.resolve(specifier)
  } catch (error) {
    code = error.code
  }
  assert.equal(code, open ? "resolved" : "ERR_PACKAGE_PATH_NOT_EXPORTED", specifier)
}
const closed = surface.filter(({ open }) => !open)
assert.ok(closed.some(({ specifier }) => specifier.startsWith("@llm4ts/shell/")))
await assert.rejects(import(closed[0].specifier), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })

console.log("pack smoke: all imports resolved, mock completion succeeded")
console.log("pack smoke: the Temporal package loaded, with its workflow file and the shell's bin on disk")
console.log(
  \`pack smoke: \${surface.length - closed.length} public subpaths resolve, \${closed.length} internal ones are refused\`
)
`
  )

  run("npm", ["install", "--no-audit", "--no-fund", "--loglevel", "error"], { cwd: workDir })
  const result = run("node", ["smoke.mjs"], { cwd: workDir })
  process.stdout.write(result)

  // The published shell bin must resolve and its built-in flow tier must ship.
  const listOutput = run(path.join(workDir, "node_modules", ".bin", "llm4ts"), ["list", "--json"], {
    cwd: workDir,
    env: { ...process.env, XDG_CONFIG_HOME: path.join(workDir, "xdg-config") }
  })
  const flows = JSON.parse(listOutput)
  if (!Array.isArray(flows) || !flows.some((flow) => flow.name === "implement")) {
    throw new Error(`llm4ts list --json did not include the built-in flows: ${listOutput}`)
  }
  console.log(`pack smoke: llm4ts bin listed ${flows.length} built-in flow(s)`)

  // `llm4ts setup` reads the skill it installs from the shipped package.
  const setupOutput = run(
    path.join(workDir, "node_modules", ".bin", "llm4ts"),
    ["setup", "claude", "--print"],
    { cwd: workDir, env: { ...process.env, HOME: path.join(workDir, "home") } }
  )
  if (!setupOutput.includes("swarming-with-llm4ts/SKILL.md")) {
    throw new Error(`llm4ts setup --print did not find the shipped skill: ${setupOutput}`)
  }
  console.log("pack smoke: llm4ts setup found the shipped swarming-with-llm4ts skill")

  // Launching a built-in flow from the installed layout must load the script
  // and its @llm4ts imports from node_modules — Node refuses to strip types
  // there, so this catches a .ts flow ever sneaking back into the tier. The
  // flow is expected to start and fail on its own argument validation.
  let launch
  try {
    launch = run(
      path.join(workDir, "node_modules", ".bin", "llm4ts"),
      ["run", "modernize-survey", "--repo", path.join(workDir, "missing-repo")],
      {
        cwd: workDir,
        env: { ...process.env, XDG_CONFIG_HOME: path.join(workDir, "xdg-config") },
        stdio: ["ignore", "pipe", "pipe"]
      }
    )
  } catch (error) {
    launch = `${error.stdout ?? ""}${error.stderr ?? ""}`
  }
  if (!String(launch).includes("--repo is not a directory")) {
    throw new Error(`installed built-in flow did not launch: ${launch}`)
  }
  console.log("pack smoke: installed built-in flow launched from node_modules")

  // A built-in flow saved from `llm4ts view` runs from a project that has no
  // @llm4ts packages of its own: its `./lib/` imports fall back to the
  // shell's flows/lib (ADR 0062). The project is outside this install, so
  // nothing resolves by walking up into its node_modules.
  const forkDir = mkdtempSync(path.join(tmpdir(), "llm4ts-pack-smoke-fork-"))
  try {
    const bin = path.join(workDir, "node_modules", ".bin", "llm4ts")
    const env = { ...process.env, XDG_CONFIG_HOME: path.join(forkDir, "xdg-config") }
    mkdirSync(path.join(forkDir, ".llm4ts", "flows"), { recursive: true })
    writeFileSync(
      path.join(forkDir, ".llm4ts", "flows", "my-epic.ts"),
      run(bin, ["view", "epic-stories"], { cwd: forkDir, env })
    )
    const listed = run(bin, ["run", "my-epic", "--", "--list"], {
      cwd: forkDir,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    })
    if (!listed.includes("no epics in this repository yet")) {
      throw new Error(`a saved copy of epic-stories did not run: ${listed}`)
    }
    console.log("pack smoke: a flow saved from `view epic-stories` ran in a bare project")
  } finally {
    rmSync(forkDir, { recursive: true, force: true })
  }

  // The installed shell serves the watch --web page (ADR 0051): its bundle,
  // its fonts and its frames, then detaches cleanly on Ctrl-C.
  const tracePath = path.join(workDir, "trace.jsonl")
  writeFileSync(
    tracePath,
    readFileSync(path.join(repoRoot, "packages/runner/test/fixtures/agent-tree.trace.jsonl"))
  )
  const web = await serveWebWatch(path.join(workDir, "node_modules", ".bin", "llm4ts"), {
    cwd: workDir,
    env: { ...process.env, XDG_CONFIG_HOME: path.join(workDir, "xdg-config") },
    args: ["watch", "--web", "--replay", tracePath]
  })
  console.log(
    `pack smoke: watch --web served the page (app.js ${web.appBytes} B, fonts ${web.fontBytes} B, ${web.steps} steps) and detached`
  )
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
