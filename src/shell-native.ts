/** Cursor terminal records over host-owned OpenCode 2.x background shells. */
import fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { processShared } from "./process-shared.js"
import { trace } from "./debug.js"

const MAX_NATIVE_SHELLS = 512
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

type NativeShellExit = { status: "exited" | "timeout" | "killed"; exit?: number; endedAt: number }

export type NativeShellView = {
  shellId: number
  sessionKey: string
  hostShellId: string
  outputFile: string
  command: string
  workingDirectory: string
  pid?: number
  startedAt: number
  recordPath: string
  final?: NativeShellExit
}

const store = processShared("shell-native-views.v2", () => ({
  byPath: new Map<string, NativeShellView>(),
  recentExits: new Map<string, NativeShellExit>(),
}))

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_NATIVE_SHELLS) map.delete(map.keys().next().value!)
}

/** Use the entire opaque handle, and stay within the Cursor uint32 wire field. */
export function nativeShellNumber(hostShellId: string, attempt = 0): number {
  return createHash("sha256").update(hostShellId).update(String(attempt)).digest().readUInt32BE() || 1
}

function realTerminalDirectory(directory: string): boolean {
  const stat = fs.lstatSync(directory)
  return stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(directory) === directory
}

/** Reserve an id within the same namespace as classic terminal records. */
export function registerNativeBackgroundedShell(
  input: Omit<NativeShellView, "shellId" | "startedAt" | "recordPath" | "final"> & {
    terminalsRoot?: string
    elapsedSeconds?: number
  },
): NativeShellView | undefined {
  const { terminalsRoot, elapsedSeconds, ...shell } = input
  if (!terminalsRoot || !path.isAbsolute(shell.outputFile)) return undefined
  try {
    const directory = fs.realpathSync(terminalsRoot)
    if (!realTerminalDirectory(directory) || fs.lstatSync(terminalsRoot).isSymbolicLink()) return undefined
    const existing = [...store.byPath.values()].find((view) =>
      view.sessionKey === shell.sessionKey && view.hostShellId === shell.hostShellId
      && path.dirname(view.recordPath) === directory)
    if (existing) return existing
    for (let attempt = 0; attempt < 16; attempt++) {
      const shellId = nativeShellNumber(shell.hostShellId, attempt)
      const recordPath = path.join(directory, `${shellId}.txt`)
      try {
        fs.closeSync(fs.openSync(recordPath, "wx", 0o600))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue
        throw error
      }
      const view: NativeShellView = {
        ...shell, shellId, recordPath,
        startedAt: Date.now() - Math.round((elapsedSeconds ?? 0) * 1_000),
        final: store.recentExits.get(shell.hostShellId),
      }
      remember(store.byPath, recordPath, view)
      refreshNativeTerminalIfMapped(recordPath, shell.sessionKey)
      return view
    }
  } catch (error) {
    trace(`shell-native: terminal reservation failed: ${(error as Error).message}`)
  }
  return undefined
}

/** Host lifecycle can finish before the returned background handle is captured. */
export function recordNativeShellExit(id: string, status: unknown, exit: unknown): void {
  if (status !== "exited" && status !== "timeout" && status !== "killed") return
  const known = typeof exit === "number" && Number.isSafeInteger(exit) ? exit : undefined
  const final: NativeShellExit = { status, exit: known, endedAt: Date.now() }
  remember(store.recentExits, id, final)
  for (const view of store.byPath.values()) {
    if (view.hostShellId !== id) continue
    view.final = final
    refreshNativeTerminalIfMapped(view.recordPath, view.sessionKey)
  }
}

export function nativeShellView(recordPath: string): NativeShellView | undefined {
  return store.byPath.get(recordPath)
}

export function restoreNativeShellView(view: NativeShellView): void {
  const existing = store.byPath.get(view.recordPath)
  if (existing) return
  remember(store.byPath, view.recordPath, {
    ...view,
    final: store.recentExits.get(view.hostShellId) ?? view.final,
  })
}

function readNativeBody(outputFile: string): Buffer {
  const fd = fs.openSync(outputFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe shell output file")
    const size = Math.min(stat.size, MAX_OUTPUT_BYTES)
    const bytes = Buffer.alloc(size)
    const read = fs.readSync(fd, bytes, 0, size, Math.max(0, stat.size - size))
    return bytes.subarray(0, read)
  } finally {
    fs.closeSync(fd)
  }
}

/** Only the recording session can refresh its exact path. Host events own final status. */
export function refreshNativeTerminalIfMapped(recordPath: string, sessionKey?: string): "owned" | "foreign" | undefined {
  try {
    recordPath = path.join(fs.realpathSync(path.dirname(recordPath)), path.basename(recordPath))
  } catch {
    return undefined
  }
  const view = store.byPath.get(recordPath)
  // Provider runtime roots are shared by sessions. The on-disk marker keeps a
  // projected record private even before the owning session restores its map.
  if (!view) {
    try {
      const fd = fs.openSync(recordPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try {
        if (!fs.fstatSync(fd).isFile()) return undefined
        const prefix = Buffer.alloc(20)
        const read = fs.readSync(fd, prefix, 0, prefix.length, 0)
        if (prefix.subarray(0, read).toString().startsWith("---\nnative_shell: ")) return "foreign"
      } finally { fs.closeSync(fd) }
    } catch { /* Missing records are handled by the ordinary reader. */ }
    return undefined
  }
  if (view.sessionKey !== sessionKey) return "foreign"
  let temporary: string | undefined
  try {
    if (!realTerminalDirectory(path.dirname(recordPath))) throw new Error("Unsafe shell terminal directory")
    const { final } = view
    const elapsed = Math.max(0, (final?.endedAt ?? Date.now()) - view.startedAt)
    const status = !final ? "running"
      : final.status === "killed" ? "aborted"
        : final.status === "exited" && final.exit === 0 ? "succeeded" : "failed"
    const header = [
      "---", "native_shell: true", `pid: ${view.pid ?? 0}`,
      `cwd: ${JSON.stringify(view.workingDirectory)}`, `command: ${JSON.stringify(view.command)}`,
      `status: ${status.padEnd(9)}`, `started_at: ${new Date(view.startedAt).toISOString()}`,
      `running_for_ms: ${elapsed}`, "---", "",
    ].join("\n")
    let body: Buffer
    try { body = readNativeBody(view.outputFile) } catch { body = Buffer.from("[Host shell output unavailable]\n") }
    const footer = final
      ? `\n---\nexit_code: ${final.exit ?? "unknown"}\nelapsed_ms: ${elapsed}\nended_at: ${new Date(final.endedAt).toISOString()}\n---\n`
      : ""
    temporary = `${recordPath}.${randomUUID()}.tmp`
    fs.writeFileSync(temporary, Buffer.concat([Buffer.from(header), body, Buffer.from(footer)]), { mode: 0o600, flag: "wx" })
    fs.renameSync(temporary, recordPath)
    temporary = undefined
  } catch (error) {
    trace(`shell-native: terminal refresh failed: ${(error as Error).message}`)
  } finally {
    if (temporary) { try { fs.rmSync(temporary, { force: true }) } catch { /* best effort */ } }
  }
  return "owned"
}

export function resetNativeShellViews(): void {
  store.byPath.clear()
  store.recentExits.clear()
}
