import os from "node:os"
import { debugCode, type WorkerDebug } from "./debug.js"
import { execFile } from "node:child_process"
import { createCursorChecksumHeader } from "../protocol/checksum.js"
import { getDeviceIds } from "../protocol/device-id.js"
import { resolveClientVersion } from "../protocol/client-version.js"
import {
  EXIT_CLAIM_RESET,
  EXIT_RELEASED_BY_BRIDGE,
  EXIT_USER_SIGNAL,
  FRAME_KIND_ERROR,
  FRAME_KIND_REQUEST,
  FRAME_KIND_RESPONSE,
  decodeWorker,
  encodeWorker,
} from "../protocol/worker-messages.js"
import { claimRejectionPayload, connectErrorPayload, WorkerConnectError } from "./errors.js"
import { createHealthSampler } from "./health.js"
import { openBridgeStream, type BridgeBytes, type ConnectEnd, type ProxyEnv } from "./transport.js"

const CONNECT_TIMEOUT_MS = 30_000
const HEARTBEAT_MS = 30_000
const SILENCE_MS = 90_000
const GOODBYE_MS = 1_000

export type WorkerRegistration = {
  endpoint: string
  token: string
  workspace: string
  workerId: string
  displayName: string
  idleTimeoutSec: number
  ghostMode: boolean
  labels: ReadonlyArray<{ key: string; value: string }>
  repositoryUrls: readonly string[]
  /** Roots registered with the bridge. Defaults to 1. */
  workspaceCount?: number
  /** My Machines sends shared assignment. Pool workers omit it. */
  sharedAssignment?: boolean
  /** Exclusive claim held across a reconnect. */
  claimedBcId?: string
  env?: ProxyEnv
}

export type BridgeRequest = {
  id: string
  service: string
  method: string
  data: Uint8Array
  bcId: string
}

export type BridgeStop = "release" | "reset" | "renew"

export type BridgeReply =
  | { kind: "unary"; data: Uint8Array; stopAfter?: BridgeStop }
  | { kind: "stream"; items: AsyncIterable<Uint8Array> }
  | { kind: "reject-claim"; reason: string; message?: string; legacyMarker?: string }

export type BridgeClientOptions = {
  debug?: WorkerDebug
  registration: WorkerRegistration
  handle: (request: BridgeRequest, signal: AbortSignal) => Promise<BridgeReply>
  open?: typeof openBridgeStream
  heartbeatMs?: number
  silenceMs?: number
  connectTimeoutMs?: number
  signal?: AbortSignal
  onConnected?: (connected: boolean) => void
  onCancelController?: (id: string) => Promise<void>
  onDisconnect?: () => Promise<void>
  /** Called after Cursor rejects the bearer token, before the next attempt. */
  refreshToken?: () => Promise<string>
  /** Re-read a claim session token before each connection. */
  reloadToken?: () => Promise<string>
}

export async function runBridgeClient(options: BridgeClientOptions): Promise<void> {
  if (options.signal?.aborted) return
  const stop = new AbortController()
  const goodbye = { code: EXIT_USER_SIGNAL }
  const onAbort = () => stop.abort()
  options.signal?.addEventListener("abort", onAbort)
  let retry = 0
  let unimplemented = 0
  let authAttempts = 0
  let inflight = 0
  const health = createHealthSampler(() => inflight)
  const suspend = { ms: 0 }
  let lastTick = Date.now()
  const tick = setInterval(() => {
    const now = Date.now()
    const gap = now - lastTick
    if (gap >= 30_000) suspend.ms = gap
    lastTick = now
  }, 1_000)
  try {
    while (!stop.signal.aborted) {
      const started = Date.now()
      try {
        options.debug?.connection("connecting", { retry })
        await runOnce(options, stop.signal, health.sample, (count) => { inflight = count }, suspend, goodbye, () => stop.abort())
        if (stop.signal.aborted) break
        if (Date.now() - started >= 30_000) {
          retry = 0
          unimplemented = 0
          authAttempts = 0
        }
        const delayMs = Math.round(backoff(retry))
        options.debug?.connection("reconnecting", { delayMs })
        await waitOrStop(delayMs, stop.signal)
        retry += 1
      } catch (error) {
        if (stop.signal.aborted) break
        const kind = classify(error)
        options.debug?.connection("connection-error", { kind, code: debugCode(error) })
        if (kind === "unimplemented") {
          unimplemented += 1
          if (unimplemented >= 5) {
            throw new WorkerConnectError("unimplemented", "Private workers are not enabled for this account")
          }
        } else if (kind === "unauthenticated") {
          authAttempts += 1
          if (authAttempts >= 3) throw error
          options.debug?.event("refresh", { attempt: authAttempts })
          if (options.refreshToken) options.registration.token = await options.refreshToken()
        } else if (kind === "stop") {
          throw error
        } else {
          unimplemented = 0
        }
        const delayMs = Math.round(backoff(retry))
        options.debug?.connection("reconnecting", { delayMs })
        await waitOrStop(delayMs, stop.signal)
        retry += 1
      }
    }
  } finally {
    clearInterval(tick)
    options.signal?.removeEventListener("abort", onAbort)
    health.stop()
    options.onConnected?.(false)
  }
}

