import { createHash } from "node:crypto"
import { processShared } from "./process-shared.js"

export type LostRequest = {
  conversationId: string
  checkpointKey: string
  /** Everything Cursor has not checkpointed, as the last attempt sent it. */
  text: string
  /** That attempt's own live text, before anything was prepended. */
  latest: string
  /** No Run has checkpointed it yet: the host compacted first, and this turn must send it. */
  unsent?: true
  /** Cursor checkpointed this compaction-held request, and the turn has not ended yet. */
  activeTurn?: true
}

const MAX_RECORDS = 1_024

const records = () => processShared("lost-request.v2", () => new Map<string, LostRequest>())

export function checkpointKey(bytes: Uint8Array | undefined): string {
  if (!bytes?.length) return "none"
  return createHash("sha256").update(bytes).digest("hex")
}

function prependLostText(text: string, prefix: string): string {
  // "." stands for a turn without text of its own, such as a summary copy left out.
  if (!text || text === ".") return prefix
  // The host already resends the lost text ahead of this one (OpenCode 1.x
  // merges user messages left without a reply into one live turn).
  if (
    text === prefix
    || text.startsWith(`${prefix}\n\n`)
    || text.startsWith(`${prefix}\n<system-reminder>`)
  ) {
    return text
  }
  return `${prefix}\n\n${text}`
}

/**
 * Prepend a user message whose Run never received a newer checkpoint.
 * A history rebuild already contains an ordinary lost request, so that path
 * drops it. An `unsent` request held back by compaction is missing from host
 * history even on a rebase, so it stays `unsent` (rebound to the current
 * conversation/checkpoint) until Cursor stores a newer checkpoint (`noteCheckpoint`).
 * A retry is the previous attempt's live text again: it sends what that
 * attempt sent. A host that sends the same note before every attempt must not
 * pile it up. Any other text is a new request and is appended, even when it
 * repeats an older one (red, blue, then red again).
 */
export function carryLostRequest(input: {
  sessionKey: string
  conversationId: string
  checkpoint: Uint8Array | undefined
  text: string
  rebuildFromHistory: boolean
}): string {
  const map = records()
  const record = map.get(input.sessionKey)
  if (!record) return input.text
  if (record.activeTurn) {
    // An activeTurn request was already checkpointed in the previous turn and
    // must never be prepended onto a fresh user turn.
    map.delete(input.sessionKey)
    return input.text
  }
  const key = checkpointKey(input.checkpoint)
  if (record.unsent) {
    if (!input.rebuildFromHistory && (record.conversationId !== input.conversationId || record.checkpointKey !== key)) {
      map.delete(input.sessionKey)
      return input.text
    }
    if (record.conversationId !== input.conversationId || record.checkpointKey !== key) {
      setRecord(input.sessionKey, {
        conversationId: input.conversationId,
        checkpointKey: key,
        text: record.text,
        latest: record.text,
        unsent: true,
      })
    }
    return prependLostText(input.text, record.text)
  }
  if (
    input.rebuildFromHistory
    || record.conversationId !== input.conversationId
    || record.checkpointKey !== key
  ) {
    map.delete(input.sessionKey)
    return input.text
  }
  if (input.text === record.latest) return record.text
  // The host already resends the lost text ahead of this one (OpenCode 1.x
  // merges user messages left without a reply into one live turn).
  if (input.text === record.text || input.text.startsWith(`${record.text}\n\n`)
    || input.text.startsWith(`${record.text}\n<system-reminder>`)) return input.text
  map.delete(input.sessionKey)
  // "." stands for a turn without text of its own, such as a summary copy left out.
  if (input.text === ".") return record.text
  return `${record.text}\n\n${input.text}`
}

