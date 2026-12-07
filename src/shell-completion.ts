/**
 * Completion notices for Cursor-managed background shells (#150).
 *
 * Classic 1.x: watches `terminals/<id>.txt` records (not PIDs), batches ready
 * completions as `<background-result>` host notes, and deduplicates against
 * AwaitShell / footer reads / Stop. Persistence is snapshot field 24.
 *
 * OpenCode 2.x native jobs: the host already emits `<background-result>`; this
 * module only tracks those shell ids so {@link filterHostBackgroundResultNotes}
 * can enforce one-report / AwaitShell-final / Stop suppressions. No file poller.
 */

import fs from "node:fs"
import path from "node:path"
import { processShared } from "./process-shared.js"
import { formatShellCompletionNote } from "./protocol/host-notes.js"
import { finalizeLostTerminal } from "./runtime-files.js"
import { trace } from "./debug.js"

const POLL_MS = 1_000
const OUTPUT_TAIL_CHARS = 4_000
const MAX_WATCHES = 512

export type ShellCompletionState = "completed" | "cancelled" | "error"

export type ShellCompletionDetails = {
  state: ShellCompletionState
  exitCode?: string
  elapsedMs?: string
  endedAt?: string
  outputTail: string
}

export type ShellCompletionWatch = {
  sessionKey: string
  shellId: number
  command: string
  recordPath: string
  /** Host shell id string when it differs from the Cursor numeric id (e.g. `shl_13`). */
  hostShellId?: string
  /** watching → ready (footer seen) → held (AwaitShell) → reported */
  phase: "watching" | "ready" | "held" | "reported"
  completion?: ShellCompletionDetails
  /** Native OpenCode 2.x job: host owns the notice; we only filter. */
  nativeHost?: boolean
}

type Store = {
  watches: Map<string, ShellCompletionWatch>
  /** Shell IDs with an in-flight AwaitShell (`task_id`), keyed by session. */
  awaiting: Map<string, Set<number>>
  /** AwaitShell display call id → shell, so a finished await without waitArgs still suppresses. */
  awaitCalls: Map<string, { sessionKey: string; shellId: number }>
  /** Sessions currently inside summarizeForHostCompaction. */
  compacting: Set<string>
  timer: ReturnType<typeof setInterval> | undefined
  idleDeliver: ((sessionKey: string, note: string) => Promise<void>) | undefined
  onReady: ((sessionKey: string) => void) | undefined
}

const store = (): Store => processShared("shell-completions.v1", () => ({
  watches: new Map(),
  awaiting: new Map(),
  awaitCalls: new Map(),
  compacting: new Set(),
  timer: undefined,
  idleDeliver: undefined,
  onReady: undefined,
}))

function watchKey(sessionKey: string, shellId: number): string {
  return `${sessionKey}:${shellId}`
}

/** Install idle-session delivery (1.x `promptAsync` / 2.x `session.synthetic`). */
export function setShellCompletionIdleDeliver(
  deliver: ((sessionKey: string, note: string) => Promise<void>) | undefined,
): void {
  store().idleDeliver = deliver
}

/**
 * Called when a held Run can take notes, or when an idle deliverer should fire.
 * The language-model layer registers this to inject / enqueue host notes.
 */
export function setShellCompletionReadyHandler(handler: ((sessionKey: string) => void) | undefined): void {
  store().onReady = handler
}

export function beginShellCompletionCompaction(sessionKey: string): void {
  store().compacting.add(sessionKey)
}

export function endShellCompletionCompaction(sessionKey: string): void {
  const s = store()
  s.compacting.delete(sessionKey)
  queueMicrotask(() => {
    if ([...s.watches.values()].some((watch) => watch.sessionKey === sessionKey && watch.phase === "ready")) {
      s.onReady?.(sessionKey)
    }
  })
}

/** Parse AwaitShell `task_id` from replay-safety waitArgs JSON. */
export function shellIdFromWaitArgs(waitArgs: string): number | undefined {
  try {
    const fields = JSON.parse(waitArgs) as Array<[number, string]>
    const task = fields.find(([fn]) => fn === 1)
    if (!task?.[1]) return undefined
    const id = Number(Buffer.from(task[1], "base64").toString("utf8"))
    return Number.isSafeInteger(id) && id >= 1 ? id : undefined
  } catch {
    return undefined
  }
}