type Sample = ReturnType<ReturnType<typeof createHealthSampler>["sample"]>

async function runOnce(
  options: BridgeClientOptions,
  stop: AbortSignal,
  sample: () => Sample,
  setInflight: (count: number) => void,
  suspend: { ms: number },
  goodbye: { code: number },
  halt: () => void,
): Promise<void> {
  const resumed = suspend.ms >= 30_000 ? suspend.ms : undefined
  suspend.ms = 0
  if (options.reloadToken) options.registration.token = await options.reloadToken()
  const headers = await registrationHeaders(options.registration, resumed)
  const open = options.open ?? openBridgeStream
  if (stop.aborted) return
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const stream = await open({
    endpoint: options.registration.endpoint,
    headers,
    env: options.registration.env,
    onResponse: (status) => { options.debug?.event("bridge-http", { status }) },
    signal: AbortSignal.any([stop, AbortSignal.timeout(connectTimeoutMs)]),
  })
  const silenceMs = options.silenceMs ?? silenceDefault()
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS
  let connected = false
  let saidGoodbye = false
  let lastInbound = Date.now()
  let inflight = 0
  const tasks = new Set<Promise<void>>()
  const active = new Map<string, AbortController>()
  const connecting = setTimeout(() => {
    options.debug?.event("connect-timeout")
    stream.close()
  }, connectTimeoutMs)
  const silence = setInterval(() => {
    if (Date.now() - lastInbound >= silenceMs) {
      options.debug?.event("silence-timeout", { silenceMs })
      stream.close()
    }
  }, Math.min(10_000, silenceMs))
  const heartbeat = setInterval(() => {
    if (!connected) return
    const silenceMs = Date.now() - lastInbound
    void send(stream, {
      id: "heartbeat",
      kind: FRAME_KIND_RESPONSE,
      worker_health: sample(),
    }).then(() => {
      options.debug?.event("heartbeat", { direction: "out", inflight, silenceMs })
    }).catch((error) => {
      options.debug?.event("heartbeat-error", { code: debugCode(error) })
      stream.close()
    })
  }, heartbeatMs)
  const stopConnect = () => {
    for (const controller of active.values()) controller.abort()
    if (connected) void finish(goodbye.code).finally(stream.close)
    else stream.close()
  }
  stop.addEventListener("abort", stopConnect)
  const finish = async (code: number): Promise<void> => {
    if (saidGoodbye) return
    saidGoodbye = true
    options.debug?.event("goodbye", { code })
    await sayGoodbye(stream, sample, code)
  }
  try {
    const reader = stream.read()
    while (!stop.aborted) {
      const step = await reader.next()
      if (step.done) {
        const end = step.value as ConnectEnd | undefined
        if (end?.error?.code) {
          throw new WorkerConnectError(String(end.error.code), end.error.message ?? "Bridge closed the worker stream")
        }
        return
      }
      lastInbound = Date.now()
      if (!connected) {
        connected = true
        clearTimeout(connecting)
        options.debug?.connection("connected")
        options.onConnected?.(true)
      }
      const frame = decodeWorker<Record<string, unknown>>("Frame", step.value)
      const method = typeof frame.method === "string" ? frame.method : ""
      const id = typeof frame.id === "string" ? frame.id : ""
      const kind = Number(frame.kind ?? 0)
      if (kind === FRAME_KIND_RESPONSE && method.startsWith("/bridge.internal/Cancel")) options.debug?.event("cancel", { id, method })
      if (kind === FRAME_KIND_RESPONSE && method === "/bridge.internal/CancelRequest") {
        active.get(id)?.abort()
        active.delete(id)
        continue
      }
      if (kind === FRAME_KIND_RESPONSE && method === "/bridge.internal/CancelController") {
        for (const [requestId, controller] of active) {
          if (requestId.startsWith(`${id}/`)) {
            controller.abort()
            active.delete(requestId)
          }
        }
        // Enqueue cleanup before dispatching a later claim on the same connection.
        if (options.onCancelController) {
          const cleanup = options.onCancelController(id).catch(error => {
            options.debug?.event("controller-error", { code: debugCode(error) })
            stream.close()
          }).finally(() => tasks.delete(cleanup))
          tasks.add(cleanup)
        }
        continue
      }
      if (kind === FRAME_KIND_RESPONSE && id === "heartbeat") {
        options.debug?.event("heartbeat", { direction: "in", bytes: step.value.length })
        continue
      }
      if (kind !== FRAME_KIND_REQUEST || !id) {
        options.debug?.event("received", { kind, bytes: step.value.length })
        continue
      }
      if (stop.aborted || active.has(id)) continue
      const parts = method.split("/")
      const service = parts[1] ?? ""
      const name = parts[2] ?? ""
      const controller = new AbortController()
      active.set(id, controller)
      inflight += 1
      setInflight(inflight)
      const task = answer(stream, sample, {
        id,
        service,
        method: name,
        data: frame.data instanceof Uint8Array ? frame.data : new Uint8Array(),
        bcId: typeof frame.bc_id === "string" ? frame.bc_id : "",
      }, controller.signal, options.handle, async (why) => {
        goodbye.code = why === "reset" ? EXIT_CLAIM_RESET : EXIT_RELEASED_BY_BRIDGE
        await finish(goodbye.code)
        halt()
      }, options.debug).finally(() => {
        tasks.delete(task)
        if (active.get(id) === controller) active.delete(id)
        inflight = Math.max(0, inflight - 1)
        setInflight(inflight)
      })
      tasks.add(task)
    }
  } finally {
    clearTimeout(connecting)
    clearInterval(silence)
    clearInterval(heartbeat)
    stop.removeEventListener("abort", stopConnect)
    if (stop.aborted && connected) await finish(goodbye.code)
    for (const controller of active.values()) controller.abort()
    stream.close()
    await Promise.allSettled(tasks)
    await options.onDisconnect?.()
    options.debug?.connection("disconnected")
    options.onConnected?.(false)
  }
}

