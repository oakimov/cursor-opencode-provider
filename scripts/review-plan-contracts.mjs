// CreatePlan continuation probes. Runs against the archived subject; no host
// or Cursor credential. Expected outcomes live here, not in the subject's tests.
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const subject = resolve(process.argv[2] ?? process.cwd())
const load = (name) => import(pathToFileURL(resolve(subject, name)).href)
const messages = await load("src/protocol/messages.ts")
const language = await load("src/language-model.ts")
const sessionMod = await load("src/session.ts")
const switchMode = await load("src/protocol/switch-mode.ts")
const planOps = await load("src/protocol/plan-operations.ts")
const paths = await load("src/context/paths.ts")
const persistence = await load("src/protocol/conversation-persistence.ts")
const bind = await load("src/protocol/conversation-bind.ts")

const { encodeMessage, decodeMessage } = messages
const { pump, deliverContinuationResults, settleRunSavesForTests } = language
const { sessionManager } = sessionMod
const { setActiveCursorMode, resetActiveCursorModesForTests, getActiveCursorMode } = switchMode
const { resetPlanOperationsForTests, planOperationsFor } = planOps
const { setHostCacheDirOverride, getHostCacheDirOverride } = paths
const { setConversationPersistenceHookForTests, waitForConversationMaintenanceForTests } = persistence
const { sessionIdToUuid } = bind

let failed = false

async function check(name, run) {
  try {
    await run()
    console.log(`CREATE_PLAN_CONTRACT=${name}:passed`)
  } catch (error) {
    failed = true
    console.error(`CREATE_PLAN_CONTRACT=${name}:failed ${error instanceof Error ? error.message : String(error)}`)
  }
}

function createPlanPayload(args, id = 42, toolCallId = "tool_plan") {
  const query = encodeMessage("CreatePlanRequestQuery", { args, tool_call_id: toolCallId })
  return encodeMessage("AgentServerMessage", {
    interaction_query: { id, create_plan_request_query: query },
  })
}

function planSession(payloads, writes, advertised, workspace, extras = {}) {
  let index = 0
  const frames = {
    next: async () => index < payloads.length
      ? { done: false, value: { flags: 0, payload: payloads[index++] } }
      : { done: true, value: undefined },
  }
  return {
    billing: { key: "run:create-plan-session", prefixTokens: 0 },
    sessionId: extras.sessionId ?? "create-plan-session",
    conversationId: extras.conversationId ?? "create-plan-conversation",
    openCodeSessionId: extras.openCodeSessionId ?? "create-plan-opencode-session",
    stream: {
      write(data) { writes.push(data); return true },
      end() {},
      destroy() {},
      isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => frames }),
    },
    frames,
    pending: new Map(),
    blobs: new Map(),
    displayToolCalls: new Map(),
    toolDescriptors: advertised.map((name) => ({
      name: `opencode-${name}`,
      tool_name: name,
      provider_identifier: "opencode",
    })),
    requestContext: { env: { workspace_paths: [workspace] } },
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    allowTools: true,
    pumpActive: true,
    heartbeat: null,
    nextBridgedExecId: 900_000,
    ...extras,
  }
}

function controller(parts) {
  return {
    desiredSize: null,
    close() {},
    error(error) { throw error },
    enqueue(part) { if (part) parts.push(part) },
  }
}

function textDeltas(parts) {
  return parts.filter((part) => part.type === "text-delta").map((part) => part.delta)
}

