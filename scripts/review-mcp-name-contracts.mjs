// MCP name routing probes. Runs against the archived subject; no host or
// Cursor credential. Expected host ids come from the catalog fixture, not from
// another reconstruction of the same mapper.
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const subject = resolve(process.argv[2] ?? process.cwd())
const load = (name) => import(pathToFileURL(resolve(subject, name)).href)
const toolsMod = await load("src/protocol/tools.ts")
const bridge = await load("src/protocol/tool-call-bridge.ts")
const messages = await load("src/protocol/messages.ts")
const language = await load("src/language-model.ts")
const sessionMod = await load("src/session.ts")

const {
  toolsToDescriptors,
  mcpRealToolName,
  parseExecServerMessage,
  buildCustomWebToolAliases,
  resolveCustomWebToolAlias,
} = toolsMod
const { advertisedToolNamesFromDescriptors, parseDisplayToolCall } = bridge
const { encodeMessage, decodeMessage } = messages
const { pump, settleRunSavesForTests } = language
const { sessionManager } = sessionMod

const SERVERS = ["slack", "linear", "team", "team-docs", "notes"]
const CATALOG = [
  "slack_slack_read_channel",
  "slack_read_channel",
  "linear_list_issues",
  "team-docs_team-docs_search",
  "team-docs_list",
  "team_docs-list",
  "slack_slack_custom_websearch",
  "websearch",
  "notes_notes_web_search",
  "notes_custom_websearch",
  "other_web_search",
].map((name) => ({ name, inputSchema: { type: "object" } }))

let failed = false

async function check(name, run) {
  try {
    await run()
    console.log(`MCP_NAME_CONTRACT=${name}:passed`)
  } catch (error) {
    failed = true
    console.error(`MCP_NAME_CONTRACT=${name}:failed ${error instanceof Error ? error.message : String(error)}`)
  }
}

function advertised() {
  const aliases = buildCustomWebToolAliases(CATALOG, SERVERS)
  return {
    aliases,
    descriptors: toolsToDescriptors(aliases.advertisedTools, "opencode", SERVERS),
  }
}

function descriptorFor(descriptors, hostName) {
  const aliases = buildCustomWebToolAliases(CATALOG, SERVERS)
  const advertisedName = aliases.advertisedTools.find((tool, index) =>
    (CATALOG[index]?.name === hostName) || tool.sourceName === hostName || tool.name === hostName)?.name
  const match = descriptors.find((descriptor, index) =>
    CATALOG[index]?.name === hostName
    || descriptor.tool_name === hostName
    || mcpRealToolName(descriptor) === hostName
    || descriptor.name === advertisedName)
  if (!match) throw new Error(`no descriptor for ${hostName}`)
  return match
}

async function pumpCall(identity, { descriptors, aliases, permitted, catalog = CATALOG } = {}) {
  const queue = [
    { flags: 0, payload: encodeMessage("AgentServerMessage", {
      exec_server_message: { id: 1, mcp_args: { ...identity, tool_call_id: "call" } },
    }) },
    { flags: 0, payload: encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: {} } }) },
  ]
  const frames = {
    next: async () => queue.length ? { done: false, value: queue.shift() } : { done: true, value: undefined },
  }
  const replies = []
  const session = {
    billing: { key: "run:mcp-name-contract", prefixTokens: 0 },
    sessionId: "mcp-name-contract",
    conversationId: "mcp-name-conversation",
    stream: {
      write(bytes) { replies.push(decodeMessage("AgentClientMessage", bytes)); return true },
      end() {},
      destroy() {},
      isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => frames }),
      onTerminal: () => () => {},
    },
    frames,
    pending: new Map(),
    displayToolCalls: new Map(),
    nextBridgedExecId: 900_000,
    blobs: new Map(),
    toolCatalog: catalog,
    toolDescriptors: descriptors,
    toolAliases: aliases?.aliases,
    requestContext: {},
    permittedToolNames: new Set(permitted ?? catalog.map((tool) => tool.name)),
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    allowTools: true,
    pumpActive: true,
    heartbeat: null,
  }
  const calls = []
  try {
    await pump(session, {
      enqueue(part) { if (part?.type === "tool-call") calls.push(part.toolName) },
      close() {},
      error(error) { throw error },
    }, { textId: "text", reasoningId: "reasoning" })
  } finally {
    sessionManager.close(session)
    await settleRunSavesForTests()
  }
  const refusal = replies.find((reply) => reply.exec_client_message?.mcp_result?.error)?.exec_client_message.mcp_result.error
  return { calls, refusal: refusal?.error ?? refusal?.message ?? "" }
}

