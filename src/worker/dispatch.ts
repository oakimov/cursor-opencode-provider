import { setTimeout as wait } from "node:timers/promises"
import { buildGitDiffUnavailableMessages } from "../protocol/git-diff.js"
import { decodeMessageSparse, encodeMessage } from "../protocol/messages.js"
import { OPENCODE_2_TOOL_DIALECT, buildExecClientMessages, buildMcpStateResult, buildExecStreamClose, buildRequestContextResult, parseExecServerMessage, rejectPartialReadMutation, toolsToDescriptors } from "../protocol/tools.js"
import {
  asBytes,
  decodeWorker,
  encodeWorker,
} from "../protocol/worker-messages.js"
import type { WorkerDebug } from "./debug.js"
import { WorkerConnectError } from "./connect-errors.js"
import type { BridgeReply, BridgeRequest, BridgeStop } from "./bridge-client.js"
import { CLAIM_MISMATCH_LEGACY, CLAIM_MISMATCH_MESSAGE, CLAIM_MISMATCH_REASON } from "./pool.js"
import type { WorkerHostApi } from "../opencode2/worker-host.js"

const DISABLED: Record<string, string> = {
  OpenDesktopSession: "desktop_not_enabled",
  PrefetchCursorServer: "cursor_server_not_enabled",
  StartCursorServer: "cursor_server_not_enabled",
  OpenCursorServerConnection: "cursor_server_not_enabled",
  ServeAgentStores: "agent_store_not_enabled",
  OpenBoxPortConnection: "box_port_not_enabled",
}

export function createBridgeHandler(api: WorkerHostApi, options: {
  debug?: WorkerDebug
  permissionMode?: "unattended" | "interactive"
  agent?: string
  permissions?: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[]
  /** Pool workers serve one agent. A second id is refused. */
  exclusive?: boolean
  /** Extra workspace roots passed into each claim. */
  folders?: string[]
} = {}): {
  handle: (request: BridgeRequest, signal: AbortSignal) => Promise<BridgeReply>
  claims: () => string[]
  cancelController: (id: string) => Promise<void>
  disconnect: () => Promise<void>
  close: () => Promise<void>
} {
  const claims = new Map<string, AbortController>()
  const controllers = new Map<string, string>()
  let lifecycleTail = Promise.resolve()
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = lifecycleTail.then(operation)
    lifecycleTail = next.then(() => undefined, () => undefined)
    return next
  }
  const close = () => enqueue(async () => {
    await Promise.all([...claims.keys()].map((bcId) => releaseClaim(api, claims, bcId)))
    controllers.clear()
  })
  // Controller bindings are scoped to one bridge connection. A shared
  // session can have more than one live controller. A pool keeps its
  // exclusive claim across a disconnect until an explicit release/reset.
  const detach = async (id: string): Promise<void> => {
    const bcId = controllers.get(id)
    controllers.delete(id)
    if (bcId && !options.exclusive && ![...controllers.values()].includes(bcId)) {
      await releaseClaim(api, claims, bcId)
    }
  }
  const cancelController = (id: string) => enqueue(() => detach(id))
  const disconnect = () => enqueue(async () => {
    controllers.clear()
    if (!options.exclusive) await Promise.all([...claims.keys()].map((bcId) => releaseClaim(api, claims, bcId)))
  })
  const handle = async (request: BridgeRequest, signal: AbortSignal): Promise<BridgeReply> => {
    const key = `${request.service}/${request.method}`
    // Cursor CLI binds a successful claim to the controller prefix of
    // request ids. Subsequent requests can omit Frame.bc_id.
    const controller = request.id.includes("/") ? request.id.split("/", 1)[0] : undefined
    if (request.service === "agent.v1.LifecycleService") return enqueue(async () => {
      signal.throwIfAborted()
      const owner = controller ? controllers.get(controller) : undefined
      const reply = await lifecycle(api, claims, request, options, signal)
      if (reply.kind === "unary" && request.method === "ClaimWorker") {
        const { bc_id } = decodeWorker<{ bc_id: string }>("ClaimWorkerRequest", request.data)
        if (controller) {
          if (owner && owner !== bc_id.trim()) await detach(controller)
          controllers.set(controller, bc_id.trim())
        }
      }
      for (const [owner, id] of controllers) if (!claims.has(id)) controllers.delete(owner)
      return reply
    })
    await lifecycleTail
    signal.throwIfAborted()
    const bound = controller && controllers.get(controller)
    if (bound && request.bcId && bound !== request.bcId) {
      throw new WorkerConnectError("permission_denied", "Request does not match the controller claim")
    }
    const bcId = bound || request.bcId
    const probe = request.service === "agent.v1.ControlService" && ["Ping", "GetCapabilities"].includes(request.method)
    const lifetime = claims.get(bcId)
    if (!lifetime && !probe) {
      throw new WorkerConnectError("failed_precondition", "Worker request has no active claim")
    }
    request = { ...request, bcId }
    if (!probe && lifetime) {
      signal = AbortSignal.any([signal, lifetime.signal])
      if (options.debug) await options.debug.before(request, signal)
      signal.throwIfAborted()
    }
    if (request.service === "agent.v1.ExecService" && request.method === "Exec") {
      return { kind: "stream", items: execStream(api, request, signal) }
    }
    if (request.service === "agent.v1.ExecService" && request.method === "ReadFile") {
      return { kind: "stream", items: readFileStream(api, request, signal) }
    }
    if (request.service === "agent.v1.ControlService") return control(api, request, signal)
    throw new WorkerConnectError("unimplemented", `Worker method ${key} is not implemented`)
  }
  return { handle, close, cancelController, disconnect, claims: () => [...claims.keys()] }
}

