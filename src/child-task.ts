import { trace } from "./debug.js"
import { encodeMessage } from "./protocol/messages.js"
import { buildExecHeartbeat } from "./protocol/request.js"
import { buildExecStreamClose } from "./protocol/tools.js"
import type { CursorSession } from "./session.js"
import { writeStreamMessage } from "./stream-write.js"

/** What the host adapter may tell a Run about a background child. */
export type ChildTaskState =
  | { state: "running" | "missing" }
  | { state: "failed"; error: string }
  | { state: "complete"; text: string; calls: number }

export type ChildTaskReader = (parent: string, child: string) => Promise<ChildTaskState>

/** Cursor CLI's per-exec heartbeat period (`agent-exec` handler). */
const HEARTBEAT_MS = 3_000
const POLL_MS = 500

const ARRIVES_BY_ITSELF = "Do not launch it again: its result arrives automatically when it finishes."

/**
 * The background child a subagent exec (#28) waits for, or undefined when the
 * exec launches or resumes one. Cursor CLI's `isAwaitBackgroundMode`: a resume
 * id without a prompt, read-only and not itself in the background.
 */
export function childAwaitTarget(exec: Record<string, unknown>): string | undefined {
  const args = exec.subagent_args as Record<string, unknown> | undefined
  if (!args || args.readonly !== true || args.run_in_background === true) return undefined
  if (typeof args.prompt === "string" && args.prompt.trim()) return undefined
  return typeof args.resume_agent_id === "string" && args.resume_agent_id ? args.resume_agent_id : undefined
}

/**
 * Answer a wait as Cursor CLI's `awaitBackgroundRun` does: once the child
 * settles, or when Cursor aborts the exec, which is how Cursor bounds a wait.
 * It runs beside the pump, so Cursor's other requests are still answered. A
 * closed, stopped or replaced Run takes no answer. Resolves when the wait ends.
 */
export async function awaitChildTask(
  session: CursorSession,
  execId: number,
  agentId: string,
  permitted: () => boolean,
): Promise<void> {
  const { stream, openCodeSessionId: parent } = session
  const reader = session.readChildTask
  const waits = session.childWaits ??= new Map()
  let ended = false
  let abort!: () => void
  const aborted = new Promise<undefined>(resolve => { abort = () => { ended = true; resolve(undefined) } })
  waits.set(execId, abort)
  const live = () => !session.closed && !session.hostInterrupted && session.stream === stream
    && waits.get(execId) === abort
  const failed = (error: string) => ({ error: { agent_id: agentId, error } })

  const settle = async (): Promise<Record<string, unknown> | undefined> => {
    while (live()) {
      const unavailable = failed(`Waiting for a background subagent is not available here. ${ARRIVES_BY_ITSELF}`)
      if (!reader || !parent || !permitted()) return unavailable
      const result = await Promise.race([reader(parent, agentId), aborted])
      if (!permitted()) return unavailable
      // A child that settled meanwhile still has its answer.
      if (!result || (ended && result.state === "running")) return failed("Await timed out while task is still running")
      if (result.state === "missing") return failed(`No background subagent found for id: ${agentId}`)
      if (result.state === "failed") return failed(result.error)
      if (result.state === "complete") {
        return { success: { agent_id: agentId, final_message: result.text, tool_call_count: result.calls } }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([new Promise(resolve => { timer = setTimeout(resolve, POLL_MS) }), aborted])
      clearTimeout(timer)
    }
    return undefined
  }

  const heartbeat = setInterval(() => {
    if (!live()) return abort()
    // Like Cursor CLI, a failed heartbeat is left to the Run's own transport handling.
    void writeStreamMessage(stream, buildExecHeartbeat(execId), `subagent wait heartbeat id=${execId}`, live).catch(() => {})
  }, HEARTBEAT_MS)
  heartbeat.unref?.()
  try {
    const result = await settle().catch((error: unknown) => {
      trace(`subagent wait: host lookup failed id=${execId}: ${String(error)}`)
      return failed(`The background subagent could not be checked. ${ARRIVES_BY_ITSELF}`)
    })
    if (!result) return
    const sent = await writeStreamMessage(stream, encodeMessage("AgentClientMessage", {
      exec_client_message: { id: execId, subagent_result: result },
    }), `subagent wait reply id=${execId}`, live)
    if (!sent) return
    await writeStreamMessage(stream, buildExecStreamClose(execId), `subagent wait close id=${execId}`, live)
    trace(`subagent wait: answered id=${execId} result=${Object.keys(result)[0]}`)
  } catch (error) {
    // The stream is gone. The pump reads the same failure and owns the recovery.
    trace(`subagent wait: reply failed id=${execId}: ${String(error)}`)
  } finally {
    clearInterval(heartbeat)
    if (waits.get(execId) === abort) waits.delete(execId)
  }
}
