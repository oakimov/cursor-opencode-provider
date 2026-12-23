// Frames the Cursor stand-in writes as raw bytes. The subject's own encoder
// drops the fields its schema does not name, so a stand-in that used it would
// send a shape live Cursor no longer does and hide what the provider makes of
// the real one.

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
export function textDelta(text, messageId, { timing = false } = {}) {
  const delta = Buffer.concat([field(1, Buffer.from(text)), field(3, Buffer.from(messageId))])
  const update = field(1, Buffer.concat([field(1, delta), number(25, Date.now())]))
  return timing ? Buffer.concat([update, field(8, Buffer.concat([1, 2, 3, 4, 8].map(double)))]) : update
}
