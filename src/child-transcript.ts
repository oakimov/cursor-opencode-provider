import { trace } from "./debug.js"
import { processShared } from "./process-shared.js"
import { childTranscripts, isChildTranscript, openChildTranscript, runtimeRootFromContext, writeChildTranscript } from "./runtime-files.js"
import type { CursorSession } from "./session.js"

/** Cursor IDE's limit for bringing a transcript up to date before it answers. */
const FLUSH_MS = 1_500
// A wait and the pump can refresh the same file concurrently. Only the latest
// lookup may replace it, even if an earlier host request returns last.
const refreshing = processShared("transcript-refresh.v1", () => new Map<string, symbol>())

/**
 * Bring a child's transcript file up to date and return its path. Like Cursor IDE, a slow or failed
 * update still returns the path of the file as it is; no path when there can be no file.
 */
export async function saveChildTranscript(
  session: CursorSession, child: string, permitted = () => session.allowTools,
): Promise<string | undefined> {
  const { childTasks, openCodeSessionId: parent, stream } = session
  const live = () => !session.closed && !session.hostInterrupted && session.stream === stream && permitted()
  if (!childTasks || !parent || !live()) return undefined
  const target = openChildTranscript(runtimeRootFromContext(session.requestContext), parent, child)
  if (!target) return undefined
  const token = Symbol()
  refreshing.set(target, token)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const content = await Promise.race([
      childTasks.transcript(parent, child),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`not ready after ${FLUSH_MS} ms`)), FLUSH_MS)
      }),
    ])
    if (content !== undefined && refreshing.get(target) === token && live()) writeChildTranscript(target, content)
  } catch (error) {
    trace(`subagent transcript: not updated: ${String(error)}`)
  } finally {
    clearTimeout(timer)
    if (refreshing.get(target) === token) refreshing.delete(target)
  }
  return live() && isChildTranscript(target) ? target : undefined
}

const mentionsTranscripts = (value: unknown): boolean => typeof value === "string"
  ? value.includes("agent-transcripts")
  : value !== null && typeof value === "object" && !(value instanceof Uint8Array)
    && Object.values(value).some(mentionsTranscripts)

/**
 * Cursor appends to a transcript while the child works. Here the file is rewritten before a request
 * that names it runs, whichever tool reads it.
 */
export async function refreshMentionedTranscripts(session: CursorSession, request: unknown): Promise<void> {
  if (!session.allowTools || !session.childTasks || !session.openCodeSessionId || !mentionsTranscripts(request)) return
  const children = childTranscripts(runtimeRootFromContext(session.requestContext), session.openCodeSessionId)
  await Promise.all(children.map(child => saveChildTranscript(session, child)))
}