await check("prefix-repeat-roundtrip", async () => {
  const { descriptors } = advertised()
  for (const hostName of ["slack_slack_read_channel", "slack_read_channel", "linear_list_issues"]) {
    const descriptor = descriptorFor(descriptors, hostName)
    if (mcpRealToolName(descriptor) !== hostName) {
      throw new Error(`advertised identity for ${hostName} reconstructed as ${mcpRealToolName(descriptor)}`)
    }
    if (mcpRealToolName({ name: descriptor.name }) !== hostName) {
      throw new Error(`combined name ${descriptor.name} reconstructed as ${mcpRealToolName({ name: descriptor.name })}`)
    }
    if (advertisedToolNamesFromDescriptors([descriptor]).join() !== hostName) {
      throw new Error(`advertised names lost ${hostName}`)
    }
  }
})

await check("run-routes-advertised-identity", async () => {
  const { aliases, descriptors } = advertised()
  for (const hostName of [
    "slack_slack_read_channel", "slack_read_channel", "linear_list_issues",
    "team-docs_team-docs_search", "team-docs_list", "team_docs-list",
  ]) {
    const descriptor = descriptorFor(descriptors, hostName)
    const result = await pumpCall({
      provider_identifier: descriptor.provider_identifier,
      tool_name: descriptor.tool_name,
    }, { descriptors, aliases })
    if (result.calls.join() !== hostName) {
      throw new Error(`Run routed ${hostName} as ${result.calls.join() || result.refusal || "nothing"}`)
    }
  }
})

await check("combined-name-prefix-repeat", async () => {
  const { aliases, descriptors } = advertised()
  const descriptor = descriptorFor(descriptors, "team-docs_team-docs_search")
  const parsed = parseExecServerMessage({ id: 1, mcp_args: { name: descriptor.name } }, undefined, descriptors)
  if (parsed?.toolName !== "team-docs_team-docs_search") {
    throw new Error(`combined name ${descriptor.name} became ${parsed?.toolName ?? parsed?.localError ?? "nothing"}`)
  }
  const result = await pumpCall({ name: descriptor.name }, { descriptors, aliases })
  if (result.calls.join() !== "team-docs_team-docs_search") {
    throw new Error(`Run combined name routed as ${result.calls.join() || result.refusal || "nothing"}`)
  }
})

await check("dash-collision-fail-closed", async () => {
  const { aliases, descriptors } = advertised()
  const args = { name: "team-docs-list" }
  for (const catalog of [descriptors, descriptors.slice().reverse()]) {
    const parsed = parseExecServerMessage({ id: 1, mcp_args: args }, undefined, catalog)
    if (!parsed?.localError || !String(parsed.localError).includes("ambiguous")) {
      throw new Error(`ambiguous combined name routed to ${parsed?.toolName ?? "nothing"}`)
    }
    const display = parseDisplayToolCall("call", { mcp_tool_call: { args } }, undefined, catalog)
    if (display) throw new Error(`display picked ${display.preferredToolName} for an ambiguous combined name`)
  }
  const explicit = parseExecServerMessage({
    id: 1, mcp_args: { ...args, tool_name: "list", provider_identifier: "team-docs" },
  }, undefined, descriptors)
  if (explicit?.toolName !== "team-docs_list") {
    throw new Error(`explicit identity routed to ${explicit?.toolName ?? explicit?.localError ?? "nothing"}`)
  }
  const refused = await pumpCall(args, { descriptors, aliases })
  if (refused.calls.length || !String(refused.refusal).includes("ambiguous")) {
    throw new Error(`Run accepted an ambiguous combined name as ${refused.calls.join() || refused.refusal || "nothing"}`)
  }
})