function unary(typeName: string, message: Record<string, unknown>, stopAfter?: BridgeStop): BridgeReply {
  return { kind: "unary", data: encodeWorker(typeName, message), ...(stopAfter ? { stopAfter } : {}) }
}

async function releaseClaim(api: WorkerHostApi, claims: Map<string, AbortController>, bcId: string): Promise<void> {
  const lifetime = claims.get(bcId)
  claims.delete(bcId)
  lifetime?.abort()
  await api.claimClose({ bcId, archive: true })
}

async function lifecycle(
  api: WorkerHostApi,
  claims: Map<string, AbortController>,
  request: BridgeRequest,
  options: {
    permissionMode?: "unattended" | "interactive"
    agent?: string
    permissions?: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[]
    exclusive?: boolean
    folders?: string[]
  },
  signal: AbortSignal,
): Promise<BridgeReply> {
  if (Object.hasOwn(DISABLED, request.method)) {
    return unary("DisabledSessionResponse", { accepted: false, unavailable_reason: DISABLED[request.method] })
  }
  if (request.method === "ClaimWorker") {
    const body = decodeWorker<Record<string, unknown>>("ClaimWorkerRequest", request.data)
    const bcId = String(body.bc_id ?? "").trim()
    if (!bcId) return { kind: "reject-claim", reason: "bc_id is required" }
    const repoUrls = Array.isArray(body.repo_urls) ? body.repo_urls.filter((url): url is string => typeof url === "string") : []
    if (options.exclusive) {
      const held = [...claims.keys()]
      if (held.length > 0 && !held.includes(bcId)) {
        return {
          kind: "reject-claim",
          reason: CLAIM_MISMATCH_REASON,
          message: CLAIM_MISMATCH_MESSAGE,
          legacyMarker: CLAIM_MISMATCH_LEGACY,
        }
      }
    }
    try {
      await api.claimOpen({
        bcId,
        displayName: String(body.surface ?? ""),
        agent: options.agent,
        permissionMode: options.permissionMode,
        permissions: options.permissions,
        folders: options.folders,
        repoUrls,
      })
      if (signal.aborted && !claims.has(bcId)) await api.claimClose({ bcId, archive: true })
      signal.throwIfAborted()
      if (!claims.has(bcId)) claims.set(bcId, new AbortController())
      return unary("Empty", {})
    } catch (error) {
      return { kind: "reject-claim", reason: error instanceof Error ? error.message : "Claim rejected" }
    }
  }
  if (request.method === "ReleaseWorker") {
    // ReleaseWorker targets the worker, not a controller. Only a pool
    // worker holds an exclusive bc_id. A stale targeted release is ignored.
    const { bc_id } = decodeWorker<{ bc_id?: string }>("ReleaseWorkerRequest", request.data)
    if (bc_id && (!options.exclusive || !claims.has(bc_id))) return unary("Empty", {})
    for (const held of claims.keys()) await releaseClaim(api, claims, held)
    return unary("Empty", {}, "release")
  }
  if (request.method === "ResetInstance") {
    const held = [...claims.keys()]
    for (const bcId of held) await releaseClaim(api, claims, bcId)
    return unary("Empty", {}, options.exclusive && held.length > 0 ? "reset" : undefined)
  }
  if (request.method === "RenewInstance") return unary("Empty", {}, options.exclusive ? "renew" : undefined)
  throw new WorkerConnectError("unimplemented", `Lifecycle method ${request.method} is not implemented`)
}