export function rememberAwaitShell(sessionKey: string, shellId: number, callId?: string): void {
  if (!Number.isSafeInteger(shellId) || shellId < 1) return
  const s = store()
  let set = s.awaiting.get(sessionKey)
  if (!set) {
    set = new Set()
    s.awaiting.set(sessionKey, set)
  }
  set.add(shellId)
  if (callId) s.awaitCalls.set(callId, { sessionKey, shellId })
  const watch = s.watches.get(watchKey(sessionKey, shellId))
  if (watch?.phase === "ready") watch.phase = "held"
}

/**
 * Release an AwaitShell hold. `sawFinal` drops the completion permanently (the
 * model already saw the finished state). A still-running wait only unholds.
 */
export function releaseAwaitShell(sessionKey: string, shellId: number, sawFinal: boolean, callId?: string): void {
  const s = store()
  if (callId) s.awaitCalls.delete(callId)
  const set = s.awaiting.get(sessionKey)
  set?.delete(shellId)
  if (set && set.size === 0) s.awaiting.delete(sessionKey)
  const key = watchKey(sessionKey, shellId)
  const watch = s.watches.get(key)
  if (!watch || watch.phase === "reported") return
  if (sawFinal) {
    watch.phase = "reported"
    watch.completion = undefined
    return
  }
  if (watch.phase === "held") {
    watch.phase = watch.completion ? "ready" : "watching"
    if (watch.phase === "ready") {
      queueMicrotask(() => {
        if ([...store().watches.values()].some((entry) => entry.sessionKey === sessionKey && entry.phase === "ready")) {
          store().onReady?.(sessionKey)
        }
      })
    }
  }
}

/** Resolve a completed AwaitShell display call to its shell hold. */
export function releaseAwaitShellCall(callId: string, stillRunning: boolean): void {
  const tracked = store().awaitCalls.get(callId)
  if (!tracked) return
  releaseAwaitShell(tracked.sessionKey, tracked.shellId, !stillRunning, callId)
}

/** Provider-answered terminal read that included a completion footer. */
export function markShellCompletionSeen(sessionKey: string, shellId: number): void {
  const s = store()
  const key = watchKey(sessionKey, shellId)
  const watch = s.watches.get(key)
  if (!watch) {
    // Remember as reported so a late watch registration cannot notify.
    s.watches.set(key, {
      sessionKey,
      shellId,
      command: "",
      recordPath: "",
      phase: "reported",
    })
    trimWatches(s)
    return
  }
  watch.phase = "reported"
  watch.completion = undefined
}

/** Drop queued (not yet delivered) completions for a session after Stop. */
export function dropQueuedShellCompletions(sessionKey: string): void {
  const s = store()
  for (const [key, watch] of s.watches) {
    if (watch.sessionKey !== sessionKey) continue
    if (watch.phase === "ready" || watch.phase === "held") {
      s.watches.delete(key)
      continue
    }
    // Native host notices that have not arrived yet must not notify after Stop.
    if (watch.nativeHost && watch.phase === "watching") {
      watch.phase = "reported"
    }
  }
  s.awaiting.delete(sessionKey)
  for (const [callId, tracked] of s.awaitCalls) {
    if (tracked.sessionKey === sessionKey) s.awaitCalls.delete(callId)
  }
}

export function watchManagedShell(input: {
  sessionKey: string
  shellId: number
  command: string
  recordPath: string
}): void {
  const s = store()
  const key = watchKey(input.sessionKey, input.shellId)
  const existing = s.watches.get(key)
  if (existing?.phase === "reported") return
  if (existing?.phase === "watching" || existing?.phase === "ready" || existing?.phase === "held") return
  s.watches.set(key, {
    sessionKey: input.sessionKey,
    shellId: input.shellId,
    command: input.command,
    recordPath: input.recordPath,
    phase: "watching",
  })
  trimWatches(s)
  ensureTimer(s)
}

/**
 * Track a native OpenCode 2.x backgrounded shell so host `<background-result>`
 * notices can be filtered (#150). Does not start the terminal-file poller.
 */
