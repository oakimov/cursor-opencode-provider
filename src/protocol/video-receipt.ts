import { imageContentHash } from "../image-input.js"
import type { NativeVideo } from "../native-media.js"
import { readAllFieldsStrict } from "./struct.js"

const fields = (data: Uint8Array | undefined) => data && readAllFieldsStrict(data)
function bytes(data: Uint8Array | undefined, id: number) {
  return fields(data)?.find(p => p.fn === id)?.bytes
}

/** Verify the encoded AgentClientMessage, before compression. Keep only
 * digests during this Run. A receipt must preserve order and multiplicity. */
export function encodedVideoHashes(request: Uint8Array, expected: readonly NativeVideo[]): string[] {
  let current: Uint8Array | undefined = request
  for (const id of [1, 2, 1, 1, 3]) current = bytes(current, id)
  const clips = fields(current)?.filter(p => p.fn === 23) ?? []
  if (clips.length !== expected.length) return []
  const hashes: string[] = []
  for (const [i, clip] of clips.entries()) {
    const parts = fields(clip.bytes)
    const data = parts?.find(p => p.fn === 8)?.bytes
    const fps = parts?.find(p => p.fn === 4)?.fixed32
    const file = expected[i]!
    if (!data || !Buffer.from(data.buffer, data.byteOffset, data.byteLength).equals(file.data)
      || (fps ? Buffer.from(fps).readFloatLE() : undefined) !==
        (file.fps === undefined ? undefined : Math.fround(file.fps))) return []
    hashes.push(imageContentHash(data))
  }
  return hashes
}

/** Follow only the most recent top-level turn of the returned checkpoint.
 * A matching byte string elsewhere in the blob store proves nothing. */
export function videoReceipt(checkpoint: Uint8Array | undefined, runId: string,
  expected: readonly string[], resolve: (id: Uint8Array) => Uint8Array | undefined): boolean {
  const lookup = (id?: Uint8Array) => id?.length ? resolve(id) : undefined
  const ref = fields(checkpoint)?.filter(p => p.fn === 8).at(-1)?.bytes
  const user = lookup(bytes(bytes(lookup(ref), 1), 1))
  const message = bytes(user, 2)
  if (!message || !runId || Buffer.from(message).toString() !== runId) return false
  const clips = fields(bytes(user, 3))?.filter(p => p.fn === 23) ?? []
  return expected.length > 0 && clips.length === expected.length && clips.every((clip, i) => {
    const parts = fields(clip.bytes)
    if (!parts || parts.some(p => p.fn === 12 && p.varint !== 0n)) return false
    const ref = parts.find(p => p.fn === 1 || p.fn === 8 || p.fn === 9)
    if (!ref) return false
    const data = ref.fn === 8 ? ref.bytes : lookup(ref.fn === 1 ? ref.bytes : bytes(ref.bytes, 1))
    return !!data && imageContentHash(data) === expected[i]
  })
}
