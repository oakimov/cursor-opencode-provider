import { realpath } from "node:fs/promises"
import { openWorkerDebug, debugCode, type DebugMode, type WorkerDebug } from "./debug.js"
import { bridgeTarget } from "./transport.js"
import path from "node:path"
import { decodeJwtExpiryMs, isExchangeableApiKey } from "../auth.js"
import { renewSessionIfDue, resolveApiKeyToken } from "../auth-renewal.js"
import { readStoredAuth, writeStoredAuthIfUnchanged, type StoredAuth } from "../context/auth-store.js"
import { CURSOR_PROVIDER_ID } from "../shared.js"
import { runBridgeClient, defaultDisplayName, gitRemoteUrl, type WorkerRegistration } from "./bridge-client.js"
import { inspectWorkerAccount, resolvePoolCredential } from "./account.js"
import { createBridgeHandler } from "./dispatch.js"
import { WorkerConnectError } from "./connect-errors.js"
import { liveWorkerStatus, pidAlive, processStart, readWorkerStatus, removeWorkerStatus, workerIdFor, writeWorkerStatus } from "./identity.js"
import { createHttpWorkerHost } from "./opencode-client.js"
import type { WorkerHostApi } from "../opencode2/worker-host.js"
import { withPoolLabel, workerAccountRefusal } from "./pool.js"

export type StartWorkerOptions = {
  workspace: string
  server: string
  endpoint?: string
  name?: string
  workerId?: string
  idleTimeoutSec?: number
  ghostMode?: boolean
  labels?: ReadonlyArray<{ key: string; value: string }>
  serverAuthorization?: string
  permissionMode?: "unattended" | "interactive"
  agent?: string
  permissions?: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[]
  /** Set to join a self-hosted pool. One agent claims the worker, and release exits. */
  pool?: string
  /** Service-account API key. Pool mode does not read the OpenCode login. */
  apiKey?: string
  /** Claim session token file. Re-read on each reconnect. */
  authTokenFile?: string
  /** Extra workspace roots. The OpenCode directory stays `workspace`. */
  workspaces?: readonly string[]
  debug?: DebugMode
  host?: WorkerHostApi
  signal?: AbortSignal
}

export async function resolveWorkerToken(force = false): Promise<string> {
  const stored = await readStoredAuth(CURSOR_PROVIDER_ID)
  if (!stored) {
    throw new WorkerConnectError("unauthenticated", "Connect Cursor in OpenCode before starting the worker")
  }
  if (stored.type === "api") {
    if (!isExchangeableApiKey(stored.key)) return stored.key
    return (await resolveApiKeyToken(stored.key, { force })).accessToken
  }
  const renewal = await renewSessionIfDue(
    { accessToken: stored.access, refreshToken: stored.refresh },
    { force },
  )
  if (renewal.renewed) {
    const next: StoredAuth = {
      type: "oauth",
      access: renewal.accessToken,
      refresh: renewal.accessToken,
      expires: decodeJwtExpiryMs(renewal.accessToken) ?? Date.now(),
      ...(stored.accountId !== undefined ? { accountId: stored.accountId } : {}),
      ...(stored.enterpriseUrl !== undefined ? { enterpriseUrl: stored.enterpriseUrl } : {}),
    }
    await writeStoredAuthIfUnchanged(CURSOR_PROVIDER_ID, stored, next).catch(() => false)
  }
  return renewal.accessToken
}

export async function startCursorWorker(options: StartWorkerOptions): Promise<void> {
  if (options.signal?.aborted) return
  const debug = options.debug ? await openWorkerDebug(options.debug) : undefined
  try {
    await runWorker(options, debug)
  } catch (error) {
    debug?.event("failed", { code: debugCode(error) })
    throw error
  } finally {
    debug?.event("stopped")
    await debug?.close()
  }
}