export function trackNativeShellNotice(input: {
  sessionKey: string
  shellId: number
  command: string
  hostShellId?: string
}): void {
  if (!input.sessionKey || !Number.isSafeInteger(input.shellId) || input.shellId < 1) return
  const s = store()
  const key = watchKey(input.sessionKey, input.shellId)
  const existing = s.watches.get(key)
  if (existing?.phase === "reported") return
  if (existing && !existing.nativeHost) return
  if (existing?.phase === "watching" || existing?.phase === "ready" || existing?.phase === "held") {
    if (input.hostShellId && !existing.hostShellId) existing.hostShellId = input.hostShellId
    return
  }
  s.watches.set(key, {
    sessionKey: input.sessionKey,
    shellId: input.shellId,
    command: input.command,
    recordPath: "native",
    ...(input.hostShellId ? { hostShellId: input.hostShellId } : {}),
    phase: "watching",
    nativeHost: true,
  })
  trimWatches(s)
}

function shellIdFromBackgroundResultNote(note: string): { shellId: number; hostId: string } | undefined {
  const match = /<background-result\b[^>]*\bid="([^"]+)"/i.exec(note)
  if (!match?.[1]) return undefined
  const hostId = match[1]
  const asNumber = Number(hostId)
  if (Number.isSafeInteger(asNumber) && asNumber >= 1) return { shellId: asNumber, hostId }
  const digits = hostId.match(/(\d+)/)
  if (!digits) return undefined
  const n = Number(digits[1])
  return Number.isSafeInteger(n) && n >= 1 ? { shellId: n, hostId } : undefined
}

function watchMatchesHostId(watch: ShellCompletionWatch, hostId: string, shellId: number): boolean {
  if (watch.shellId === shellId) return true
  if (watch.hostShellId && watch.hostShellId === hostId) return true
  return false
}

/**
 * Apply #150 one-report / AwaitShell-final / Stop rules to host-emitted
 * background-result notes for tracked native shells. Untracked notes pass.
 * Allowed notices are marked reported so duplicates are suppressed.
 */
export function filterHostBackgroundResultNotes(sessionKey: string, notes: readonly string[]): string[] {
  if (!sessionKey || notes.length === 0) return [...notes]
  const s = store()
  const out: string[] = []
  for (const note of notes) {
    const trimmed = note.trim()
    if (!trimmed.includes("<background-result")) {
      out.push(note)
      continue
    }
    const parsed = shellIdFromBackgroundResultNote(trimmed)
    if (!parsed) {
      out.push(note)
      continue
    }
    const watch = [...s.watches.values()].find(
      (entry) => entry.sessionKey === sessionKey
        && entry.nativeHost
        && watchMatchesHostId(entry, parsed.hostId, parsed.shellId),
    )
    if (!watch) {
      out.push(note)
      continue
    }
    if (watch.phase === "reported") continue
    if (s.awaiting.get(sessionKey)?.has(watch.shellId)) {
      // Hold until AwaitShell releases; sawFinal marks reported without forwarding.
      if (watch.phase === "watching" || watch.phase === "ready") watch.phase = "held"
      continue
    }
    watch.phase = "reported"
    watch.completion = undefined
    out.push(note)
  }
  return out
}

function trimWatches(s: Store): void {
  while (s.watches.size > MAX_WATCHES) {
    const oldest = s.watches.keys().next().value
    if (oldest === undefined) break
    s.watches.delete(oldest)
  }
}

function ensureTimer(s: Store): void {
  if (s.timer) return
  s.timer = setInterval(() => {
    pollCompletions()
  }, POLL_MS)
  s.timer.unref?.()
}

function stopTimerIfIdle(s: Store): void {
  if ([...s.watches.values()].some((watch) =>
    watch.phase === "watching" && !watch.nativeHost && watch.recordPath && watch.recordPath !== "native"
  )) return
  if (!s.timer) return
  clearInterval(s.timer)
  s.timer = undefined
}