async function answer(
  stream: BridgeBytes,
  sample: () => Sample,
  request: BridgeRequest,
  signal: AbortSignal,
  handle: BridgeClientOptions["handle"],
  stopAfter: (why: BridgeStop) => Promise<void> | void,
  debug?: WorkerDebug,
): Promise<void> {
  const started = Date.now()
  const id = request.id
  debug?.event("request", { id, service: request.service, method: request.method, bytes: request.data.length })
  let terminal: BridgeStop | undefined
  try {
    const reply = await handle(request, signal)
    if (reply.kind === "unary") terminal = reply.stopAfter
    if (signal.aborted) return
    if (reply.kind === "reject-claim") {
      debug?.event("claim-rejected", { id })
      await send(stream, {
        id: request.id,
        kind: FRAME_KIND_ERROR,
        error: claimRejectionPayload(reply.reason, reply.message, reply.legacyMarker),
        worker_health: sample(),
      })
      return
    }
    if (reply.kind === "unary") {
      debug?.result(request, reply.data)
      await send(stream, {
        id: request.id,
        kind: FRAME_KIND_RESPONSE,
        data: reply.data,
        worker_health: sample(),
      })
      return
    }
    for await (const item of reply.items) {
      if (signal.aborted) return
      debug?.result(request, item)
      await send(stream, { id: request.id, kind: FRAME_KIND_RESPONSE, data: item })
    }
    if (signal.aborted) return
    await send(stream, {
      id: request.id,
      kind: FRAME_KIND_RESPONSE,
      data: new Uint8Array(),
      worker_health: sample(),
    })
  } catch (error) {
    if (signal.aborted) return
    debug?.event("request-error", { id, code: debugCode(error) }, { message: error instanceof Error ? error.message : String(error) })
    await send(stream, {
      id: request.id,
      kind: FRAME_KIND_ERROR,
      error: connectErrorPayload(error),
      worker_health: sample(),
    }).catch(() => undefined)
  } finally {
    debug?.event(signal.aborted ? "cancelled" : "finished", { id, elapsedMs: Date.now() - started })
    // Once the pool claim was released, a failed acknowledgement must not re-register it.
    if (terminal) await stopAfter(terminal)
  }
}