async function* execStream(api: WorkerHostApi, request: BridgeRequest, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const message = decodeMessageSparse<Record<string, unknown>>("ExecServerMessage", request.data)
  const id = Number(message.id ?? 0)
  signal.throwIfAborted()
  if (message.git_diff_request) {
    // Exec #44 uses a control throw on failure. ControlService.GetDiff
    // has a different envelope but the same permission and size checks.
    try {
      const { result } = await getDiff(api, request.bcId, message.git_diff_request as Record<string, unknown>)
      signal.throwIfAborted()
      yield execElement({ id, exec_id: message.exec_id, git_diff_response: result })
    } catch (error) {
      signal.throwIfAborted()
      const reason = error instanceof WorkerConnectError ? error.message : "Worker Git diff failed"
      yield* elementsFromAgentFrames(buildGitDiffUnavailableMessages(id, reason))
      return
    }
    yield* elementsFromAgentFrames([buildExecStreamClose(id)])
    return
  }
  if (message.mcp_state_exec_args) {
    const { tools } = await api.control({ bcId: request.bcId, op: "toolDescriptors" })
    if (!Array.isArray(tools)) throw new WorkerConnectError("unavailable", "Missing worker tool descriptors")
    const result = buildMcpStateResult(id, message.mcp_state_exec_args as Record<string, unknown>, toolsToDescriptors(tools))
    yield* elementsFromAgentFrames([result, buildExecStreamClose(id)], String(message.exec_id ?? ""))
    return
  }
  if (message.request_context_args) {
    const context = await api.control({ bcId: request.bcId, op: "requestContext" })
    const result = buildRequestContextResult(id, (context.requestContext ?? {}) as Record<string, unknown>)
    yield* elementsFromAgentFrames([result, buildExecStreamClose(id)], String(message.exec_id ?? ""))
    return
  }
  const parsed = parseExecServerMessage({ ...message, id }, OPENCODE_2_TOOL_DIALECT)
  if (!parsed) throw new WorkerConnectError("unimplemented", "Exec variant is not supported on this worker")
  if (signal.aborted) return
  rejectPartialReadMutation(parsed)
  if (message.refuse_unread_changes && ["write", "edit"].includes(parsed.toolName)) {
    parsed.localError = "This worker cannot verify the previously read revision. No change was made."
  }
  if (parsed.resultField === "background_shell_spawn_result" || parsed.args.background === true) {
    parsed.localError = "This worker does not own detached shell jobs."
  }
  if (parsed.resultField === "shell_stream" && !parsed.localError) {
    const command = String(parsed.args.command ?? "")
    yield* shellStreamElements(api, request.bcId, id, parsed.execId, {
      command,
      cwd: typeof parsed.args.workdir === "string" ? parsed.args.workdir : undefined,
      shell: true,
      timeoutMs: Number(parsed.args.timeout) || undefined,
    }, signal)
    return
  }
  const workspace = (await api.ping()).workspaceDir
  signal.throwIfAborted()
  if (parsed.resultMetadata?.binaryWriteBytes) {
    throw new WorkerConnectError("unimplemented", "Binary exec writes require image staging")
  }
  const executed = parsed.localError
    ? undefined
    : await api.execTool({
      bcId: request.bcId,
      requestId: request.id,
      tool: parsed.toolName,
      input: parsed.args,
    }, signal)
  if (executed?.ok && parsed.resultField === "write_result" && typeof parsed.args.content === "string") {
    const content = parsed.args.content
    yield execElement({
      id, exec_id: parsed.execId,
      write_result: { success: {
        path: parsed.args.path,
        lines_created: content.length ? content.split("\n").length : 0,
        file_size: Buffer.byteLength(content),
      } },
    })
    yield* elementsFromAgentFrames([buildExecStreamClose(id)])
    return
  }
  const shell = parsed.toolName === "shell" && executed?.ok && executed.output && typeof executed.output === "object"
    ? executed.output as { output?: unknown; exitCode?: unknown }
    : undefined
  const exitCode = typeof shell?.exitCode === "number" ? shell.exitCode : undefined
  const output = typeof shell?.output === "string" ? shell.output : executed?.ok ? rendered(executed.output, executed.content) : ""
  const frames = buildExecClientMessages({
    shellOutcome: exitCode === undefined ? undefined : { kind: "exit", code: exitCode },
    execId: parsed.id,
    resultField: parsed.resultField,
    output,
    toolName: parsed.toolName,
    resultMetadata: parsed.resultMetadata,
    workspaceRoot: workspace,
    error: parsed.localError ?? (executed && !executed.ok ? executed.message
      : exitCode && parsed.resultField === "delete_result" ? `Delete failed with exit code ${exitCode}` : undefined),
    refusal: executed && !executed.ok && executed.kind === "permission_denied" ? "permission_denied" : undefined,
  })
  yield* elementsFromAgentFrames(frames, parsed.execId)
}

