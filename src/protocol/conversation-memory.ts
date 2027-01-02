import { isActiveConversationBinding } from "./conversation-bind.js"

/**
 * A saved checkpoint and its blobs may leave memory together. Only idle
 * payloads count toward the budget. Taking a lease removes the session from
 * the LRU until the last overlapping user (including a held Run) leaves.
 * Like the payloads themselves this cache is local to one module copy.
 */
const CONVERSATION_IDLE_MS = 15 * 60_000
const MAX_IDLE_BYTES = 64 * 1024 * 1024

type Payload = { conversationId: string; bytes: number; release: () => void }
type Entry = { users: number; payload?: Payload }
const active = new Map<string, Entry>()
const idle = new Map<string, { payload: Payload; timer: ReturnType<typeof setTimeout> }>()
let idleBytes = 0

function take(sessionKey: string): Payload | undefined {
  const entry = idle.get(sessionKey)
  if (!entry) return undefined
  clearTimeout(entry.timer)
  idle.delete(sessionKey)
  idleBytes -= entry.payload.bytes
  return entry.payload
}

function evict(sessionKey: string): void {
  take(sessionKey)?.release()
}

export function holdConversation(sessionKey: string | undefined): Disposable {
  if (!sessionKey) return { [Symbol.dispose]() {} }
  const entry = active.get(sessionKey) ?? { users: 0, payload: take(sessionKey) }
  // A different module copy can reset the shared binding while this copy
  // is idle. Retire our old graph before the new one takes its place.
  if (!entry.users && entry.payload && !isActiveConversationBinding(sessionKey, entry.payload.conversationId)) {
    entry.payload.release()
    entry.payload = undefined
  }
  active.set(sessionKey, entry)
  entry.users++
  return {
    [Symbol.dispose]() {
      if (--entry.users || active.get(sessionKey) !== entry) return
      active.delete(sessionKey)
      const { payload } = entry
      if (!payload) return
      if (payload.bytes > MAX_IDLE_BYTES) return payload.release()
      const timer = setTimeout(() => evict(sessionKey), CONVERSATION_IDLE_MS)
      timer.unref?.()
      idle.set(sessionKey, { payload, timer })
      idleBytes += payload.bytes
      while (idleBytes > MAX_IDLE_BYTES) evict(idle.keys().next().value!)
    },
  }
}

/** Update eligibility inside the lease that wrote or restored the snapshot. */
export function setSavedPayload(sessionKey: string, payload: Payload | undefined): void {
  const entry = active.get(sessionKey)
  if (entry) entry.payload = payload
}

export function resetConversationMemoryForTests(): void {
  for (const entry of idle.values()) clearTimeout(entry.timer)
  active.clear()
  idle.clear()
  idleBytes = 0
}
