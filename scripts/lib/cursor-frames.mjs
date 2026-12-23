// Frames the Cursor stand-in writes as raw bytes. The subject's own encoder
// drops the fields its schema does not name, so a stand-in that used it would
// send a shape live Cursor no longer does and hide what the provider makes of
// the real one.

import { randomUUID } from "node:crypto"

const varint = (value) => {
  const out = []
  for (; value > 0x7f; value = Math.floor(value / 128)) out.push((value & 0x7f) | 0x80)
  return [...out, value]
}
const field = (number, body) => Buffer.concat([Buffer.from([...varint(number * 8 + 2), ...varint(body.length)]), body])
const number = (id, value) => Buffer.from([...varint(id * 8), ...varint(value)])
const double = (id) => Buffer.from([id * 8 + 1, 0, 0, 0, 0, 0, 0, 0, 0])

/**
 * One text delta as Cursor sends it since 2026-12-22: AgentServerMessage #1 →
 * InteractionUpdate text_delta #1 {text #1, message id #3} beside
 * message_started_at_ms #25. With `timing`, ttft_breakdown #8 follows, as on
 * the first output of a Run. Layouts: `1:2{1:2{1:2,3:2},25:0}` and the same
 * with `,8:2{1:1,2:1,3:1,4:1,8:1}`.
 */
export function textDelta(text, messageId, { timing = false, repeatId = false } = {}) {
  const id = field(3, Buffer.from(messageId))
  const delta = Buffer.concat([field(1, Buffer.from(text)), id, ...(repeatId ? [id] : [])])
  const update = field(1, Buffer.concat([field(1, delta), number(25, Date.now())]))
  return timing ? Buffer.concat([update, field(8, Buffer.concat([1, 2, 3, 4, 8].map(double)))]) : update
}

// Exercise both layouts in the same Run. Keep one id across the block,
// including when the first character takes two UTF-16 code units.
export function textBlock(text, { timing = true, repeatId = false } = {}) {
  const id = randomUUID()
  const [first] = text
  if (!first || first === text) return [textDelta(text, id, { timing, repeatId })]
  return [textDelta(first, id, { timing }), textDelta(text.slice(first.length), id, { repeatId })]
}

/** String arguments as Cursor sends McpArgs.args #2: one map entry {key #1, Value #2 {string_value #3}} each. */
export function stringArgs(args) {
  return Object.entries(args).map(([key, value]) =>
    Buffer.concat([field(1, Buffer.from(key)), field(2, field(3, Buffer.from(value)))]))
}

// Only prepended turns carry the interrupted history. A match in a tool
// description, request context or the new prompt would prove nothing.
export function rebuiltHistoryHolds(request, expected) {
  const action = request.action?.user_message_action
  const history = (action?.prepend_user_messages ?? []).map(part => part.text).join("\n")
  let offset = 0
  for (const text of expected) {
    const index = history.indexOf(text)
    if (!text || index < offset || index !== history.lastIndexOf(text)) return false
    offset = index + text.length
  }
  return true
}