async function* readFileStream(api: WorkerHostApi, request: BridgeRequest, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const body = decodeWorker<Record<string, unknown>>("ReadFileRequest", request.data)
  const file = await api.readFile({
    bcId: request.bcId,
    path: String(body.path ?? ""),
    offset: String(body.offset ?? "0"),
    length: String(body.length ?? "0"),
    maxBytes: String(body.max_bytes ?? "0"),
  }, signal)
  const bytes = Buffer.from(file.dataBase64, "base64")
  yield encodeWorker("ReadFileResponse", { header: { size: file.size, real_path: file.realPath } })
  for (let offset = 0; offset < bytes.length; offset += 65_536) {
    if (signal.aborted) return
    yield encodeWorker("ReadFileResponse", { chunk: bytes.subarray(offset, offset + 65_536) })
  }
  yield encodeWorker("ReadFileResponse", {
    complete: { size: String(bytes.length), sha256: Buffer.from(file.sha256Base64, "base64") },
  })
}

async function getDiff(api: WorkerHostApi, bcId: string, request: Record<string, unknown>) {
  const result = await api.control({ bcId, op: "getDiff", cwd: request.cwd, request })
  const data = encodeMessage("GetDiffResponse", result)
  const cap = Number(request.max_response_bytes)
  if (cap > 0 && data.length > cap) throw new WorkerConnectError("resource_exhausted", "Diff exceeds the requested limit")
  return { data, result }
}

