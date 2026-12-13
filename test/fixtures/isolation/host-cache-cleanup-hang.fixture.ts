// Run by test/test-isolation.test.ts in a child `bun test`; only the first test must fail.
import { expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { setConversationPersistenceHookForTests } from "../../../src/protocol/conversation-persistence.js"
import { withTempHostCache } from "../../host-cache.js"

const runRoot = process.env.XDG_CACHE_HOME
let abandonedDir = ""

it("times out while its temp host cache cleanup never ends", () => {
  setConversationPersistenceHookForTests((phase) => phase === "maintenance-start" ? new Promise<void>(() => {}) : undefined)
  return withTempHostCache((cacheDir) => { abandonedDir = cacheDir })
}, 200)

it("runs on the run's own cache root while that cleanup still hangs", () => {
  setConversationPersistenceHookForTests(undefined)
  expect(existsSync(abandonedDir)).toBe(true)
  expect(process.env.XDG_CACHE_HOME).toBe(runRoot)
})
