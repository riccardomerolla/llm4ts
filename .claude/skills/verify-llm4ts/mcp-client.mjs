// A small MCP client over stdio for verify.sh: starts `llm4ts mcp --stdio`
// with the arguments after `--`, initializes, and runs a script of tool calls,
// printing every call and its result as one JSON line.
//
//   node mcp-client.mjs <cli-main.js> <script.json> -- <llm4ts mcp args>
//
// A step is {"call": "<tool>", "arguments": {...}} or {"waitAll": true}: call
// units_wait with every run id the earlier start_unit/start_units calls
// returned until none is pending. A step with "expectError": true passes
// when the tool answers an error. The exit code is 1 when a step did not
// answer as expected.
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"

const [cli, scriptPath, separator, ...serverArgs] = process.argv.slice(2)
if (cli === undefined || scriptPath === undefined || separator !== "--") {
  process.stderr.write("usage: mcp-client.mjs <cli-main.js> <script.json> -- <llm4ts mcp args>\n")
  process.exit(2)
}
const script = JSON.parse(readFileSync(scriptPath, "utf8"))

const server = spawn(process.execPath, [cli, ...serverArgs], { stdio: ["pipe", "pipe", "inherit"] })
const pending = new Map()
let buffer = ""
server.stdout.on("data", (chunk) => {
  buffer += chunk.toString("utf8")
  let newline
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line.length === 0) continue
    const message = JSON.parse(line)
    const waiting = message.id === undefined ? undefined : pending.get(message.id)
    if (waiting !== undefined) {
      pending.delete(message.id)
      waiting(message)
    }
  }
})

let nextId = 0
const request = (method, params) =>
  new Promise((resolve) => {
    const id = ++nextId
    pending.set(id, resolve)
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  })
const notify = (method, params) =>
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)

const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)

// A tool's answer: its structured content, else its text read as JSON, else the text.
const answerOf = (result) => {
  if (result.structuredContent !== undefined) return result.structuredContent
  const text = result.content?.[0]?.text
  if (typeof text !== "string") return result.content
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const call = async (name, args) => {
  const reply = await request("tools/call", { name, arguments: args })
  const result = reply.result ?? {}
  const answer = {
    call: name,
    arguments: args,
    isError: result.isError === true || reply.error !== undefined,
    result: reply.error ?? answerOf(result)
  }
  print(answer)
  return answer
}

let failed = false
const started = []
const initialized = await request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "verify-llm4ts", version: "1.0.0" }
})
print({ initialized: initialized.result?.serverInfo })
notify("notifications/initialized", {})

for (const step of script) {
  if (step.waitAll === true) {
    let runIds = [...started]
    while (runIds.length > 0) {
      const answer = await call("units_wait", { runIds, timeoutSeconds: 300 })
      if (answer.isError || answer.result?.settled === undefined) {
        failed = true
        break
      }
      runIds = answer.result.pending
    }
    continue
  }
  const answer = await call(step.call, step.arguments ?? {})
  if (answer.isError !== (step.expectError === true)) failed = true
  if (!answer.isError && step.call === "start_unit") started.push(answer.result.runId)
  if (!answer.isError && step.call === "start_units") {
    for (const unit of answer.result.started) started.push(unit.runId)
  }
}

server.stdin.end()
server.kill("SIGINT")
process.exit(failed ? 1 : 0)
