import { parseEarlyRowToolCallId } from "./early-tool-rows.js"
import { CURSOR_PROVIDER_ID } from "./shared.js"
import { restoreOpenCodeTimeout, withHostShellExitNotice } from "./shell-timeout.js"

/**
 * OpenCode 1 exposes interrupted partial output as successful SDK output:
 * https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/session/message-v2.ts#L325-L346
 * Its shell also completes with exit:null after cancellation and appends its
 * own metadata block (tool/shell.ts L542-L589). Preserve failure in the model
 * projection while retaining progress text. A timed-out shell is stored with
 * a display notice in place of that block and only `state.output` reaches the
 * model, so the projection restores the block. A non-zero exit lives only in
 * metadata, so the projection appends it as OpenCode 2 does. Stored messages
 * are not mutated.
 */
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined

// OpenCode 1.x session/prompt.ts selects the model from the latest user.
// Cursor needs the original ids to recognize a step in a saved checkpoint.
function switchingFromCursor(messages: readonly unknown[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = record(record(messages[i])?.info)
    if (info?.role !== "user") continue
    const destination = record(info.model)?.providerID
    return typeof destination === "string" && destination !== CURSOR_PROVIDER_ID
  }
  return false
}

export function normalizeClassicInterruptedResults(messages: readonly unknown[]): any[] {
  const switching = switchingFromCursor(messages)
  return messages.map(message => {
    const msg = record(message)
    if (!msg || !Array.isArray(msg.parts)) return message
    return { ...msg, parts: msg.parts.map(item => {
      const part = record(item)
      const state = record(part?.state)
      if (part?.type !== "tool" || typeof part.callID !== "string" || !state) return item
      // Replace only our old display rows in the request copy. A real host
      // execution can have the same id format, but is never provider-executed.
      if (switching && record(msg.info)?.providerID === CURSOR_PROVIDER_ID
        && record(part.metadata)?.providerExecuted === true && parseEarlyRowToolCallId(part.callID)) {
        let text: unknown
        if (state.status === "error") text = state.error
        if (state.status === "completed") {
          text = record(state.time)?.compacted ? "[Old tool result content cleared]" : state.output
        }
        if (typeof text === "string") {
          return { type: "text", id: part.id, sessionID: part.sessionID, messageID: part.messageID, text }
        }
      }
      if (!part.callID.startsWith("cursor_")) return item
      const metadata = record(state.metadata)
      const timeoutMs = metadata?.cursorShellTimeoutMs
      if (state.status === "completed" && part.tool === "bash" && typeof state.output === "string"
        && typeof timeoutMs === "number" && Number.isSafeInteger(timeoutMs) && timeoutMs >= 0) {
        return { ...part, state: { ...state, output: restoreOpenCodeTimeout(state.output, timeoutMs) } }
      }
      const exit = metadata?.exit
      if (state.status === "completed" && part.tool === "bash" && typeof state.output === "string"
        && typeof exit === "number" && Number.isSafeInteger(exit) && exit > 0) {
        return { ...part, state: { ...state, output: withHostShellExitNotice(state.output, exit) } }
      }
      const partialError = state.status === "error" && metadata?.interrupted === true
      // Null exit and the native trailing block must agree. Ordinary successful
      // stdout can legitimately contain the same words or markup.
      const shellAbort = state.status === "completed" && part.tool === "bash" && metadata?.exit === null
        && typeof state.output === "string" && /<shell_metadata>\r?\nUser aborted the command\r?\n<\/shell_metadata>\s*$/.test(state.output)
      if (!partialError && !shellAbort) return item
      const message = typeof state.error === "string" && state.error ? state.error : "Tool execution interrupted"
      const progress = shellAbort ? state.output : typeof metadata?.output === "string" ? metadata.output : ""
      const { output: _output, title: _title, attachments: _attachments, ...base } = state
      return { ...part, state: { ...base, status: "error", error: progress ? `${message}\n\n${progress}` : message,
        metadata: { ...metadata, interrupted: false } } }
    }) }
  })
}
