import type { ChildTaskReader } from "../child-task.js"
import { sessionManager } from "../session.js"
import type { SessionDomain } from "./types.js"

const MAX_FINAL_MESSAGE_BYTES = 256 * 1024

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined

/**
 * OpenCode 2 returns a background child's id in the `subagent` tool's structured
 * result (v2.6.7 packages/core/src/tool/plugin/subagent.ts, `backgroundResult`).
 * The AI SDK reduces that result to prose, which anything can print. Keep the id
 * from the structured receipt, and only for the host call this Run is waiting on.
 */
export function captureChildLaunch(parent: string, callID: string, value: unknown): boolean {
  const result = record(value)
  const sources = [record(result?.metadata), record(result?.output)].filter(source => source !== undefined)
  const id = sources.find(source => source.sessionID != null)?.sessionID
  if (!parent || typeof id !== "string" || id === parent || !/^ses_[A-Za-z0-9_-]{1,220}$/.test(id)) return false
  if (!sources.some(source => source.status === "running")) return false
  if (sources.some(source => (source.status != null && source.status !== "running")
    || (source.sessionID != null && source.sessionID !== id))) return false
  const session = sessionManager.findOpenByOpenCodeSessionId(parent)
  if (!session || session.openCodeSessionId !== parent || session.hostInterrupted) return false
  for (const [exec, pending] of session.pending) {
    if (pending.state !== "pending" || pending.bridged || pending.toolName !== "subagent"
      || (pending.resultField !== "subagent_result" && pending.resultField !== "mcp_result")
      || `cursor_${session.sessionId}_${exec}` !== callID) continue
    // Repeated notifications cannot redirect an already matched launch.
    if (pending.resultMetadata?.hostChildID !== undefined) return pending.resultMetadata.hostChildID === id
    pending.resultMetadata = { ...pending.resultMetadata, hostChildID: id }
    return true
  }
  return false
}

const millis = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : record(value)?.epochMillis
  return typeof n === "number" && Number.isFinite(n) ? n : undefined
}

/**
 * Read a child's final answer through the plugin's session API. Ownership and
 * activity are checked before and after reading its messages, so a follow-up
 * that starts meanwhile reports `running` instead of the previous answer.
 * Reasoning, tool output, errors and the transcript stay in the child.
 */
export function childTaskReader(host: Pick<SessionDomain, "get" | "context">): ChildTaskReader {
  return async (parent, child) => {
    const request = { sessionID: child }
    const before = await host.get(request)
    if (parent === child || before.id !== child || before.parentID !== parent) return { state: "missing" }
    const busy = millis(before.time?.busy)
    const idle = millis(before.time?.idle)
    if (idle === undefined || (busy !== undefined && busy > idle)) return { state: "running" }
    if (!host.context || before.outcome !== "succeeded") return { state: "failed" }
    let calls = 0
    let text = ""
    for (const entry of await host.context(request)) {
      const message = record(entry)
      if (message?.type === "user") {
        text = ""
        calls = 0
      }
      if (message?.type !== "assistant") continue
      // Never return an earlier answer when the final record has no content.
      if (!Array.isArray(message.content)) {
        text = ""
        continue
      }
      const parts = message.content.map(record)
      calls += parts.filter(part => part?.type === "tool").length
      text = message.finish === "stop" ? parts.flatMap(part =>
        part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("") : ""
    }
    const after = await host.get(request)
    if (after.id !== child || after.parentID !== parent) return { state: "missing" }
    if (millis(after.time?.busy) !== busy || millis(after.time?.idle) !== idle) return { state: "running" }
    if (after.outcome !== "succeeded" || !text.trim() || Buffer.byteLength(text) > MAX_FINAL_MESSAGE_BYTES) {
      return { state: "failed" }
    }
    return { state: "complete", text, calls }
  }
}
