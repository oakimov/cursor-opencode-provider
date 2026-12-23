// A stdio MCP server for live-mcp.py, with one tool and no dependencies.
//
//   node scripts/mcp-standin.mjs <server name>
//
// `echo` answers "<server name> received <text>", so a result shows which
// server ran the call. It stops when the host closes stdin.

import { createInterface } from "node:readline"

const server = process.argv[2] ?? "standin"
const echo = {
  name: "echo",
  description: `Echo text through the ${server} review server.`,
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
}

function answer({ method, params }) {
  switch (method) {
    case "initialize":
      return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: server, version: "1.0.0" } }
    case "ping":
      return {}
    case "tools/list":
      return { tools: [echo] }
    case "tools/call":
      return params.name === echo.name
        ? { content: [{ type: "text", text: `${server} received ${params.arguments?.text}` }] }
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
