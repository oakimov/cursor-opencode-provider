import type { ChildTasks } from "../child-task.js"
import { openChildTranscript, runtimeRootFromContext } from "../runtime-files.js"
import { sessionManager } from "../session.js"
import type { SessionDomain, SessionInfo } from "./types.js"

/** OpenCode's own report bodies (v2.6.7 `subagent-completion.ts`, `subagent-report.ts`). */
const NO_TEXT = "Subagent completed without a text response."
const CANCELLED = "Subagent cancelled"
const FAILED = "Subagent failed"
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,220}$/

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
  if (!parent || typeof id !== "string" || id === parent || !SESSION_ID.test(id)) return false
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
    pending.resultMetadata = {
      ...pending.resultMetadata,
      hostChildID: id,
      hostTranscriptPath: openChildTranscript(runtimeRootFromContext(session.requestContext), parent, id),
    }
    return true
  }
  return false
}

const millis = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : record(value)?.epochMillis
  return typeof n === "number" && Number.isFinite(n) ? n : undefined
}

/** Whether a session's last execution ended. While one runs, `idle` still holds the previous one's end. */
const settled = ({ time }: SessionInfo): boolean => {
  const busy = millis(time?.busy)
  const idle = millis(time?.idle)
  return idle !== undefined && (busy === undefined || busy <= idle)
}

/** Whether the session neither started nor ended an execution between the two reads. */
const sameRound = (a: SessionInfo, b: SessionInfo): boolean =>
  millis(a.time?.busy) === millis(b.time?.busy) && millis(a.time?.idle) === millis(b.time?.idle)

const errorOf = (message: Record<string, unknown> | undefined): string => {
  const reason = record(message?.error)?.message
  return typeof reason === "string" && reason ? reason : FAILED
}

/**
 * Read children through the plugin's session API, and report one as OpenCode's
 * own `<background-result>` does: the last assistant message's text, or why the
 * child failed. `parentID` is the ownership check OpenCode's `subagent` tool
 * makes, so it holds across Runs and restarts. Ownership and activity are
 * checked again after reading the messages, so a follow-up that starts
 * meanwhile reports `running` instead of the previous answer. Reasoning is only
 * in the transcript, as in Cursor's, and tool output only in the child.
 */
export function hostChildTasks(host: Pick<SessionDomain, "get" | "context" | "list">): ChildTasks {
  const owned = async (parent: string, child: string): Promise<SessionInfo | undefined> => {
    if (!SESSION_ID.test(child)) return undefined
    try {
      const info = await host.get({ sessionID: child })
      return info.id === child && info.parentID === parent ? info : undefined
    } catch (error) {
      if (record(error)?._tag === "Session.NotFoundError") return undefined
      throw error
    }
  }
  return {
    async read(parent, child) {
      const before = await owned(parent, child)
      if (!before) return { state: "missing" }
      if (!settled(before)) return { state: "running" }
      if (before.outcome === "interrupted") return { state: "failed", error: CANCELLED }
      if (!host.context) throw new Error("the host has no session.context")

      let calls = 0
      let last: Record<string, unknown> | undefined
      for (const entry of await host.context({ sessionID: child })) {
        const message = record(entry)
        if (message?.type === "user") {
          last = undefined
          calls = 0
        }
        if (message?.type !== "assistant") continue
        last = message
        calls += contentParts(message).filter(part => part.type === "tool").length
      }
      const after = await owned(parent, child)
      if (!after) return { state: "missing" }
      if (!sameRound(before, after)) return { state: "running" }
      if (after.outcome !== "succeeded") return { state: "failed", error: errorOf(last) }
      const text = contentParts(last)
        .flatMap(part => part.type === "text" && typeof part.text === "string" && part.text ? [part.text] : [])
        .join("\n\n")
      return { state: "complete", text: text || NO_TEXT, calls }
    },
    async firstRunning(parent) {
      if (!host.list) throw new Error("the host has no session.list")
      let page = await host.list({ parentID: parent, order: "asc" })
      for (;;) {
        const running = page.data.find(child => child.parentID === parent && !settled(child))
        if (running) return running.id
        if (!page.cursor.next) return undefined
        page = await host.list({ cursor: page.cursor.next })
      }
    },
    async transcript(parent, child) {
      const before = await owned(parent, child)
      if (!before || !host.context) return undefined
      const messages = (await host.context({ sessionID: child })).map(record)
      const after = await owned(parent, child)
      if (!after) return undefined
      const lines: unknown[] = messages.flatMap(transcriptLine)
      if (settled(before) && sameRound(before, after)) {
        lines.push({ type: "turn_ended", ...(
          after.outcome === "succeeded" ? { status: "success" }
            : after.outcome === "interrupted" ? { status: "aborted" }
              : { status: "error", error: errorOf(messages.filter(message => message?.type === "assistant").at(-1)) }) })
      }
      return lines.map(line => `${JSON.stringify(line)}\n`).join("")
    },
  }
}

function contentParts(message: Record<string, unknown> | undefined): Record<string, unknown>[] {
  return Array.isArray(message?.content) ? message.content.map(record).filter(part => part !== undefined) : []
}

/**
 * One line of Cursor's transcript for a stored message (`agent-transcript` package): the text, then
 * the thinking, in one text block, and each tool call's name and input. Cursor keeps no tool output
 * there. OpenCode returns the messages since the last compaction, so its summary stands for the rest.
 */
function transcriptLine(message: Record<string, unknown> | undefined): unknown[] {
  const joined = (values: unknown[]) => values.filter((value): value is string => typeof value === "string" && !!value.trim()).join("\n")
  const line = (role: "user" | "assistant", texts: string[], tools: unknown[] = []) => {
    const text = texts.filter(Boolean).join("\n\n")
    const content = [...(text ? [{ type: "text", text }] : []), ...tools]
    return content.length ? [{ role, message: { content } }] : []
  }
  if (message?.type === "user") {
    const files = (Array.isArray(message.files) ? message.files : []).map(record).map(file =>
      typeof file?.mime === "string" && file.mime.startsWith("image/") ? "[Image]"
        : typeof file?.name === "string" ? `[File: ${file.name}]` : "[File]")
    return line("user", [joined([message.text, ...files])])
  }
  if (message?.type === "compaction" && typeof message.summary === "string" && message.summary.trim()) {
    return line("user", ["[Earlier messages were compacted. Summary:]", message.summary])
  }
  if (message?.type !== "assistant") return []
  const parts = contentParts(message)
  const texts = (type: string) => joined(parts.map(part => part.type === type ? part.text : undefined))
  return line("assistant", [texts("text"), texts("reasoning")], parts.flatMap(part => {
    const input = record(record(part.state)?.input)
    // A call whose input is still arriving is not one yet.
    return part.type === "tool" && input ? [{ type: "tool_use", name: part.name, input }] : []
  }))
}