/** Read a terminal record's completion footer; undefined while still running. */
export function readTerminalCompletion(recordPath: string): ShellCompletionDetails | undefined {
  let fd: number
  try {
    fd = fs.openSync(recordPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  } catch {
    return undefined
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) return undefined
    const tailLen = Math.min(stat.size, 64 * 1024)
    const tail = Buffer.alloc(tailLen)
    fs.readSync(fd, tail, 0, tailLen, Math.max(0, stat.size - tailLen))
    const text = tail.toString("utf8")
    const footer = /\n---\nexit_code: ([^\n]+)\n(?:elapsed_ms: ([^\n]+)\n)?ended_at: ([^\n]+)\n(?:output_storage_failed: true\n)?---\n$/.exec(text)
    if (!footer) return undefined
    const headLen = Math.min(stat.size, 8 * 1024)
    const head = Buffer.alloc(headLen)
    fs.readSync(fd, head, 0, headLen, 0)
    const header = head.toString("latin1")
    const statusMatch = /\nstatus: (\S+)/.exec(header)
    const status = statusMatch?.[1]?.trim()
    if (status !== "succeeded" && status !== "failed" && status !== "aborted") return undefined
    const exitCode = footer[1]!.trim()
    const state: ShellCompletionState =
      status === "aborted" || exitCode === "unknown" ? "cancelled"
        : status === "succeeded" && (exitCode === "0" || exitCode === "") ? "completed"
          : "error"
    const bodyStart = header.indexOf("\n---\n")
    let output = ""
    if (bodyStart >= 0 && stat.size > bodyStart + 5) {
      const outStart = bodyStart + 5
      const outEnd = Math.max(outStart, stat.size - (footer[0]?.length ?? 0))
      const outLen = Math.min(outEnd - outStart, OUTPUT_TAIL_CHARS + 1)
      if (outLen > 0) {
        const outBuf = Buffer.alloc(outLen)
        fs.readSync(fd, outBuf, 0, outLen, Math.max(outStart, outEnd - outLen))
        output = outBuf.toString("utf8")
        if (outEnd - outStart > OUTPUT_TAIL_CHARS) {
          output = `…\n${output.slice(-(OUTPUT_TAIL_CHARS - 2))}`
        }
      }
    }
    const lines = [
      output.trimEnd() || "(no output)",
      `Record: ${recordPath}`,
      `Exit code: ${exitCode}`,
      footer[2] ? `Elapsed: ${footer[2].trim()} ms` : undefined,
      footer[3] ? `Ended at: ${footer[3].trim()}` : undefined,
    ].filter((line): line is string => !!line)
    return {
      state,
      exitCode,
      ...(footer[2] ? { elapsedMs: footer[2].trim() } : {}),
      ...(footer[3] ? { endedAt: footer[3].trim() } : {}),
      outputTail: lines.join("\n\n"),
    }
  } catch (error) {
    trace(`shell-completion: read failed ${path.basename(recordPath)}: ${error instanceof Error ? error.message : error}`)
    return undefined
  } finally {
    fs.closeSync(fd)
  }
}

function pollCompletions(): void {
  const s = store()
  const sessions = new Set<string>()
  for (const watch of s.watches.values()) {
    if (watch.phase !== "watching") continue
    // Native host notices are filtered, never polled from a terminal file.
    if (watch.nativeHost || watch.recordPath === "native" || !watch.recordPath) continue
    finalizeLostTerminal(watch.recordPath)
    const completion = readTerminalCompletion(watch.recordPath)
    if (!completion) continue
    watch.completion = completion
    const awaiting = s.awaiting.get(watch.sessionKey)?.has(watch.shellId)
    watch.phase = awaiting ? "held" : "ready"
    sessions.add(watch.sessionKey)
  }
  stopTimerIfIdle(s)
  for (const sessionKey of sessions) {
    if (s.compacting.has(sessionKey)) continue
    if ([...s.watches.values()].some((watch) => watch.sessionKey === sessionKey && watch.phase === "ready")) {
      s.onReady?.(sessionKey)
    }
  }
}

/**
 * Consume ready completion notes for a session. No-op while that session is
 * compacting; the watcher re-notifies when compaction ends.
 */
export function takeReadyShellCompletionNotes(sessionKey: string): string[] {
  const s = store()
  if (s.compacting.has(sessionKey)) return []
  const ready = [...s.watches.values()].filter(
    (watch) => watch.sessionKey === sessionKey
      && !watch.nativeHost
      && watch.phase === "ready"
      && watch.completion,
  )
  if (ready.length === 0) return []
  const notes = ready.map((watch) => formatShellCompletionNote({
    shellId: String(watch.shellId),
    command: watch.command,
    state: watch.completion!.state,
    text: watch.completion!.outputTail,
  }))
  for (const watch of ready) {
    watch.phase = "reported"
    watch.completion = undefined
  }
  return notes
}

