/**
 * OpenCode 2.x native shell adapter helpers.
 *
 * Soft-background and background-spawn use the host shell tool (`timeout` /
 * `background: true`). This module maps host handles into Cursor's numeric
 * shell ids, synthesizes AwaitShell terminal views, and enforces Cursor's
 * hard deadline after a soft handoff (host clears its timeout on background).
 *
 * Classic OpenCode 1.x keeps the supervisor path in terminal-runner /
 * shell-timeout. Never open shells through the HTTP ShellApi from here.
 */

import fs from "node:fs"
import path from "node:path"
import { processShared } from "./process-shared.js"
import { runtimeLayout } from "./runtime-files.js"
import { trace } from "./debug.js"

/** Best-effort stop after soft handoff when Cursor's hard deadline elapses. */
function killPid(pid: number | undefined): void {
  if (pid === undefined || process.platform === "win32") return
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffff_ffff) return
  try { process.kill(pid, "SIGTERM") } catch { /* ESRCH / EPERM */ }
  try { process.kill(pid, "SIGKILL") } catch { /* ESRCH / EPERM */ }
}

const MAX_NATIVE_SHELLS = 512
const MAX_SYNC_BYTES = 8 * 1024 * 1024

export type NativeShellView = {
  shellId: number
  outputFile: string
  command: string
  workingDirectory: string
  pid?: number
  hardTimeoutMs?: number
  startedAt: string
  recordPath?: string
  hardTimer?: ReturnType<typeof setTimeout>
}

type Store = {
  byShellId: Map<number, NativeShellView>
}

const store = (): Store => processShared("shell-native-views.v1", () => ({
  byShellId: new Map(),
}))

/** OpenCode 2.x host tool dialect uses `shell` (1.x uses `bash`). */
export function isOpenCode2ShellTool(shellTool: string | undefined): boolean {
  return shellTool === "shell"
}

function rememberView(view: NativeShellView): void {
  const map = store().byShellId
  const existing = map.get(view.shellId)
  if (existing?.hardTimer) clearTimeout(existing.hardTimer)
  map.delete(view.shellId)
  map.set(view.shellId, view)
  while (map.size > MAX_NATIVE_SHELLS) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    const evicted = map.get(oldest)
    map.delete(oldest)
    if (evicted?.hardTimer) clearTimeout(evicted.hardTimer)
  }
}

export function getNativeShellView(shellId: number): NativeShellView | undefined {
  return store().byShellId.get(shellId)
}

function shellIdFromRecordPath(recordPath: string): number | undefined {
  const base = path.basename(recordPath)
  if (!/^[1-9]\d{0,9}\.txt$/.test(base)) return undefined
  const id = Number(base.slice(0, -4))
  return Number.isSafeInteger(id) && id >= 1 ? id : undefined
}

function yamlScalar(value: string): string {
  return JSON.stringify(value)
}

function buildHeader(view: NativeShellView, status: string, runningForMs: number): string {
  const lines = [
    "---",
    `pid: ${view.pid ?? 0}`,
    `cwd: ${yamlScalar(view.workingDirectory)}`,
    `command: ${yamlScalar(view.command)}`,
    `status: ${status.padEnd(9)}`,
    `started_at: ${view.startedAt}`,
    `running_for_ms: ${String(runningForMs).padEnd(15)}`,
    "---",
    "",
  ]
  return lines.join("\n")
}

function readNativeBody(outputFile: string): Buffer {
  try {
    const fd = fs.openSync(outputFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile()) return Buffer.alloc(0)
      const size = Math.min(stat.size, MAX_SYNC_BYTES)
      const buf = Buffer.alloc(size)
      fs.readSync(fd, buf, 0, size, Math.max(0, stat.size - size))
      return buf
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return Buffer.alloc(0)
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Write or refresh `terminals/<id>.txt` so AwaitShell / isTerminalRecordRead
 * keep working without the supervisor. Body mirrors the native output file.
 */
export function syncNativeTerminalView(view: NativeShellView, terminalsDir: string): string {
  fs.mkdirSync(terminalsDir, { recursive: true, mode: 0o700 })
  const recordPath = path.join(terminalsDir, `${view.shellId}.txt`)
  const started = Date.parse(view.startedAt)
  const runningForMs = Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0
  const alive = view.pid !== undefined && processAlive(view.pid)
  const status = alive ? "running" : "succeeded"
  const header = buildHeader(view, status, runningForMs)
  const body = readNativeBody(view.outputFile)
  let footer = ""
  if (!alive) {
    const endedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z")
    footer = `\n---\nexit_code: 0\nelapsed_ms: ${runningForMs}\nended_at: ${endedAt}\n---\n`
  }
  const content = Buffer.concat([Buffer.from(header, "utf8"), body, Buffer.from(footer, "utf8")])
  const tmp = `${recordPath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content, { mode: 0o600 })
  fs.renameSync(tmp, recordPath)
  view.recordPath = recordPath
  return recordPath
}

function armHardDeadline(view: NativeShellView): void {
  if (!view.hardTimeoutMs || view.hardTimeoutMs <= 0 || view.pid === undefined) return
  if (view.hardTimer) clearTimeout(view.hardTimer)
  view.hardTimer = setTimeout(() => {
    view.hardTimer = undefined
    trace(`shell-native: hard deadline reached shellId=${view.shellId}`)
    killPid(view.pid)
  }, view.hardTimeoutMs)
  view.hardTimer.unref?.()
}

/**
 * Record a host backgrounded shell for AwaitShell + optional hard deadline.
 * `terminalsRoot` is the advertised terminals folder for this conversation.
 */
export function registerNativeBackgroundedShell(input: {
  shellId: number
  outputFile: string
  command: string
  workingDirectory: string
  pid?: number
  hardTimeoutMs?: number
  terminalsRoot?: string
}): void {
  if (!Number.isSafeInteger(input.shellId) || input.shellId < 1) return
  if (!input.outputFile) return
  const view: NativeShellView = {
    shellId: input.shellId,
    outputFile: input.outputFile,
    command: input.command,
    workingDirectory: input.workingDirectory,
    ...(input.pid !== undefined ? { pid: input.pid } : {}),
    ...(input.hardTimeoutMs !== undefined && input.hardTimeoutMs > 0
      ? { hardTimeoutMs: input.hardTimeoutMs }
      : {}),
    startedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  }
  rememberView(view)
  armHardDeadline(view)
  if (input.terminalsRoot) {
    try {
      syncNativeTerminalView(view, input.terminalsRoot)
    } catch (error) {
      trace(`shell-native: synthetic terminal failed: ${error instanceof Error ? error.message : error}`)
    }
  }
}

/** Refresh a synthetic record before a provider-answered AwaitShell read. */
export function refreshNativeTerminalIfMapped(recordPath: string): void {
  const shellId = shellIdFromRecordPath(recordPath)
  if (shellId === undefined) return
  const view = getNativeShellView(shellId)
  if (!view) return
  try {
    syncNativeTerminalView(view, path.dirname(recordPath))
  } catch (error) {
    trace(`shell-native: refresh failed: ${error instanceof Error ? error.message : error}`)
  }
}

/** Test / process cleanup. */
export function resetNativeShellViews(): void {
  const map = store().byShellId
  for (const view of map.values()) {
    if (view.hardTimer) clearTimeout(view.hardTimer)
  }
  map.clear()
}

/** Resolve terminals dir from an absolute `terminals/<id>.txt` path or layout root. */
export function terminalsDirFromContextRoot(root: string | undefined): string | undefined {
  if (!root) return undefined
  try {
    return runtimeLayout(root, true).terminals
  } catch {
    return undefined
  }
}
