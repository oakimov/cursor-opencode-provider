import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs"
import path from "node:path"
import { opencodeGlobalCacheDir } from "../context/paths.js"

export type WorkerIdentityRecord = {
  workspace: string
  name: string
  id: string
}

type IdentityFile = { workers: WorkerIdentityRecord[] }

export type WorkerStatus = {
  pid: number
  workspace: string
  server: string
  endpointHost: string
  connected: boolean
  claimed: string[]
  startedAt: number
  processStart?: string
}

function workerRoot(cacheDir = opencodeGlobalCacheDir()): string {
  return path.join(cacheDir, "cursor-worker")
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return fallback
  }
}

function writeJson(file: string, value: unknown, exclusive = false): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" })
    if (exclusive) linkSync(tmp, file)
    else renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export function workerIdFor(input: {
  workspace: string
  name: string
  explicitId?: string
  cacheDir?: string
}): string {
  if (input.explicitId && input.explicitId.trim()) return input.explicitId.trim()
  const file = path.join(workerRoot(input.cacheDir), "identities.json")
  const stored = readJson<IdentityFile>(file, { workers: [] })
  const workspace = path.resolve(input.workspace)
  const found = stored.workers.find((row) => row.workspace === workspace && row.name === input.name)
  if (found) return found.id
  const id = randomUUID()
  stored.workers.push({ workspace, name: input.name, id })
  writeJson(file, stored)
  return id
}

export function statusPath(workspace: string, cacheDir?: string): string {
  const key = createHash("sha256").update(path.resolve(workspace)).digest("hex")
  return path.join(workerRoot(cacheDir), `status-${key}.json`)
}

/** Never signal a bare PID from a stale status record. */
export function processStart(pid: number): string | undefined {
  if (!pidAlive(pid)) return undefined
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1_000,
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    }).trim() || undefined
  } catch { return undefined }
}

export function writeWorkerStatus(status: WorkerStatus, cacheDir?: string, exclusive = false): void {
  writeJson(statusPath(status.workspace, cacheDir), {
    ...status,
    workspace: path.resolve(status.workspace),
    server: new URL(status.server).origin,
    processStart: status.processStart ?? processStart(status.pid),
  }, exclusive)
}

export function readWorkerStatus(workspace: string, cacheDir?: string): WorkerStatus | undefined {
  const file = statusPath(workspace, cacheDir)
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as WorkerStatus
    return value.workspace === path.resolve(workspace) ? value : undefined
  } catch {
    return undefined
  }
}

export function removeWorkerStatus(workspace: string, cacheDir?: string): void {
  rmSync(statusPath(workspace, cacheDir), { force: true })
}

/** `kill(pid, 0)` is a liveness probe. EPERM means the process exists. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** Status for a process that is still running. A dead PID drops the file. */
export function liveWorkerStatus(workspace: string, cacheDir?: string): WorkerStatus | undefined {
  const status = readWorkerStatus(workspace, cacheDir)
  if (!status) return undefined
  if (pidAlive(status.pid)) {
    const started = processStart(status.pid)
    if (!started || !status.processStart || started === status.processStart) return status
  }
  const current = readWorkerStatus(workspace, cacheDir)
  if (current?.pid === status.pid && current.startedAt === status.startedAt) removeWorkerStatus(workspace, cacheDir)
  return undefined
}