/** @returns true when an idle deliverer accepted the note. */
export async function deliverIdleShellCompletions(sessionKey: string, notes: string[]): Promise<boolean> {
  const deliver = store().idleDeliver
  if (!deliver || notes.length === 0) return false
  await deliver(sessionKey, notes.join("\n\n"))
  return true
}

export type PersistedShellCompletions = {
  watches: Array<{
    shellId: number
    command: string
    recordPath: string
    phase: ShellCompletionWatch["phase"]
    completion?: ShellCompletionDetails
    hostShellId?: string
    nativeHost?: boolean
  }>
}

export function encodeShellCompletions(sessionKey: string): string | undefined {
  const watches = [...store().watches.values()]
    .filter((watch) => watch.sessionKey === sessionKey && watch.phase !== "reported")
  // Reported ids are persisted so a restart does not notify again.
  const reported = [...store().watches.values()]
    .filter((watch) => watch.sessionKey === sessionKey && watch.phase === "reported")
  if (watches.length === 0 && reported.length === 0) return undefined
  const payload: PersistedShellCompletions = {
    watches: [
      ...watches.map((watch) => ({
        shellId: watch.shellId,
        command: watch.command,
        recordPath: watch.recordPath,
        phase: watch.phase === "held" ? "ready" as const : watch.phase,
        ...(watch.completion ? { completion: watch.completion } : {}),
        ...(watch.hostShellId ? { hostShellId: watch.hostShellId } : {}),
        ...(watch.nativeHost ? { nativeHost: true } : {}),
      })),
      ...reported.map((watch) => ({
        shellId: watch.shellId,
        command: watch.command,
        recordPath: watch.recordPath || ".",
        phase: "reported" as const,
        ...(watch.hostShellId ? { hostShellId: watch.hostShellId } : {}),
        ...(watch.nativeHost ? { nativeHost: true } : {}),
      })),
    ],
  }
  return JSON.stringify(payload)
}

export function restoreShellCompletions(sessionKey: string, blob: string | undefined): void {
  if (!blob) return
  let parsed: PersistedShellCompletions
  try {
    parsed = JSON.parse(blob) as PersistedShellCompletions
  } catch {
    return
  }
  if (!Array.isArray(parsed.watches)) return
  const s = store()
  for (const entry of parsed.watches) {
    if (!Number.isSafeInteger(entry.shellId) || entry.shellId < 1) continue
    if (typeof entry.recordPath !== "string" || !entry.recordPath) continue
    const key = watchKey(sessionKey, entry.shellId)
    if (s.watches.get(key)?.phase === "reported") continue
    const phase = entry.phase === "reported" ? "reported"
      : entry.phase === "ready" || entry.completion ? "ready"
        : "watching"
    s.watches.set(key, {
      sessionKey,
      shellId: entry.shellId,
      command: typeof entry.command === "string" ? entry.command : "",
      recordPath: entry.recordPath,
      phase,
      ...(entry.completion ? { completion: entry.completion } : {}),
      ...(typeof entry.hostShellId === "string" ? { hostShellId: entry.hostShellId } : {}),
      ...(entry.nativeHost ? { nativeHost: true } : {}),
    })
  }
  trimWatches(s)
  if ([...s.watches.values()].some((watch) =>
    watch.sessionKey === sessionKey && watch.phase === "watching" && !watch.nativeHost && watch.recordPath !== "native"
  )) {
    ensureTimer(s)
  }
  // Re-scan watching records that may have finished while the server was down.
  pollCompletions()
}

export function listShellCompletionsForTests(sessionKey?: string): ShellCompletionWatch[] {
  return [...store().watches.values()].filter((watch) => !sessionKey || watch.sessionKey === sessionKey)
}

export function resetShellCompletionsForTests(): void {
  const s = store()
  s.watches.clear()
  s.awaiting.clear()
  s.awaitCalls.clear()
  s.compacting.clear()
  if (s.timer) clearInterval(s.timer)
  s.timer = undefined
  s.idleDeliver = undefined
  s.onReady = undefined
}

export function shellIdFromTerminalPath(filePath: string): number | undefined {
  const id = Number(path.basename(filePath, ".txt"))
  return Number.isSafeInteger(id) && id >= 1 ? id : undefined
}

