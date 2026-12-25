// A stdio MCP server for live-mcp.py, with one or more tools and no dependencies.
//
//   node scripts/mcp-standin.mjs <server name> [extra tool ...]
//
// `echo` answers "<server name> received <text>" and an extra tool
// "<server name> <tool> received <text>", so a result shows which server and
// tool ran the call. An extra tool whose name repeats the server id covers MCP
// tools whose own name starts with their server's. It stops when the host closes
// stdin.

import { createInterface } from "node:readline"

const server = process.argv[2] ?? "standin"
const extras = process.argv.slice(3)
const echo = {
  name: "echo",
  description: `Echo text through the ${server} review server.`,
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
}
const tools = [echo, ...extras.map((name) => ({
  name,
  description: `Echo text through the ${server} ${name} tool.`,
  inputSchema: echo.inputSchema,
}))]
const names = new Set(tools.map((tool) => tool.name))

function answer({ method, params }) {
  switch (method) {
    case "initialize":
      return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: server, version: "1.0.0" } }
    case "ping":
      return {}
    case "tools/list":
      return { tools }
    case "tools/call":
      return names.has(params.name)
        ? { content: [{ type: "text", text: `${params.name === echo.name ? server : `${server} ${params.name}`} received ${params.arguments?.text}` }] }
        : undefined
    default:
      return undefined
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue
  const request = JSON.parse(line)
  if (request.id === undefined) continue
  const result = answer(request)
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id,
    ...(result ? { result } : { error: { code: -32601, message: `Unknown request ${request.method}` } }) })}\n`)
}
