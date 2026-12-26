import { trace } from "./debug.js"
import { childTranscripts, openChildTranscript, runtimeRootFromContext, writeChildTranscript } from "./runtime-files.js"
import type { CursorSession } from "./session.js"

/** Cursor IDE's limit for bringing a transcript up to date before it answers. */
const FLUSH_MS = 1_500

/**
 * Bring a child's transcript file up to date and return its path. Like Cursor IDE, a slow or failed
 * update still returns the path of the file as it is; no path when there can be no file.
 */
export async function saveChildTranscript(session: CursorSession, child: string): Promise<string | undefined> {
  const { childTasks, openCodeSessionId: parent } = session
  if (!childTasks || !parent) return undefined
  const target = openChildTranscript(runtimeRootFromContext(session.requestContext), parent, child)
  if (!target) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const content = await Promise.race([
      childTasks.transcript(parent, child),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`not ready after ${FLUSH_MS} ms`)), FLUSH_MS)
      }),
    ])
    if (content !== undefined) writeChildTranscript(target, content)
  } catch (error) {
    trace(`subagent transcript: not updated: ${String(error)}`)
  } finally { clearTimeout(timer) }
  return target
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
