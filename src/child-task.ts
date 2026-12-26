import { saveChildTranscript } from "./child-transcript.js"
import { trace } from "./debug.js"
import { toCursorProviderError } from "./errors.js"
import { encodeMessage } from "./protocol/messages.js"
import { buildExecHeartbeat } from "./protocol/request.js"
import { buildExecStreamClose } from "./protocol/tools.js"
import { sessionManager, type CursorSession } from "./session.js"
import { writeStreamMessage } from "./stream-write.js"

/** What the host adapter may tell a Run about a background child. */
export type ChildTaskState =
  | { state: "running" | "missing" }
  | { state: "failed"; error: string }
  | { state: "complete"; text: string; calls: number }

export type ChildTasks = {
  read(parent: string, child: string): Promise<ChildTaskState>
  /** The parent's oldest child that is still working. */
  firstRunning(parent: string): Promise<string | undefined>
  /** The child's messages as Cursor's transcript lines, or undefined when it is not this parent's. */
  transcript(parent: string, child: string): Promise<string | undefined>
}

/** Cursor's per-exec heartbeat period (`agent-exec` handler, shared by its CLI and IDE). */
const HEARTBEAT_MS = 3_000
const POLL_MS = 500

const ARRIVES_BY_ITSELF = "Do not launch it again: its result arrives automatically when it finishes."

/** `timeoutMs` is set for `SubagentAwait` only. Cursor bounds the other form by aborting the exec. */
export type ChildWait = { agentId: string; timeoutMs?: number }

// Each wait owns a heartbeat and up to two host polls per second. Both
// request forms share one budget per Run, independent of the child count.
const MAX_CHILD_WAITS = 16

/** Undefined admits a new wait. A repeated open exec already owns its reply.
 * The pump must drain excess replies inline to bound the write queue too. */
export function childWaitRefusal(session: CursorSession, id: number, wait: ChildWait): Uint8Array[] | undefined {
  const waits = session.childWaits
  if (waits?.has(id)) return []
  if (!waits || waits.size < MAX_CHILD_WAITS) return undefined
  const field = wait.timeoutMs === undefined ? "subagent_result" : "subagent_await_result"
  const error = { agent_id: wait.agentId, error: `Too many concurrent subagent waits. ${ARRIVES_BY_ITSELF}` }
  return [
    encodeMessage("AgentClientMessage", { exec_client_message: { id, [field]: { error } } }),
    buildExecStreamClose(id),
  ]
}

/**
 * Cursor's two requests to wait for a background child, or undefined for any other exec:
 * - `subagent_await_args` #37, which Cursor IDE answers (`awaitBackgroundSubagentBounded`);
 * - `subagent_args` #28 with a resume id, read-only, without a prompt and not itself in the
 *   background, which Cursor CLI answers (`isAwaitBackgroundMode`). Any other #28 launches or
 *   resumes a child.
 */
export function childWaitRequest(exec: Record<string, unknown>): ChildWait | undefined {
  const bounded = exec.subagent_await_args as Record<string, unknown> | undefined
  if (bounded) {
    return {
      agentId: typeof bounded.agent_id === "string" ? bounded.agent_id : "",
      timeoutMs: typeof bounded.timeout_ms === "number" ? bounded.timeout_ms : 0,
    }
  }
  const args = exec.subagent_args as Record<string, unknown> | undefined
  if (!args || args.readonly !== true || args.run_in_background === true) return undefined
  if (typeof args.prompt === "string" && args.prompt.trim()) return undefined
  return typeof args.resume_agent_id === "string" && args.resume_agent_id ? { agentId: args.resume_agent_id } : undefined
}

/**
 * Answer a wait as the Cursor client that owns the request does: once the child settles, when
 * `timeoutMs` has passed, or when Cursor aborts the exec. It runs beside the pump, so Cursor's
 * other requests are still answered. A closed, stopped or replaced Run takes no answer. Resolves
 * when the wait ends.
 */
