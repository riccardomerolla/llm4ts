// Written by scripts/sync-shell-flows.mjs from packages/shell/src/HarnessPlugin.ts.
// pi loads it from the package: the llm4ts MCP server, as `llm4ts setup pi` writes it.
export default function llm4ts(pi) {
  pi.registerMcpServer("llm4ts", {"command":"llm4ts","args":["mcp","--stdio","--allow-run"],"exposure":"direct"})
}
