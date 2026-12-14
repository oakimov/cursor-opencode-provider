import { createServer, type Socket } from "node:net"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { decodeMessageSparse } from "../protocol/messages.js"
import { decodeWorker } from "../protocol/worker-messages.js"
import type { BridgeRequest } from "./bridge-client.js"
import { WorkerConnectError } from "./connect-errors.js"

export type DebugMode = "observe" | "intercept"
export type WorkerDebug = Awaited<ReturnType<typeof openWorkerDebug>>
type Fields = Record<string, unknown>
type Pending = { line: string; decide: (decision: string) => void }

function payload(request: BridgeRequest, response?: Uint8Array): Fields {
  const data = response ?? request.data
  if (!data.length || request.service === "agent.v1.LifecycleService") return {}
  if (data.length > 1024 * 1024) return { truncated: true, bytes: data.length }
  try {
    if (request.service === "agent.v1.ExecService" && request.method === "Exec") {
      return decodeMessageSparse(response ? "ExecStreamElement" : "ExecServerMessage", data)
    }
    const type = request.method + (response ? "Response" : "Request")
    if (request.method === "GetDiff" || request.method === "BatchGetDiff") return decodeMessageSparse(type, data)
    return decodeWorker(type, data)
  } catch {
    return { undecodedBytes: data.length }
  }
}

// Never serialize registration, headers, claim configuration or environment values.
// Commands, file text and program output are sensitive even after this filtering.
function preview(value: unknown): unknown {
  try {
    const json = JSON.stringify(value, (key, item) => {
      if (/^(env|environment|environment_variables|.*config_json|.*token.*|.*password.*|.*secret.*|authorization|api_key)$/i.test(key)) return "[redacted]"
      if (item instanceof Uint8Array) return { bytes: item.length }
      if (item?.type === "Buffer" && Array.isArray(item.data)) return { bytes: item.data.length }
      return item
    })
    return json.length > 65536 ? { truncated: true, prefix: json.slice(0, 65536) } : JSON.parse(json)
  } catch { return { unavailable: true } }
}

export function debugCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (code === "rpc.unavailable") return code
  return typeof code === "string" && /^[a-z_0-9]{1,48}$/i.test(code) ? code : "internal"
}

/** One local observer. Commands can only decide an existing ticket, never dispatch work. */
export async function openWorkerDebug(mode: DebugMode, log = (line: string) => console.error(line), timeoutMs = 60_000) {
  if (process.platform === "win32") throw new Error("Worker debugging requires Unix domain sockets")
  const dir = mkdtempSync(path.join(tmpdir(), "cw-"))
  const socketPath = path.join(dir, "s")
  let client: Socket | undefined
  let next = 0
  let state = "starting"
  const pending = new Map<number, Pending>()
  function send(line: string) {
    if (!client || client.destroyed) return
    if (client.writableLength + Buffer.byteLength(line) > 2 ** 20) client.destroy()
    else client.write(line)
  }
  function event(event: string, fields: Fields = {}, detail?: unknown) {
    const summary = { time: new Date().toISOString(), event, ...fields }
    log(JSON.stringify(summary))
    const line = JSON.stringify(detail === undefined ? summary : { ...summary, detail: preview(detail) }) + "\n"
    send(line)
    return line
  }
  function disconnect() {
    client?.destroy()
    client = undefined
    for (const entry of pending.values()) entry.decide("disconnected")
  }
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy())
    if (client) return socket.destroy()
    client = socket
    socket.on("close", () => { if (client === socket) disconnect() })
    event("attached", { mode, state, pending: pending.size })
    for (const { line } of pending.values()) send(line)
    let input = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => {
      input += chunk
      if (input.length > 4096) return socket.destroy()
      while (input.includes("\n")) {
        const end = input.indexOf("\n")
        const match = /^(allow|deny) ([1-9]\d*)$/.exec(input.slice(0, end).trim())
        input = input.slice(end + 1)
        const entry = match && pending.get(Number(match[2]))
        if (match && entry && client === socket && !socket.destroyed) entry.decide(match[1]!)
        else send('{"event":"invalid-decision"}\n')
      }
    })
  })
  try {
    if (Buffer.byteLength(socketPath) > 103) throw new Error("Choose a shorter TMPDIR for the worker debug socket")
    chmodSync(dir, 0o700)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(socketPath, () => { server.off("error", reject); resolve() })
    })
    server.on("error", (error) => { disconnect(); event("socket-error", { code: debugCode(error) }) })
    chmodSync(socketPath, 0o600)
    event("listening", { mode, socket: socketPath })
  } catch (error) {
    server.close()
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return {
    socketPath,
    event,
    connection(stage: string, fields?: Fields) {
      state = stage
      event(stage, fields)
    },
    async before(request: BridgeRequest, signal: AbortSignal) {
      signal.throwIfAborted()
      const fields = { id: request.id, bcId: request.bcId, service: request.service, method: request.method, bytes: request.data.length }
      if (mode === "observe") {
        event("dispatch", fields, client ? payload(request) : undefined)
        return
      }
      if (pending.size >= 16) throw new WorkerConnectError("resource_exhausted", "Too many pending debug decisions")
      const ticket = ++next
      const line = event("paused", { ...fields, ticket, timeoutMs }, payload(request))
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => decide("timeout"), timeoutMs)
        const cancel = () => decide("cancelled")
        function decide(decision: string) {
          if (!pending.delete(ticket)) return
          clearTimeout(timer)
          signal.removeEventListener("abort", cancel)
          event("decision", { id: request.id, ticket, decision })
          if (decision === "allow") resolve()
          else reject(new WorkerConnectError(decision === "cancelled" ? "canceled" : "permission_denied", "Worker debugger refused request"))
        }
        pending.set(ticket, { line, decide })
        signal.addEventListener("abort", cancel, { once: true })
        if (signal.aborted) cancel()
      })
      signal.throwIfAborted()
      event("dispatch", { id: request.id, ticket })
    },
    result(request: BridgeRequest, bytes: Uint8Array) {
      event("result", { id: request.id, bytes: bytes.length }, client ? payload(request, bytes) : undefined)
    },
    async close() {
      disconnect()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
