import type { StrictRawField } from "./struct.js"

// Cursor's echo of an injection carries, besides text #1 and message_id #2, a
// flag and two timestamps (#24–#26, varints) in a recorded 2026 frame; the
// shipped CLI descriptors this client follows predate them.
const APPENDED_ECHO_METADATA = [24, 25, 26]

/** Recognize the same text-only UserMessage in an appended update or a checkpoint.
 * Preserve the original bytes so a receipt can compare exactly what was sent. */
export function injectionEcho(message: readonly StrictRawField[] | undefined) {
  if (!message
    || !message.every((field) => [1, 2].includes(field.fn) ? field.wt === 2 : APPENDED_ECHO_METADATA.includes(field.fn) && field.wt === 0)
    || ![1, 2, ...APPENDED_ECHO_METADATA].every((fn) => message.filter((field) => field.fn === fn).length <= 1)) return undefined
  const text = message.find((field) => field.fn === 1)?.bytes
  const id = message.find((field) => field.fn === 2)?.bytes
  if (!text?.length || !id?.length) return undefined
  return { id, text }
}
