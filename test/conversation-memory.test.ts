import { afterEach, expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { getFrozenRequestContext, resetFrozenRequestContextsForTests, setFrozenRequestContext } from "../src/context/frozen.js"
import { getConversationBlob, resetConversationBlobsForTests, setConversationBlob } from "../src/protocol/blob-store.js"
import { getCheckpoint, resetCheckpointsForTests, setCheckpoint } from "../src/protocol/checkpoint.js"
import { bindConversationId, peekConversationId, resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { holdConversation, setSavedPayload } from "../src/protocol/conversation-memory.js"
import {
  conversationCacheFilePath, getPersistedConversation, persistConversation, resetConversationPersistenceForTests,
  setConversationPersistenceHookForTests,
} from "../src/protocol/conversation-persistence.js"
import {
  hydrateConversationState, persistConversationState, resetSnapshotGenerationsForTests,
} from "../src/protocol/conversation-state.js"
import { withTempHostCache } from "./host-cache.js"
import { heldTimers } from "./short-timers.js"

afterEach(() => {
  resetSnapshotGenerationsForTests()
  resetConversationBindingsForTests()
  resetConversationBlobsForTests()
  resetCheckpointsForTests()
  resetFrozenRequestContextsForTests()
  resetConversationPersistenceForTests()
})

const idleTimers = () => heldTimers(ms => ms === 900_000)
const hash = new Uint8Array(32).fill(0xce)
// ConversationStateStructure.summary (#6), a direct blob reference.
const checkpoint = Uint8Array.of(0x32, 32, ...hash)
const data = Uint8Array.of(7, 8, 9)
const requestContext = { rules_info_complete: true }

function seed(sessionKey: string) {
  const conversationId = peekConversationId(sessionKey)
  setCheckpoint(conversationId, checkpoint)
  setConversationBlob(conversationId, hash, data)
  return { sessionKey, conversationId, requestContext }
}

test("idle expiry releases a saved graph together and refills it on every return", () => withTempHostCache(async cache => {
  using timers = idleTimers()
  const input = seed("idle")
  const { sessionKey, conversationId } = input
  setFrozenRequestContext(conversationId, requestContext)
  const frozen = getFrozenRequestContext(conversationId)
  await persistConversationState(cache, input)
  let decodes = 0
  setConversationPersistenceHookForTests(phase => { if (phase === "full-decode") decodes++ })
  for (let cycle = 0; cycle < 2; cycle++) {
    expect(getConversationBlob(conversationId, hash)).toEqual(data)
    timers.elapse()
    expect(getConversationBlob(conversationId, hash)).toBeUndefined()
    expect(getCheckpoint(conversationId)).toBeUndefined()
    // A late save cannot turn the on-disk graph into an empty snapshot.
    await persistConversationState(cache, input)
    await Promise.all([hydrateConversationState(cache, sessionKey), hydrateConversationState(cache, sessionKey)])
    expect(getCheckpoint(conversationId)).toEqual(checkpoint)
    expect(getConversationBlob(conversationId, hash)).toEqual(data)
    expect(getFrozenRequestContext(conversationId)).toBe(frozen)
    expect(decodes).toBe(cycle + 1)
  }
}))

test("a save that keeps the next Run's blobs leaves the conversation releasable", () => withTempHostCache(async cache => {
  using timers = idleTimers()
  const input = seed("stopped")
  const { sessionKey, conversationId } = input
  const next = new Uint8Array(32).fill(0xab)
  setConversationBlob(conversationId, next, data)
  await persistConversationState(cache, { ...input, keepBlobs: true })
  expect(getConversationBlob(conversationId, next)).toEqual(data)
  timers.elapse()
  expect(getCheckpoint(conversationId)).toBeUndefined()
  expect(getConversationBlob(conversationId, hash)).toBeUndefined()
  expect(getConversationBlob(conversationId, next)).toBeUndefined()
  await hydrateConversationState(cache, sessionKey)
  expect(getCheckpoint(conversationId)).toEqual(checkpoint)
  expect(getConversationBlob(conversationId, hash)).toEqual(data)
}))

test("pressure evicts the least recently used idle bytes and overlapping owners protect a large Run", () => {
  using timers = idleTimers()
  const released: string[] = []
  function save(key: string, mib: number) {
    using writer = holdConversation(key)
    setSavedPayload(key, { conversationId: peekConversationId(key), bytes: mib * 1024 * 1024, release: () => released.push(key) })
  }
  save("first", 32)
  save("second", 32)
  holdConversation("first")[Symbol.dispose]()
  expect(released).toEqual([])
  save("third", 1)
  expect(released).toEqual(["second"])
  {
    using reader = holdConversation("active")
    save("active", 80)
    timers.elapse()
    expect(released).toEqual(["second", "first", "third"])
  }
  expect(released).toEqual(["second", "first", "third", "active"])
  timers.elapse()
  expect(released).toHaveLength(4)
})

test("a same-size KV overwrite during the save or a later checkpoint keeps the live graph", () => withTempHostCache(async cache => {
  using timers = idleTimers()
  const input = seed("race")
  const newer = Uint8Array.of(9, 8, 7)
  setConversationPersistenceHookForTests(phase => {
    if (phase === "before-write") setConversationBlob(input.conversationId, hash, newer)
  })
  await persistConversationState(cache, input)
  setConversationPersistenceHookForTests()
  expect((await getPersistedConversation(cache, input.sessionKey))?.blobs[0]?.data).toEqual(data)
  timers.elapse()
  await hydrateConversationState(cache, input.sessionKey)
  expect(getConversationBlob(input.conversationId, hash)).toEqual(newer)
  await persistConversationState(cache, input)
  const later = Uint8Array.of(...checkpoint, 10, 1, 65)
  setCheckpoint(input.conversationId, later)
  timers.elapse()
  expect(getCheckpoint(input.conversationId)).toEqual(later)
  expect(getConversationBlob(input.conversationId, hash)).toEqual(newer)
}))

test("an incomplete, unreadable or failed save revokes eligibility from the previous save", () => withTempHostCache(async cache => {
  using timers = idleTimers()
  for (const kind of ["in-progress", "empty-context", "failed"]) {
    const input = seed(kind)
    await persistConversationState(cache, input)
    setConversationPersistenceHookForTests(phase => {
      if (phase !== "before-write") return
      timers.elapse()
      expect(getConversationBlob(input.conversationId, hash)).toEqual(data)
      if (kind === "failed") throw new Error("no space")
    })
    const error = await persistConversationState(cache, {
      ...input, runInProgress: kind === "in-progress", requestContext: kind === "empty-context" ? {} : requestContext,
    }).then(() => undefined, error => String(error))
    setConversationPersistenceHookForTests()
    if (kind === "failed") expect(error).toContain("no space")
    else expect(error).toBeUndefined()
    timers.elapse()
    expect(getConversationBlob(input.conversationId, hash)).toEqual(data)
    expect(getCheckpoint(input.conversationId)).toEqual(checkpoint)
  }
}))

test("a missing or damaged file leaves no resumable checkpoint, and a reset cannot revive it", () => withTempHostCache(async cache => {
  using timers = idleTimers()
  for (const kind of ["missing", "damaged", "reset"]) {
    const input = seed(kind)
    await persistConversationState(cache, input)
    timers.elapse()
    const file = conversationCacheFilePath(cache, kind)
    if (kind === "missing") await rm(file)
    if (kind === "damaged") await writeFile(file, "truncated")
    if (kind === "reset") bindConversationId(kind, { reset: true })
    expect(await hydrateConversationState(cache, kind)).toBeUndefined()
    expect(getCheckpoint(input.conversationId)).toBeUndefined()
    expect(getConversationBlob(input.conversationId, hash)).toBeUndefined()
    const next = seed(kind)
    await persistConversationState(cache, next)
    timers.elapse()
    expect(getCheckpoint(next.conversationId)).toBeUndefined()
    await hydrateConversationState(cache, kind)
    expect(getConversationBlob(next.conversationId, hash)).toEqual(data)
  }
}))

test("refill ignores a replaced graph and a local update during the read", () => withTempHostCache(async cache => {
  using timers = idleTimers()
  const input = seed("replaced")
  await persistConversationState(cache, input)
  timers.elapse()
  await persistConversation(cache, { ...input, checkpoint, blobs: [] })
  await hydrateConversationState(cache, input.sessionKey)
  expect(getCheckpoint(input.conversationId)).toBeUndefined()

  const live = seed("updated")
  await persistConversationState(cache, live)
  timers.elapse()
  const latest = Uint8Array.of(...checkpoint, 10, 1, 66)
  setConversationPersistenceHookForTests(phase => {
    if (phase === "full-decode") {
      setCheckpoint(live.conversationId, latest)
      setConversationBlob(live.conversationId, hash, Uint8Array.of(42))
    }
  })
  await hydrateConversationState(cache, live.sessionKey)
  expect(getCheckpoint(live.conversationId)).toEqual(latest)
  expect(getConversationBlob(live.conversationId, hash)).toEqual(Uint8Array.of(42))
}))