await check("display-exec-agree", async () => {
  const { descriptors } = advertised()
  const descriptor = descriptorFor(descriptors, "team-docs_list")
  const display = parseDisplayToolCall("call", { mcp_tool_call: { args: {
    provider_identifier: descriptor.provider_identifier, tool_name: descriptor.tool_name,
  } } }, undefined, descriptors)
  const parsed = parseExecServerMessage({ id: 1, mcp_args: {
    provider_identifier: descriptor.provider_identifier, tool_name: descriptor.tool_name,
  } }, undefined, descriptors)
  if (display?.preferredToolName !== "team-docs_list" || parsed?.toolName !== "team-docs_list") {
    throw new Error(`display ${display?.preferredToolName ?? "missing"} and exec ${parsed?.toolName ?? "missing"} disagree`)
  }
})

await check("alias-suffix-keeps-exact-host-id", async () => {
  const { aliases, descriptors } = advertised()
  const hostNames = new Set(CATALOG.map((tool) => tool.name))
  const resolved = resolveCustomWebToolAlias("slack_slack_custom_websearch", aliases.aliases, hostNames)
  if (resolved !== "slack_slack_custom_websearch") {
    throw new Error(`exact host id redirected to ${resolved}`)
  }
  const descriptor = descriptorFor(descriptors, "slack_slack_custom_websearch")
  const result = await pumpCall({
    provider_identifier: descriptor.provider_identifier,
    tool_name: descriptor.tool_name,
  }, { descriptors, aliases })
  if (result.calls.join() !== "slack_slack_custom_websearch") {
    throw new Error(`Run redirected the exact MCP id to ${result.calls.join() || result.refusal || "nothing"}`)
  }
})

await check("competing-search-tools-stay-distinct", async () => {
  const tools = [
    { name: "notes_notes_web_search", inputSchema: { type: "object" } },
    { name: "notes_custom_websearch", inputSchema: { type: "object" } },
    { name: "webfetch", inputSchema: { type: "object" } },
  ]
  const catalog = buildCustomWebToolAliases(tools, ["notes"])
  const names = toolsToDescriptors(catalog.advertisedTools, "opencode", ["notes"]).map((descriptor) => descriptor.tool_name)
  if (names.includes("custom_websearch") && names.filter((name) => name === "custom_websearch").length !== 1) {
    throw new Error(`search aliases collided: ${names.join(",")}`)
  }
  if (!names.includes("notes_notes_web_search") || !names.includes("custom_websearch")) {
    throw new Error(`competing MCP search tools were not kept distinct: ${names.join(",")}`)
  }
  if (catalog.aliases.has("custom_websearch") && catalog.aliases.get("custom_websearch") === "notes_notes_web_search") {
    throw new Error("a server's own custom_websearch lost to a search alias")
  }
})

await check("ordinary-mcp-control", async () => {
  const { aliases, descriptors } = advertised()
  const descriptor = descriptorFor(descriptors, "linear_list_issues")
  if (descriptor.provider_identifier !== "linear" || descriptor.tool_name !== "list_issues") {
    throw new Error(`ordinary MCP identity changed: ${descriptor.provider_identifier}/${descriptor.tool_name}`)
  }
  const result = await pumpCall({
    provider_identifier: "linear", tool_name: "list_issues",
  }, { descriptors, aliases })
  if (result.calls.join() !== "linear_list_issues") {
    throw new Error(`ordinary MCP call routed as ${result.calls.join() || result.refusal || "nothing"}`)
  }
})

console.log(`REVIEW_CONTRACT_COMPLETE=MCP_NAME_CONTRACTS:${failed ? "failed" : "passed"}`)
process.exitCode = failed ? 1 : 0