export async function awaitChildTask(
  session: CursorSession,
  execId: number,
  wait: ChildWait,
  permitted: () => boolean,
): Promise<void> {
  const { stream, openCodeSessionId: parent, childTasks } = session
  const bounded = wait.timeoutMs !== undefined
  const deadline = Date.now() + (wait.timeoutMs ?? Infinity)
  let agentId = wait.agentId
  const waits = session.childWaits ??= new Map()
  let ended = false
  let abort!: () => void
  const aborted = new Promise<undefined>(resolve => { abort = () => { ended = true; resolve(undefined) } })
  waits.set(execId, abort)
  const live = () => !session.closed && !session.hostInterrupted && session.stream === stream && !stream.isClosed()
    && waits.get(execId) === abort
  const failed = (error: string) => ({ error: { agent_id: agentId, error } })
  const missing = () => bounded ? { not_found: { agent_id: agentId } } : failed(`No background subagent found for id: ${agentId}`)
  const interrupted = () => failed(bounded ? "aborted" : "Await timed out while task is still running")
  const unavailable = () => ({
    error: { agent_id: wait.agentId, error: `Waiting for a background subagent is not available here. ${ARRIVES_BY_ITSELF}` },
  })

  // A positive deadline covers discovery and each in-flight read too. Zero
  // asks for one snapshot without polling. A uint32 can exceed a JS timer.
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  const expired = Symbol()
  const timeout = new Promise<typeof expired>(resolve => {
    if (!wait.timeoutMs) return
    const arm = () => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) resolve(expired)
      else deadlineTimer = setTimeout(arm, Math.min(remaining, 2_147_483_647))
    }
    arm()
  })

  /** Only Cursor IDE's wait names the transcript. */
  const transcript = async () => {
    const file = await saveChildTranscript(session, agentId, () => live() && permitted())
    return file ? { transcript_path: file } : {}
  }

  const settle = async (): Promise<Record<string, unknown> | undefined> => {
    if (!childTasks || !parent || !permitted()) return unavailable()
    // Cursor IDE also takes the parent's own id, for its first background child.
    if (bounded && (agentId === parent || agentId === session.conversationId)) {
      const child = await Promise.race([childTasks.firstRunning(parent), aborted, timeout])
      if (ended) return interrupted()
      if (child === expired) return unavailable()
      if (!child) return missing()
      agentId = child
    }
    let running = false
    while (live()) {
      if (ended) return interrupted()
      if (!permitted()) return unavailable()
      const result = await Promise.race([childTasks.read(parent, agentId), aborted, timeout])
      if (!permitted()) return unavailable()
      if (result === expired) {
        // Never claim an unchecked id belongs to this parent.
        if (!running) return unavailable()
        break
      }
      // A child that settled meanwhile still has its answer.
      if (!result || (ended && result.state === "running")) return interrupted()
      if (result.state === "missing") return missing()
      if (result.state === "failed") return failed(result.error)
      if (result.state === "complete") {
        const answer = { agent_id: agentId, final_message: result.text, tool_call_count: result.calls }
        if (!bounded) return { success: answer }
        return { complete: { ...answer, ...await transcript() } }
      }
      running = true
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        new Promise(resolve => { timer = setTimeout(resolve, Math.min(POLL_MS, remaining)) }),
        aborted,
      ])
      clearTimeout(timer)
      if (Date.now() >= deadline) break
    }
    if (!live()) return undefined
    if (ended) return interrupted()
    if (!permitted()) return unavailable()
    const named = await transcript()
    return ended ? interrupted() : { still_running: { agent_id: agentId, ...named } }
  }

  let heartbeatPending = false
  const heartbeat = setInterval(() => {
    if (!live()) return abort()
    if (heartbeatPending) return
    heartbeatPending = true
    // Like Cursor, a failed heartbeat is left to the Run's own transport handling.
    void writeStreamMessage(stream, buildExecHeartbeat(execId), `subagent wait heartbeat id=${execId}`, live)
      .catch(() => {}).finally(() => { heartbeatPending = false })
  }, HEARTBEAT_MS)
  heartbeat.unref?.()
  try {
    const result = await settle().catch((error: unknown) => {
      trace(`subagent wait: host lookup failed id=${execId}: ${String(error)}`)
      return failed(`The background subagent could not be checked. ${ARRIVES_BY_ITSELF}`)
    })
    if (!result) return
    // Permission may change while this reply queues behind another write.
    let reply = result
    const sent = await writeStreamMessage(stream, () => {
      if (!permitted()) reply = unavailable()
      else if (ended && "still_running" in reply) reply = interrupted()
      return encodeMessage("AgentClientMessage", {
        exec_client_message: { id: execId, [bounded ? "subagent_await_result" : "subagent_result"]: reply },
      })
    }, `subagent wait reply id=${execId}`, live)
    if (!sent) return
    await writeStreamMessage(stream, buildExecStreamClose(execId), `subagent wait close id=${execId}`, live)
    trace(`subagent wait: answered id=${execId} result=${Object.keys(reply)[0]}`)
  } catch (error) {
    trace(`subagent wait: reply failed id=${execId}: ${String(error)}`)
    if (live()) sessionManager.close(session, "reply-write-failed", toCursorProviderError(error, {
      replaySafe: false, fallback: "Cursor subagent wait reply failed",
    }))
  } finally {
    clearTimeout(deadlineTimer)
    clearInterval(heartbeat)
    if (waits.get(execId) === abort) waits.delete(execId)
    if (!waits.size && !session.closed && session.stream === stream) session.resumeAfterChildWait?.()
  }
}