async function control(api: WorkerHostApi, request: BridgeRequest, signal: AbortSignal): Promise<BridgeReply> {
  const bcId = request.bcId
  switch (request.method) {
    case "Ping":
      await api.ping()
      return unary("Empty", {})
    case "GetCapabilities":
      return unary("GetCapabilitiesResponse", { machine_capabilities: { tokens: [] } })
    case "Exec":
      return { kind: "stream", items: controlExec(api, request, signal) }
    case "ExportFile":
      return { kind: "stream", items: exportFile(api, request, signal) }
    case "ListArtifacts": {
      const body = decodeWorker<{ extra_paths?: string[] }>("ListArtifactsRequest", request.data)
      const result = await api.control({ bcId, op: "listArtifacts", extraPaths: body.extra_paths ?? [] })
      return unary("ListArtifactsResponse", result)
    }
    case "ListDirectory": {
      const body = decodeWorker<Record<string, unknown>>("ListDirectoryRequest", request.data)
      const result = await api.control({ bcId, op: "listDirectory", path: body.path ?? "", includeHidden: body.include_hidden === true })
      return unary("ListDirectoryResponse", { entries: result.entries ?? [] })
    }
    case "ReadTextFile": {
      const body = decodeWorker<Record<string, unknown>>("ReadTextFileRequest", request.data)
      const result = await api.control({ bcId, op: "readTextFile", path: body.path ?? "" })
      return unary("ReadTextFileResponse", { content: String(result.content ?? "") })
    }
    case "WriteTextFile": {
      const body = decodeWorker<Record<string, unknown>>("WriteTextFileRequest", request.data)
      await api.control({ bcId, op: "writeTextFile", path: body.path ?? "", content: body.content ?? "" })
      return unary("WriteTextFileResponse", {})
    }
    case "ReadBinaryFile": {
      const body = decodeWorker<Record<string, unknown>>("ReadBinaryFileRequest", request.data)
      const result = await api.control({ bcId, op: "readBinaryFile", path: body.path ?? "" })
      return unary("ReadBinaryFileResponse", { content: Buffer.from(String(result.contentBase64 ?? ""), "base64") })
    }
    case "WriteBinaryFile": {
      const body = decodeWorker<Record<string, unknown>>("WriteBinaryFileRequest", request.data)
      const content = asBytes(body.content)
      await api.control({
        bcId,
        op: "writeBinaryFile",
        path: body.path ?? "",
        contentBase64: Buffer.from(content).toString("base64"),
      })
      return unary("WriteBinaryFileResponse", {})
    }
    case "GetDiff": {
      const body = decodeMessageSparse<Record<string, unknown>>("GetDiffRequest", request.data)
      const { data } = await getDiff(api, bcId, body)
      return { kind: "unary", data }
    }
    case "BatchGetDiff": {
      const body = decodeMessageSparse<{ items?: Record<string, unknown>[] }>("BatchGetDiffRequest", request.data)
      const results = []
      for (const [index, item] of (body.items ?? []).entries()) {
        signal.throwIfAborted()
        try {
          const request = item.diff_request as Record<string, unknown> | undefined
          if (!request) throw new WorkerConnectError("invalid_argument", "Missing diff request")
          const { result: diff } = await getDiff(api, bcId, request)
          results.push({ item_index: index, diff, failed_branches: item.fetch_branches ?? [] })
        } catch (error) {
          results.push({
            item_index: index,
            error: { kind: 2, message: error instanceof Error ? error.message : "diff failed" },
          })
        }
      }
      return { kind: "unary", data: encodeMessage("BatchGetDiffResponse", { results }) }
    }
    case "GetWorkspaceChangesHash": {
      const body = decodeWorker<Record<string, unknown>>("GetWorkspaceChangesHashRequest", request.data)
      const result = await api.control({ bcId, op: "workspaceHash", cwd: body.root_path, baseRef: body.base_ref ?? "" })
      return unary("GetWorkspaceChangesHashResponse", { hash: String(result.hash ?? "") })
    }
    case "GetResourceUsage": {
      const result = await api.control({ bcId, op: "resourceUsage" })
      return unary("GetResourceUsageResponse", result)
    }
    case "AddWorkspaceFolder": {
      const body = decodeWorker<Record<string, unknown>>("AddWorkspaceFolderRequest", request.data)
      const result = await api.control({ bcId, op: "addWorkspaceFolder", path: body.path ?? "" })
      return unary("AddWorkspaceFolderResponse", result)
    }
    case "ReloadAgentSkills":
      await api.control({ bcId, op: "reloadSkills" })
      return unary("ReloadAgentSkillsResponse", {})
    case "ReloadPlugins":
      await api.control({ bcId, op: "reloadPlugins" })
      return unary("ReloadPluginsResponse", {})
    case "LoadMcpServers":
      await api.control({ bcId, op: "loadMcp" })
      return unary("LoadMcpServersResponse", { loaded_server_names: [] })
    case "UnloadMcpServers": {
      const body = decodeWorker<Record<string, unknown>>("UnloadMcpServersRequest", request.data)
      const result = await api.control({ bcId, op: "unloadMcp", serverNames: body.server_names ?? [] })
      return unary("UnloadMcpServersResponse", result)
    }
    case "UpdateEnvironmentVariables": {
      const body = decodeWorker<Record<string, unknown>>("UpdateEnvironmentVariablesRequest", request.data)
      if (body.run_scoped_overlay || body.restore_previous_values) {
        throw new WorkerConnectError("unimplemented", "Run-scoped environment changes are unavailable")
      }
      const result = await api.control({ bcId, op: "updateEnv", env: body.env ?? {}, replace: body.replace === true })
      return unary("UpdateEnvironmentVariablesResponse", result)
    }
    case "GetMcpRefreshTokens":
      return unary("GetMcpRefreshTokensResponse", { refresh_tokens: {} })
    default:
      throw new WorkerConnectError("unimplemented", `Control method ${request.method} is not implemented`)
  }
}

