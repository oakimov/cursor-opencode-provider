import { processShared } from "./process-shared.js"

/** OpenCode sessions remembered, oldest dropped first. */
const MAX_LOST_RUN_SESSIONS = 256
/** Calls remembered per session, oldest dropped first. */
const MAX_LOST_RUN_CALLS = 256

type LostRunRecord = {
  conversationId: string
  /** `sessionId:execId` of host calls still running when their Run was lost. */
  calls: string[]
  /** The conversation was rebuilt from host history; its first checkpoint has not arrived yet. */
  rebuilt?: true
}

/**
 * Host calls whose Run was lost while they ran, by OpenCode session id. Their
 * results can reach no Run, so only host history will hold them, while the
 * conversation's checkpoint predates them. Shared by every copy of this package
 * in the process, as plain data. Bounded by count and not by age: a host tool
 * can finish hours after its Run was lost.
 */
const lostRunCalls = processShared("lost-run-calls.v1", () => new Map<string, LostRunRecord>())

function store(sessionKey: string, record: LostRunRecord): void {
  lostRunCalls.delete(sessionKey)
  lostRunCalls.set(sessionKey, record)
  while (lostRunCalls.size > MAX_LOST_RUN_SESSIONS) lostRunCalls.delete(lostRunCalls.keys().next().value!)
}

/** A Run was lost while the host still ran these calls. */
export function rememberLostRunCalls(sessionKey: string, conversationId: string, calls: readonly string[]): void {
  if (calls.length === 0) return
  const known = lostRunCalls.get(sessionKey)
  const same = known?.conversationId === conversationId ? known : undefined
  store(sessionKey, {
    ...same,
    conversationId,
    calls: [...new Set([...same?.calls ?? [], ...calls])].slice(-MAX_LOST_RUN_CALLS),
  })
}

/**
 * The session moved to a conversation seeded from host history. Until its first
 * checkpoint only that seed holds the tool results, and an ordinary turn without
 * a checkpoint leaves them out, so a Run that fails before then is rebuilt again.
 */
export function noteConversationRebuilt(sessionKey: string, conversationId: string): void {
  store(sessionKey, { conversationId, calls: [], rebuilt: true })
}

/**
 * Whether host history holds results the conversation lacks. `finished` holds
 * `sessionId:execId` of each result that was not interrupted. A record of
 * another conversation is dropped.
 */
export function lacksLostRunResults(
  sessionKey: string,
  conversationId: string | undefined,
  finished: ReadonlySet<string>,
  hasCheckpoint: boolean,
): boolean {
  const record = lostRunCalls.get(sessionKey)
  if (!record) return false
  if (record.conversationId !== conversationId) {
    lostRunCalls.delete(sessionKey)
    return false
  }
  return (record.rebuilt === true && !hasCheckpoint) || record.calls.some((call) => finished.has(call))
}

export function resetLostRunCallsForTests(): void {
  lostRunCalls.clear()
}