async function runWorker(options: StartWorkerOptions, debug?: WorkerDebug): Promise<void> {
  if (options.signal?.aborted) return
  const workspace = path.resolve(options.workspace)
  const endpoint = options.endpoint ?? "https://api2.cursor.sh"
  bridgeTarget(endpoint)
  bridgeTarget(options.server)
  if (options.idleTimeoutSec !== undefined && (!Number.isSafeInteger(options.idleTimeoutSec)
    || options.idleTimeoutSec < 0 || options.idleTimeoutSec > 2_147_483)) {
    throw new WorkerConnectError("invalid_argument", "Invalid worker idle timeout")
  }
  const name = options.name ?? defaultDisplayName(workspace)
  const workerId = workerIdFor({ workspace, name, explicitId: options.workerId ?? process.env.CURSOR_AGENT_WORKER_ID })
  const pooled = options.pool !== undefined
  debug?.connection("authenticating", { pooled })
  const credential = pooled
    ? await resolvePoolCredential({ endpoint, apiKey: options.apiKey, authTokenFile: options.authTokenFile })
    : undefined
  const validate = async (accessToken: string) => {
    const kind = await inspectWorkerAccount({ endpoint, accessToken, apiKey: credential?.apiKey })
    const refusal = workerAccountRefusal(!pooled, kind)
    if (refusal) throw new WorkerConnectError("invalid_argument", refusal)
    return accessToken
  }
  const token = await validate(credential?.accessToken ?? await resolveWorkerToken())
  const roots = workspaceRoots(workspace, options.workspaces)
  const repositoryUrls = await gitRemotes(roots)
  const host = options.host ?? createHttpWorkerHost({
    server: options.server,
    directory: workspace,
    debug,
    authorization: options.serverAuthorization,
  })
  debug?.connection("host-ping")
  const hello = await host.ping()
  if (await realpath(hello.workspaceDir) !== await realpath(workspace)) {
    throw new WorkerConnectError("failed_precondition", "OpenCode returned a different workspace")
  }
  if (options.signal?.aborted) return
  const bridge = createBridgeHandler(host, {
    debug,
    permissionMode: options.permissionMode,
    agent: options.agent,
    permissions: options.permissions,
    exclusive: pooled,
    folders: roots.slice(1),
  })
  const registration: WorkerRegistration = {
    endpoint,
    token,
    workspace,
    workerId,
    displayName: name,
    idleTimeoutSec: options.idleTimeoutSec ?? 3600,
    ghostMode: options.ghostMode ?? false,
    labels: pooled ? withPoolLabel(options.labels ?? [], options.pool ?? "default") : (options.labels ?? []),
    repositoryUrls,
    workspaceCount: roots.length,
    sharedAssignment: !pooled,
  }
  const startedAt = Date.now()
  const birth = processStart(process.pid)
  let published = false
  let connected = false
  const stop = new AbortController()
  const onParentAbort = () => stop.abort()
  options.signal?.addEventListener("abort", onParentAbort)
  let sawClaim = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const idleMs = registration.idleTimeoutSec * 1000
  const publish = () => {
    writeWorkerStatus({
      pid: process.pid,
      workspace,
      server: options.server,
      endpointHost: new URL(endpoint).host,
      connected,
      claimed: bridge.claims(),
      startedAt,
      processStart: birth,
    }, undefined, !published)
    published = true
  }
  const watchIdle = () => {
    if (bridge.claims().length > 0) {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = undefined
      sawClaim = true
      return
    }
    if (!sawClaim || idleMs <= 0 || idleTimer) return
    idleTimer = setTimeout(() => stop.abort(), idleMs)
  }
  try {
    if (liveWorkerStatus(workspace)) throw new WorkerConnectError("already_exists", "A worker is already running here")
    publish()
    await runBridgeClient({
      debug,
      registration,
      onCancelController: async (id) => {
        await bridge.cancelController(id)
        publish()
        watchIdle()
      },
      onDisconnect: async () => {
        await bridge.disconnect()
        watchIdle()
      },
      handle: async (request, signal) => {
        const reply = await bridge.handle(request, signal)
        if (pooled) registration.claimedBcId = bridge.claims()[0]
        if (request.service === "agent.v1.LifecycleService") {
          publish()
          watchIdle()
        }
        return reply
      },
      signal: stop.signal,
      refreshToken: async () => {
        if (credential?.reload) return validate(await credential.reload())
        if (!pooled) return validate(await resolveWorkerToken(true))
        const next = await resolvePoolCredential({
          endpoint,
          apiKey: options.apiKey,
          force: true,
          authTokenFile: options.authTokenFile,
        })
        return validate(next.accessToken)
      },
      reloadToken: credential?.reload ? async () => {
        const updated = await credential.reload!()
        return updated === registration.token ? updated : validate(updated)
      } : undefined,
      onConnected: (next) => {
        connected = next
        publish()
      },
    })
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
    options.signal?.removeEventListener("abort", onParentAbort)
    try { await bridge.close() } finally {
      const current = readWorkerStatus(workspace)
      if (published && current?.pid === process.pid && current.startedAt === startedAt) removeWorkerStatus(workspace)
    }
  }
}

/** SIGTERM, then wait until the process exits or the deadline passes. */
export async function stopCursorWorker(workspace: string, waitMs = 2_000): Promise<"stopped" | "stopping" | "absent"> {
  const status = liveWorkerStatus(workspace)
  if (!status) return "absent"
  if (!status.processStart || status.processStart !== processStart(status.pid)) {
    throw new WorkerConnectError("failed_precondition", "Cannot verify the worker process identity")
  }
  try {
    process.kill(status.pid, "SIGTERM")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      if (readWorkerStatus(workspace)?.pid === status.pid) removeWorkerStatus(workspace)
      return "absent"
    }
    return "stopping"
  }
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (!pidAlive(status.pid)) {
      if (readWorkerStatus(workspace)?.pid === status.pid) removeWorkerStatus(workspace)
      return "stopped"
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return "stopping"
}

function workspaceRoots(workspace: string, extra: readonly string[] | undefined): string[] {
  const roots = [path.resolve(workspace)]
  for (const dir of extra ?? []) {
    const resolved = path.resolve(dir)
    if (!roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

async function gitRemotes(roots: readonly string[]): Promise<string[]> {
  const urls: string[] = []
  for (const root of roots) {
    const remote = await gitRemoteUrl(root)
    if (remote && !urls.includes(remote)) urls.push(remote)
  }
  return urls
}

export { readWorkerStatus, liveWorkerStatus }
