import { describe, expect, test } from "bun:test"
import { buildOpenCodeInteractionGuidance, extractTools } from "../src/language-model.js"
import { decodeMessage } from "../src/protocol/messages.js"
import { decodeValueToJson, encodeJsonAsValue, readAllFields } from "../src/protocol/struct.js"
import {
  buildMcpStateResult,
  buildToolCallPart,
  OPENCODE_2_TOOL_DIALECT,
  parseExecServerMessage,
  toolsToDescriptors,
  toolsToMcpDescriptors,
} from "../src/protocol/tools.js"

const codeSchema = { type: "object", properties: { code: { type: "string" } }, required: ["code"] } as const
const execute = { type: "function", name: "execute", inputSchema: codeSchema } as const
const direct = { type: "function", name: "my_docs_lookup", inputSchema: { type: "object" } } as const
const servers = ["my.docs", "nested", "denied"]

type Definition = { provider_identifier: string; tool_name: string; input_schema: Uint8Array }
type StateReply = {
  exec_client_message: { mcp_state_exec_result: { success: { servers: Array<{ tools: Definition[] }> } } }
}

// Follow the identity in Cursor's dynamic catalog all the way to the AI SDK
// tool call. A nested tool has no direct descriptor of its own.
function call(tool: Definition, args: Record<string, string>) {
  const struct = readAllFields(encodeJsonAsValue(args)).find(field => field.fn === 5)!.bytes!
  const parsed = parseExecServerMessage({
    id: 17,
    mcp_args: {
      provider_identifier: tool.provider_identifier,
      tool_name: tool.tool_name,
      args: readAllFields(struct).map(field => field.bytes!),
    },
  }, OPENCODE_2_TOOL_DIALECT)
  expect(parsed).toBeDefined()
  return buildToolCallPart(parsed!, "fixture")
}

describe("OpenCode 2 MCP discovery", () => {
  test("advertises only host entries and forwards both direct and nested calls", () => {
    const tools = extractTools({ prompt: [], tools: [execute, direct] })
    expect(toolsToMcpDescriptors(tools, "opencode", servers, { namesOnly: true })).toEqual([
      { server_name: "opencode", server_identifier: "opencode", tools: [{ tool_name: "execute" }] },
      { server_name: "my_docs", server_identifier: "my_docs", tools: [{ tool_name: "lookup" }] },
    ])
    const reply = buildMcpStateResult(1, {}, toolsToDescriptors(tools, "opencode", servers))
    const definitions = decodeMessage<StateReply>("AgentClientMessage", reply)
      .exec_client_message.mcp_state_exec_result.success.servers.flatMap(server => server.tools)
    expect(definitions).toHaveLength(2)
    const [run, lookup] = definitions
    expect(decodeValueToJson(run!.input_schema)).toEqual(codeSchema)
    const code = 'return await tools.nested["lookup-item"]({ id: "example" })'
    expect(call(run!, { code })).toMatchObject({ toolName: "execute", input: JSON.stringify({ code }) })
    expect(call(lookup!, { id: "example" })).toMatchObject({ toolName: "my_docs_lookup", input: '{"id":"example"}' })
  })

  test("the lookup example targets an advertised tool with valid arguments", () => {
    const tools = extractTools({ prompt: [], tools: [execute] })
    const text = buildOpenCodeInteractionGuidance(tools, false, "/workspace", { knownMcpServers: servers })!
    const example = text.match(/`(\{"namespace":"opencode","toolName":"execute",[^`]+\})`/)
    expect(example).not.toBeNull()
    expect(JSON.parse(example![1]!)).toEqual({
      namespace: "opencode", toolName: "execute", arguments: { code: "return search('lookup')" },
    })
    expect(text).not.toContain("`denied`")
  })

  test("a direct-only fallback does not suggest a missing execute tool", () => {
    const tools = extractTools({ prompt: [], tools: [direct] })
    const text = buildOpenCodeInteractionGuidance(tools, false, "/workspace", { knownMcpServers: servers })!
    expect(text).toContain("`my_docs`")
    expect(text).not.toContain('"toolName":"execute"')
    expect(text).not.toContain("`nested`")
  })

  test("a warm catalog can retain both routes while guidance follows the current request", () => {
    // A session restored after the upgrade can still advertise the old flat
    // tool. Conversely, an agent that denies execute only gets direct tools.
    const frozen = extractTools({ prompt: [], tools: [direct, execute] })
    const guide = (name: string) => buildOpenCodeInteractionGuidance(frozen, false, "/workspace", {
      knownMcpServers: servers,
      currentToolNames: new Set([name]),
    })!
    const nested = guide("execute")
    expect(nested).toContain('"toolName":"execute"')
    expect(nested).not.toContain("my_docs_lookup")
    const flat = guide("my_docs_lookup")
    expect(flat).toContain("`my_docs_lookup`")
    expect(flat).not.toContain('"toolName":"execute"')
    expect(frozen.map(tool => tool.name)).toEqual(["my_docs_lookup", "execute"])
  })

  test("checks aliased tools by their host names when execute is available", () => {
    const text = buildOpenCodeInteractionGuidance([
      { name: "execute" }, { name: "custom_websearch", sourceName: "my_docs_web_search" },
    ], false, "/workspace", {
      knownMcpServers: servers, currentToolNames: new Set(["execute", "my_docs_web_search"]),
    })
    expect(text).toContain("`custom_websearch`")
    expect(text).toContain("`my_docs`")
  })

  test("no discovery advice for a tool-less turn, even if a previous turn offered execute", () => {
    const tools = extractTools({ prompt: [], tools: [execute] })
    const text = buildOpenCodeInteractionGuidance(tools, false, "/workspace", { allowTools: false })
    expect(text).not.toContain("CallDynamicTool")
    expect(buildOpenCodeInteractionGuidance(tools, true, "/workspace")).toBeUndefined()
  })
})
