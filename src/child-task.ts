import type { CursorSession } from "./session.js"

/** What the host adapter may tell a Run about a background child. */
export type ChildTaskState =
  | { state: "running" | "missing" | "failed" }
  | { state: "complete"; text: string; calls: number }

export type ChildTaskReader = (parent: string, child: string) => Promise<ChildTaskState>

const MAX_WAIT_MS = 1_000
const LOOKUP_DEADLINE_MS = 1_500
const POLL_MS = 250

const unavailable = {
  error: { error: "Unable to confirm the background task result. Do not launch it again." },
}

/**
 * Answer SubagentAwait (exec #37) for a child whose launch receipt this Run
 * delivered. The pump is the stream's only reader, so a long requested timeout
 * gets a prompt `still_running` and Cursor asks again.
 */
export async function childTaskStatus(
  session: CursorSession,
  args: Record<string, unknown>,
  permitted: boolean,
): Promise<Record<string, unknown>> {
  const agent_id = args.agent_id
  const parent = session.openCodeSessionId
  const reader = session.readChildTask
  // OpenCode 1.x returns no structured launch receipt, so its plugins set no reader.
  if (!reader) {
    return { error: { error: "Checking a background task is not available in this session. Do not launch it again." } }
  }
  if (typeof agent_id !== "string" || !agent_id || agent_id.length > 256 || !parent
    || !permitted || !session.allowTools || session.planReviewDeclined
    || session.sessionPermissionsUnavailable) return unavailable
  const missing = { not_found: { agent_id } }
  let expired = false
  const receipts = session.childTaskIds
  const revoked = () => expired || session.closed || !!session.hostInterrupted || !session.allowTools
    || session.planReviewDeclined || session.sessionPermissionsUnavailable || session.openCodeSessionId !== parent
    || session.childTaskIds !== receipts || !receipts?.has(agent_id)
    || (session.permittedToolNames && !session.permittedToolNames.has("subagent"))
  if (revoked()) return missing
  const deadline = Date.now() + Math.min(MAX_WAIT_MS, Math.max(0, Number(args.timeout_ms) || 0))
  const poll = async () => {
    for (;;) {
      const result = await reader(parent, agent_id)
      if (revoked() || result.state === "missing") return missing
      if (result.state === "failed") return unavailable
      if (result.state === "complete") {
        return { complete: { agent_id, final_message: result.text, tool_call_count: result.calls } }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { still_running: { agent_id } }
      await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, remaining)))
      if (revoked()) return missing
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([poll(), new Promise<typeof unavailable>(resolve => {
      timer = setTimeout(() => resolve(unavailable), LOOKUP_DEADLINE_MS)
    })])
  } catch {
    // The host's own error can carry child details. Keep them out of the Run.
    return unavailable
  } finally {
    expired = true
    clearTimeout(timer)
  }
}