await check("parallel-refusal-keeps-write-error", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "create-plan-parallel-"))
  const cacheDir = join(workspace, "cache")
  await mkdir(cacheDir, { recursive: true })
  const previousCache = getHostCacheDirOverride()
  setHostCacheDirOverride(cacheDir)
  resetPlanOperationsForTests()
  resetActiveCursorModesForTests()
  setActiveCursorMode("create-plan-opencode-session", "plan")
  const writes = []
  const parts = []
  const session = planSession([
    encodeMessage("AgentServerMessage", { interaction_update: { tool_requests_listed: { call_count: 2 } } }),
    createPlanPayload({ name: "Parallel", plan: "Save only." }),
    encodeMessage("AgentServerMessage", { interaction_query: {
      id: 43, switch_mode_request_query: encodeMessage("SwitchModeRequestQuery", {
        args: { target_mode_id: "agent", tool_call_id: "switch" },
      }),
    } }),
    encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: {} } }),
  ], writes, ["write", "question"], workspace)
  session.sessionEditsDenied = true
  session.hostAgent = "plan"
  try {
    await pump(session, controller(parts), { textId: "write", reasoningId: "r1" })
    const call = parts.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("missing plan writer")
    if (call.toolName !== "write") throw new Error(`expected write, got ${call.toolName}`)
    if (!session.planReviewDeclined) throw new Error("parallel SwitchMode refusal did not close the execution gate")
    const result = {
      toolCallId: call.toolCallId,
      sessionId: session.sessionId,
      execId: Number(call.toolCallId.split("_").pop()),
      toolName: call.toolName,
      output: "",
      error: "Disk full",
    }
    await deliverContinuationResults(session, [result], { sessionEditsDenied: true })
    const reply = decodeMessage("AgentClientMessage", writes.at(-1)).interaction_response
    const reported = reply?.create_plan_request_response?.result?.error?.error
    if (reported !== result.error) {
      throw new Error(`later result lost its own outcome after a sibling refusal: ${reported}`)
    }
    await pump(session, controller(parts), { textId: "notice", reasoningId: "r2" })
    const notice = "The plan file was not saved: Disk full"
    const deltas = textDeltas(parts)
    if (deltas.length !== 1 || deltas[0] !== notice) {
      throw new Error(`quiet notice lost the later result's outcome: ${JSON.stringify(deltas)}`)
    }
    if (planOperationsFor(session.openCodeSessionId).length !== 0) {
      throw new Error("plan receipt remained after the failed write")
    }
    if (getActiveCursorMode(session.openCodeSessionId) !== "plan") {
      throw new Error("failed write left plan mode")
    }
  } finally {
    sessionManager.close(session, "ordinary-cleanup")
    resetPlanOperationsForTests()
    resetActiveCursorModesForTests()
    setHostCacheDirOverride(previousCache)
    await settleRunSavesForTests()
    await waitForConversationMaintenanceForTests(workspace)
    await rm(workspace, { recursive: true, force: true })
  }
})

await check("close-during-receipt-keeps-terminal-frames", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "create-plan-close-"))
  const cacheDir = join(workspace, "cache")
  await mkdir(cacheDir, { recursive: true })
  const previousCache = getHostCacheDirOverride()
  setHostCacheDirOverride(cacheDir)
  resetPlanOperationsForTests()
  resetActiveCursorModesForTests()
  const writes = []
  const key = "plan-close-turn-ended"
  setActiveCursorMode(key, "plan")
  const session = planSession([
    createPlanPayload({ name: "Quick reply", plan: "Save only." }),
    encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: {} } }),
  ], writes, ["write", "question"], workspace, {
    openCodeSessionId: key,
    conversationId: sessionIdToUuid(key),
    cacheDir,
  })
  let closeResponse
  let ended = false
  session.stream.isClosed = () => ended
  session.stream.onTerminal = (listener) => {
    closeResponse = () => {
      ended = true
      listener({ kind: "remote-clean-close" })
    }
    return () => { closeResponse = undefined }
  }
  const parts = []
  try {
    await pump(session, controller(parts), { textId: "write", reasoningId: "r1" })
    const call = parts.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("missing plan writer")
    const result = {
      toolCallId: call.toolCallId,
      sessionId: session.sessionId,
      execId: Number(call.toolCallId.split("_").pop()),
      toolName: call.toolName,
      output: "",
      error: "Disk full",
    }
    setConversationPersistenceHookForTests((phase) => {
      if (phase !== "before-write") return
      closeResponse?.()
    })
    await deliverContinuationResults(session, [result])
    setConversationPersistenceHookForTests(undefined)
    if (!ended) throw new Error("the probe never closed the stream during receipt cleanup")
    if (session.closed) throw new Error("remote close during post-reply persistence dropped the Run")
    await pump(session, controller(parts), { textId: "notice", reasoningId: "r2" })
    const notice = "The plan file was not saved: Disk full"
    const deltas = textDeltas(parts)
    if (deltas.length !== 1 || deltas[0] !== notice) {
      throw new Error(`queued terminal frames did not settle the later result: ${JSON.stringify(deltas)}`)
    }
    const settled = sessionManager.settledResult(key, result)
    if (settled?.notice !== notice) {
      throw new Error(`settled notice was ${settled?.notice ?? "missing"}`)
    }
  } finally {
    setConversationPersistenceHookForTests(undefined)
    sessionManager.close(session, "ordinary-cleanup")
    resetPlanOperationsForTests()
    resetActiveCursorModesForTests()
    setHostCacheDirOverride(previousCache)
    await settleRunSavesForTests()
    await waitForConversationMaintenanceForTests(cacheDir)
    await rm(workspace, { recursive: true, force: true })
  }
})

console.log(`REVIEW_CONTRACT_COMPLETE=CREATE_PLAN_CONTRACTS:${failed ? "failed" : "passed"}`)
process.exitCode = failed ? 1 : 0