async function* controlExec(api: WorkerHostApi, request: BridgeRequest, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const body = decodeWorker<Record<string, unknown>>("ExecRequest", request.data)
  const opened = await api.shellOpen({
    bcId: request.bcId,
    command: String(body.command ?? ""),
    args: Array.isArray(body.args) ? body.args.map(String) : [],
    cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    env: body.environment && typeof body.environment === "object" ? body.environment as Record<string, string> : undefined,
    shell: false,
  }, signal)
  let finished = false
  try {
    while (!signal.aborted) {
      const page = await api.shellPoll({ bcId: request.bcId, runId: opened.runId })
      for (const chunk of page.chunks) {
        if (chunk.stream === "stderr") yield encodeWorker("ExecResponse", { stderr_event: { data: chunk.data } })
        else if (chunk.data) yield encodeWorker("ExecResponse", { stdout_event: { data: chunk.data } })
      }
      if (page.done) {
        finished = true
        yield encodeWorker("ExecResponse", { exit_event: { exit_code: page.exitCode ?? 1 } })
        return
      }
      await shellPause(signal)
    }
  } finally {
    if (!finished) await api.shellCancel({ bcId: request.bcId, runId: opened.runId }).catch(() => undefined)
  }
}

async function* shellStreamElements(
  api: WorkerHostApi,
  bcId: string,
  id: number,
  execId: string | undefined,
  input: { command: string; cwd?: string; shell: boolean; timeoutMs?: number },
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const opened = await api.shellOpen({ bcId, ...input }, signal)
  let finished = false
  try {
    yield execElement({ id, exec_id: execId, shell_stream: { start: {} } })
    while (!signal.aborted) {
      const page = await api.shellPoll({ bcId, runId: opened.runId })
      for (const chunk of page.chunks) {
        if (!chunk.data) continue
        yield execElement({
          id,
          exec_id: execId,
          shell_stream: chunk.stream === "stderr" ? { stderr: { data: chunk.data } } : { stdout: { data: chunk.data } },
        })
      }
      if (page.done) {
        finished = true
        yield execElement({
          id,
          exec_id: execId,
          shell_stream: { exit: { code: page.exitCode ?? 1, cwd: input.cwd ?? "", aborted: signal.aborted } },
        })
        yield* elementsFromAgentFrames([buildExecStreamClose(id)])
        return
      }
      await shellPause(signal)
    }
  } finally {
    if (!finished) await api.shellCancel({ bcId, runId: opened.runId }).catch(() => undefined)
  }
}

async function shellPause(signal: AbortSignal): Promise<void> {
  await wait(20, undefined, { signal }).catch((error) => { if (!signal.aborted) throw error })
}

async function* exportFile(api: WorkerHostApi, request: BridgeRequest, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const body = decodeWorker<Record<string, unknown>>("ExportFileRequest", request.data)
  const file = await api.readFile({ bcId: request.bcId, path: String(body.path ?? "") }, signal)
  const bytes = Buffer.from(file.dataBase64, "base64")
  for (let offset = 0; offset < bytes.length; offset += 65_536) {
    yield encodeWorker("ExportFileResponse", { content_chunk: bytes.subarray(offset, offset + 65_536) })
  }
  yield encodeWorker("ExportFileResponse", { metadata: { total_bytes: String(bytes.length) } })
}

function execElement(message: Record<string, unknown>): Uint8Array {
  return encodeMessage("ExecStreamElement", { exec_client_message: message })
}

async function* elementsFromAgentFrames(frames: Uint8Array[], execId?: string): AsyncGenerator<Uint8Array> {
  for (const frame of frames) {
    const decoded = decodeMessageSparse<Record<string, unknown>>("AgentClientMessage", frame)
    const client = decoded.exec_client_message
    if (client && typeof client === "object") {
      yield execElement({ ...client, ...(execId ? { exec_id: execId } : {}) })
    } else if (decoded.exec_client_control_message) {
      yield encodeMessage("ExecStreamElement", { exec_client_control_message: decoded.exec_client_control_message })
    }
  }
}

function rendered(output: unknown, content: unknown): string {
  if (typeof content === "string") return content
  if (typeof output === "string") return output
  if (output === undefined) return ""
  return JSON.stringify(output)
}