async function sayGoodbye(stream: BridgeBytes, sample: () => Sample, exitReason: number): Promise<void> {
  const timeout = new AbortController()
  try {
    await Promise.race([
      send(stream, {
        id: "bridge-lifecycle/goodbye",
        kind: FRAME_KIND_RESPONSE,
        goodbye: { exit_reason: exitReason },
        worker_health: sample(),
      }),
      delay(GOODBYE_MS, timeout.signal),
    ]).catch(() => undefined)
  } finally { timeout.abort() }
}

function send(stream: BridgeBytes, message: Record<string, unknown>): Promise<void> {
  return stream.write(encodeWorker("Frame", message))
}

export async function registrationHeaders(
  input: WorkerRegistration,
  resumedAfterSuspendMs?: number,
): Promise<Record<string, string>> {
  const version = await resolveClientVersion()
  const device = getDeviceIds()
  const headers: Record<string, string> = {
    authorization: `Bearer ${input.token}`,
    "x-worker-id": input.workerId,
    "x-worker-display-name-utf8": encodeURIComponent(input.displayName),
    "x-working-directory": input.workspace,
    "x-working-directory-count": String(input.workspaceCount ?? 1),
    "x-ghost-mode": input.ghostMode ? "true" : "false",
    "x-worker-hostname": os.hostname(),
    "x-worker-local-ips": localIps(),
    "x-cursor-client-os": process.platform,
    "x-cursor-client-arch": process.arch,
    "x-cursor-checksum": createCursorChecksumHeader(device.machineId, device.macMachineId),
    "x-worker-cli-version": version,
    "x-idle-release-timeout-seconds": String(input.idleTimeoutSec),
  }
  if (input.sharedAssignment !== false) headers["x-shared-assignment-allowed"] = "true"
  if (input.claimedBcId) headers["x-worker-claimed-bc-id"] = input.claimedBcId
  if (resumedAfterSuspendMs !== undefined && resumedAfterSuspendMs >= 30_000) {
    headers["x-worker-resumed-after-suspend-ms"] = String(Math.trunc(resumedAfterSuspendMs))
  }
  if (input.repositoryUrls.length === 1) headers["x-repository-url"] = input.repositoryUrls[0]!
  else if (input.repositoryUrls.length > 1) headers["x-repository-urls"] = JSON.stringify(input.repositoryUrls)
  if (input.labels.length > 0) headers["x-worker-labels"] = JSON.stringify(input.labels)
  return headers
}

export function defaultDisplayName(workspace: string): string {
  const trimmed = workspace.length > 100 ? workspace.slice(0, 100) : workspace
  return `${os.hostname()}#${trimmed}`
}

export function gitRemoteUrl(workspace: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["-C", workspace, "remote", "get-url", "origin"], { timeout: 5_000 }, (error, stdout) => {
      if (error) resolve(undefined)
      else {
        const remote = stdout.trim()
        try {
          const url = new URL(remote)
          if (!["http:", "https:", "ssh:", "git:"].includes(url.protocol)) return resolve(undefined)
          if (url.protocol !== "ssh:") url.username = ""
          url.password = ""
          url.search = ""
          url.hash = ""
          resolve(url.href)
        } catch {
          resolve(/^git@[\w.-]+:[^?#\s]+$/.test(remote) ? remote : undefined)
        }
      }
    })
  })
}

function localIps(): string {
  const ips: string[] = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      ips.push(entry.address)
    }
  }
  return ips.join(",").slice(0, 512)
}

function silenceDefault(): number {
  const raw = Number(process.env.CURSOR_WORKER_BRIDGE_INBOUND_SILENCE_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : SILENCE_MS
}

function classify(error: unknown): "stop" | "unimplemented" | "unauthenticated" | "backoff" {
  if (!(error instanceof WorkerConnectError)) return "backoff"
  if (error.code === "unimplemented") return "unimplemented"
  if (error.code === "unauthenticated") return "unauthenticated"
  if (error.code === "invalid_argument" || error.code === "permission_denied") return "stop"
  return "backoff"
}

function backoff(attempt: number): number {
  const cap = Math.min(1000 * 2 ** attempt, 10_000)
  return cap * (0.5 + 0.5 * Math.random())
}

async function waitOrStop(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, signal)
  } catch (error) {
    if (signal.aborted) return
    throw error
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve() }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error("aborted"))
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
}