/** `text` is what this turn sends; `latest` is its own live text (defaults to `text`). */
export function rememberLostRequest(input: {
  sessionKey: string
  conversationId: string
  checkpoint: Uint8Array | undefined
  text: string
  latest?: string
  unsent?: boolean
}): void {
  if (!input.sessionKey || !input.text || input.text === ".") return
  setRecord(input.sessionKey, {
    conversationId: input.conversationId,
    checkpointKey: checkpointKey(input.checkpoint),
    text: input.text,
    latest: input.latest ?? input.text,
    ...(input.unsent ? { unsent: true } : {}),
  })
}

/** A session that never sends another turn must not keep its record forever. */
function setRecord(sessionKey: string, record: LostRequest): void {
  const map = records()
  map.delete(sessionKey)
  map.set(sessionKey, record)
  while (map.size > MAX_RECORDS) {
    const oldest = map.keys().next().value as string | undefined
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * A checkpoint other than the one this turn was sent on means Cursor kept the
 * turn. Ordinary lost requests are dropped; a compaction-held request moves
 * from `unsent` to `activeTurn` until the turn ends so a mid-turn rebuild
 * still knows the task that started it.
 */
export function noteCheckpoint(sessionKey: string | undefined, bytes: Uint8Array): void {
  if (!sessionKey) return
  const map = records()
  const record = map.get(sessionKey)
  if (!record) return
  const key = checkpointKey(bytes)
  if (key === record.checkpointKey) return
  if (record.unsent || record.activeTurn) {
    setRecord(sessionKey, {
      conversationId: record.conversationId,
      checkpointKey: key,
      text: record.text,
      latest: record.text,
      activeTurn: true,
    })
    return
  }
  map.delete(sessionKey)
}

/** Keep a compaction-held request attached across a conversation rebase reset. */
export function rebindCompactionTurnRequest(
  sessionKey: string | undefined,
  conversationId: string,
  checkpoint: Uint8Array | undefined,
): void {
  if (!sessionKey) return
  const record = records().get(sessionKey)
  if (!record || (!record.unsent && !record.activeTurn)) return
  setRecord(sessionKey, {
    conversationId,
    checkpointKey: checkpointKey(checkpoint),
    text: record.text,
    latest: record.text,
    ...(record.unsent ? { unsent: true } : { activeTurn: true }),
  })
}

/** End tracking of a compaction-held request once its turn finishes. */
export function clearActiveTurnRequest(sessionKey: string | undefined): void {
  if (!sessionKey) return
  const map = records()
  if (map.get(sessionKey)?.activeTurn) map.delete(sessionKey)
}

export function hasCompactionTurnRequest(sessionKey: string | undefined): boolean {
  if (!sessionKey) return false
  const record = records().get(sessionKey)
  return !!(record?.unsent || record?.activeTurn)
}

export function peekLostRequest(sessionKey: string): Readonly<LostRequest> | undefined {
  return records().get(sessionKey)
}

export function hasLostRequest(sessionKey: string | undefined): boolean {
  return !!sessionKey && records().has(sessionKey)
}

export function dropLostRequest(sessionKey: string | undefined): void {
  if (sessionKey) records().delete(sessionKey)
}

export function serializeLostRequest(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) return undefined
  const record = records().get(sessionKey)
  return record ? JSON.stringify(record) : undefined
}

export function restoreLostRequest(sessionKey: string, raw: string | undefined): void {
  if (!raw || records().has(sessionKey)) return
  let parsed: Partial<LostRequest>
  try {
    parsed = JSON.parse(raw) as Partial<LostRequest>
  } catch {
    return
  }
  if (
    typeof parsed.conversationId !== "string"
    || typeof parsed.checkpointKey !== "string"
    || typeof parsed.text !== "string"
    || parsed.text.length === 0
    || (parsed.latest !== undefined && typeof parsed.latest !== "string")
  ) return
  setRecord(sessionKey, {
    conversationId: parsed.conversationId,
    checkpointKey: parsed.checkpointKey,
    text: parsed.text,
    latest: parsed.latest ?? parsed.text,
    ...(parsed.unsent === true ? { unsent: true } : parsed.activeTurn === true ? { activeTurn: true } : {}),
  })
}

export function resetLostRequestsForTests(): void {
  records().clear()
}
