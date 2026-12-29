import { afterEach, describe, expect, it, spyOn } from "bun:test"
import * as files from "node:fs/promises"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  readUsage,
  resetUsageCacheForTests,
  usageAccountKey,
  UsageAccountChangedError,
  USAGE_RETRY_MS,
  watchUsage,
  type UsageState,
} from "../src/usage-cache.js"
import { USAGE_CACHE_DIR } from "../src/shared.js"
import { USAGE_SNAPSHOT_VERSION, type CursorUsageSnapshot } from "../src/usage-limits.js"
import { useTempHostCache } from "./host-cache.js"
import { posixModes } from "./platform.js"
import { waitUntil } from "./wait-until.js"

useTempHostCache()

const roots: string[] = []
const T0 = 1_900_000_000_000

afterEach(async () => {
  resetUsageCacheForTests()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(os.tmpdir(), "cursor-usage-"))
  roots.push(value)
  return value
}

function jwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "none" })}.${part(payload)}.sig`
}

function snapshot(fetchedAt: number, usedPercent = 10): CursorUsageSnapshot {
  return {
    version: USAGE_SNAPSHOT_VERSION,
    fetchedAt,
    period: "monthly",
    lanes: [{ id: "total", label: "Total", usedPercent }],
  }
}

function recordFile(cacheRoot: string, token: string): string {
  return path.join(cacheRoot, USAGE_CACHE_DIR, `${usageAccountKey(token).key}.json`)
}

function clock(start = T0) {
  let value = start
  return { now: () => value, advance: (ms: number) => { value += ms } }
}

const tokenA = jwt({ sub: "auth0|user-a", exp: 9_999_999_999 })
const tokenB = jwt({ sub: "auth0|user-b", exp: 9_999_999_999 })

describe("usage account key", () => {
  it("names the file by the token's subject so a renewed token keeps its account", () => {
    const renewed = jwt({ sub: "auth0|user-a", exp: 1 })
    expect(usageAccountKey(tokenA)).toEqual(usageAccountKey(renewed))
    expect(usageAccountKey(tokenA).key).not.toBe(usageAccountKey(tokenB).key)
    expect(usageAccountKey(tokenA)).toEqual({ key: "h-d62c736ab7b2c546ce8bfb8857a01ef703f0c59152cce6a8de3fd83b2b71e7b2", persistent: true })
    expect(usageAccountKey(tokenA).key).toMatch(/^h-[a-f0-9]{64}$/)
    expect(usageAccountKey("opaque-token")).toMatchObject({ persistent: false })
    // The longest temporary file name, `.<key>.json.<pid>.<uuid>.tmp`, stays within 255 bytes.
    const longest = usageAccountKey(jwt({ sub: "x".repeat(142), exp: 1 }))
    expect(longest).toMatchObject({ persistent: true })
    expect(Buffer.byteLength(`.${longest.key}.json.4194304.${"0".repeat(36)}.tmp`)).toBeLessThanOrEqual(255)
    expect(usageAccountKey(jwt({ sub: "x".repeat(143), exp: 1 }))).toMatchObject({ persistent: false })
    // Bounded by UTF-8 bytes, not the subject's characters: these 96 take 192 UTF-8 bytes.
    expect(usageAccountKey(jwt({ sub: "é".repeat(96), exp: 1 }))).toMatchObject({ persistent: false })
  })
})

describe("readUsage", () => {
  it("separates concurrent selections, disk snapshots, file events and failure backoff for one subject", async () => {
    const cacheRoot = await root()
    const time = clock()
    const options = { cacheRoot, maxAgeMs: 30_000, now: time.now }
    const seen: UsageState[] = []
    const stop = watchUsage(tokenA, state => seen.push(state), { ...options, teamId: 222 })
    const read = (teamId: number, usedPercent: number) => readUsage(tokenA, {
      ...options, teamId, fetch: async () => snapshot(time.now(), usedPercent),
    })
    try {
      const [first, second] = await Promise.all([read(111, 10), read(222, 20)])
      expect(first.snapshot).toEqual(snapshot(T0, 10))
      expect(second.snapshot).toEqual(snapshot(T0, 20))
      await waitUntil(() => seen.length > 0)
      expect(seen).toEqual([second])
    } finally {
      stop()
    }
    resetUsageCacheForTests()
    expect((await read(222, 30)).snapshot).toEqual(snapshot(T0, 20))
    time.advance(31_000)
    const failed = await readUsage(tokenA, { ...options, teamId: 111, fetch: async () => { throw new Error("down") } })
    expect(failed.snapshot).toEqual(snapshot(T0, 10))
    expect(failed.retryAt).toBeDefined()
    expect(await read(222, 30)).toEqual({ snapshot: snapshot(time.now(), 30) })
    expect(usageAccountKey("opaque-token", 111).key).not.toBe(usageAccountKey("opaque-token", 222).key)
  })

  it("fetches once, serves the fresh record, and refetches after the window", async () => {
    const cacheRoot = await root()
    const time = clock()
    let fetches = 0
    const options = {
      maxAgeMs: 30_000,
      cacheRoot,
      now: time.now,
      fetch: async () => snapshot(time.now(), ++fetches * 10),
    }
    const [first, second] = await Promise.all([readUsage(tokenA, options), readUsage(tokenA, options)])
    expect(fetches).toBe(1)
    expect(first).toEqual({ snapshot: snapshot(T0, 10) })
    expect(second).toEqual(first)
    time.advance(29_999)
    expect(await readUsage(tokenA, options)).toEqual(first)
    expect(fetches).toBe(1)
    time.advance(1)
    expect((await readUsage(tokenA, options)).snapshot?.lanes[0]?.usedPercent).toBe(20)
    expect(fetches).toBe(2)
  })

  it("stores no token, keeps accounts apart, and serves another process's file", async () => {
    const cacheRoot = await root()
    const time = clock()
    await readUsage(tokenA, { maxAgeMs: 30_000, cacheRoot, now: time.now, fetch: async () => snapshot(T0, 11) })
    await readUsage(tokenB, { maxAgeMs: 30_000, cacheRoot, now: time.now, fetch: async () => snapshot(T0, 22) })
    const fileA = recordFile(cacheRoot, tokenA)
    const text = await readFile(fileA, "utf8")
    expect(text).not.toContain(tokenA)
    expect(text).not.toContain("user-a")
    if (posixModes) expect((await stat(fileA)).mode & 0o777).toBe(0o600)
    expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toHaveLength(2)

    // A second process starts with no memory of its own.
    resetUsageCacheForTests()
    const fresh = await readUsage(tokenA, {
      maxAgeMs: 30_000,
      cacheRoot,
      now: time.now,
      fetch: async () => { throw new Error("must not fetch") },
    })
    expect(fresh.snapshot?.lanes[0]?.usedPercent).toBe(11)
  })

  it.each([
    ["case-insensitive filenames", "auth0|user_Ga", "auth0|user_aa"],
    ["a lone surrogate and the replacement character", "auth0|\ud800", "auth0|\ufffd"],
  ])("separates accounts after restart with %s", async (_, first, other) => {
    const cacheRoot = await root()
    const a = jwt({ sub: first })
    const b = jwt({ sub: other })
    const options = { cacheRoot, maxAgeMs: 30_000, now: () => T0 }
    await readUsage(a, { ...options, fetch: async () => snapshot(T0, 10) })
    resetUsageCacheForTests()
    const second = await readUsage(b, { ...options, fetch: async () => snapshot(T0, 80) })
    expect(second.snapshot?.lanes[0]?.usedPercent).toBe(80)
    expect(recordFile(cacheRoot, a).toLowerCase()).not.toBe(recordFile(cacheRoot, b).toLowerCase())
  })

  it("ignores an ambiguous legacy filename even when its record looks fresh", async () => {
    const cacheRoot = await root()
    const directory = path.join(cacheRoot, USAGE_CACHE_DIR)
    await mkdir(directory)
    const legacy = path.join(directory, "a-YXV0aDB8dXNlci1h.json")
    await writeFile(legacy, JSON.stringify({ version: 1, updatedAt: T0, snapshot: snapshot(T0, 10) }))
    const result = await readUsage(tokenA, { cacheRoot, maxAgeMs: 30_000, now: () => T0, fetch: async () => snapshot(T0, 80) })
    expect(result.snapshot?.lanes[0]?.usedPercent).toBe(80)
    expect(await readdir(directory)).toHaveLength(2)
  })

  it("keeps a token without a subject in memory only", async () => {
    const cacheRoot = await root()
    const state = await readUsage("opaque-token", { maxAgeMs: 30_000, cacheRoot, now: () => T0, fetch: async () => snapshot(T0) })
    expect(state.snapshot).not.toBeNull()
    expect(await readdir(cacheRoot)).toEqual([])
  })

  it("keeps the last snapshot through a failure and backs every process off", async () => {
    const cacheRoot = await root()
    const time = clock()
    await readUsage(tokenA, { maxAgeMs: 30_000, cacheRoot, now: time.now, fetch: async () => snapshot(T0, 40) })
    time.advance(60_000)
    const failed = await readUsage(tokenA, {
      maxAgeMs: 30_000,
      cacheRoot,
      now: time.now,
      fetch: async () => { throw new Error("Cursor unavailable") },
    })
    expect(failed).toEqual({ snapshot: snapshot(T0, 40), error: "Cursor unavailable", retryAt: time.now() + USAGE_RETRY_MS })

    resetUsageCacheForTests()
    let fetches = 0
    const backoff = { maxAgeMs: 30_000, cacheRoot, now: time.now, fetch: async () => snapshot(time.now(), ++fetches) }
    expect(await readUsage(tokenA, backoff)).toEqual(failed)
    expect(fetches).toBe(0)
    const explicit = await readUsage(tokenA, { ...backoff, ignoreBackoff: true })
    expect(fetches).toBe(1)
    expect(explicit).toEqual({ snapshot: snapshot(time.now(), 1) })
    time.advance(USAGE_RETRY_MS)
  })

  it("never replaces a newer record another writer stored meanwhile", async () => {
    const cacheRoot = await root()
    const file = recordFile(cacheRoot, tokenA)
    const newer = { version: 1, updatedAt: T0 + 10_000, snapshot: snapshot(T0 + 10_000, 77) }
    const state = await readUsage(tokenA, {
      maxAgeMs: 30_000,
      cacheRoot,
      now: () => T0,
      fetch: async () => {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, JSON.stringify(newer))
        return snapshot(T0, 5)
      },
    })
    expect(state.snapshot?.lanes[0]?.usedPercent).toBe(77)
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(newer)
    expect((await readdir(path.dirname(file))).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  it("leaves a live lease to its owner and reaps a stale one", async () => {
    const cacheRoot = await root()
    const lock = recordFile(cacheRoot, tokenA).replace(/\.json$/, ".lock")
    await mkdir(lock, { recursive: true })
    await writeFile(path.join(lock, "owner-00000000-0000-4000-8000-000000000000"), "")
    let fetches = 0
    const options = { maxAgeMs: 30_000, cacheRoot, fetch: async () => snapshot(Date.now(), ++fetches) }
    expect(await readUsage(tokenA, options)).toEqual({ snapshot: null })
    expect(fetches).toBe(0)

    const old = new Date(Date.now() - 120_000)
    await utimes(lock, old, old)
    const state = await readUsage(tokenA, options)
    expect(fetches).toBe(1)
    expect(state.snapshot).not.toBeNull()
    expect((await readdir(path.dirname(lock))).filter((name) => name.includes(".lock"))).toEqual([])
  })

  it("leaves a stale lease holding anything but its owner marker", async () => {
    const cacheRoot = await root()
    const lock = recordFile(cacheRoot, tokenA).replace(/\.json$/, ".lock")
    await mkdir(lock, { recursive: true })
    await writeFile(path.join(lock, "owner-00000000-0000-4000-8000-000000000000"), "")
    await writeFile(path.join(lock, "unexpected"), "")
    const old = new Date(Date.now() - 120_000)
    await utimes(lock, old, old)
    let fetches = 0
    expect(await readUsage(tokenA, { maxAgeMs: 30_000, cacheRoot, fetch: async () => snapshot(Date.now(), ++fetches) }))
      .toEqual({ snapshot: null })
    expect(fetches).toBe(0)
    expect((await readdir(lock)).sort()).toEqual(["owner-00000000-0000-4000-8000-000000000000", "unexpected"])
  })

  it("never removes the lease that replaced its own while it fetched", async () => {
    const cacheRoot = await root()
    const lock = recordFile(cacheRoot, tokenA).replace(/\.json$/, ".lock")
    const other = "owner-11111111-1111-4111-8111-111111111111"
    const state = await readUsage(tokenA, {
      maxAgeMs: 30_000,
      cacheRoot,
      fetch: async () => {
        // A reaper took the lease over: this owner's marker is gone.
        await rm(lock, { recursive: true, force: true })
        await mkdir(lock)
        await writeFile(path.join(lock, other), "")
        return snapshot(Date.now(), 12)
      },
    })
    expect(state.snapshot?.lanes[0]?.usedPercent).toBe(12)
    expect(await readdir(lock)).toEqual([other])
  })

  it("renews its lease while a fetch outlasts the stale window", async () => {
    const cacheRoot = await root()
    const lock = recordFile(cacheRoot, tokenA).replace(/\.json$/, ".lock")
    const realSetInterval = globalThis.setInterval
    const renewals: (() => void)[] = []
    globalThis.setInterval = ((callback: () => void, delay: number) => {
      if (delay === 20_000) renewals.push(callback)
      return realSetInterval(() => {}, 1 << 30)
    }) as typeof setInterval
    let renewed: number | undefined
    try {
      await readUsage(tokenA, {
        maxAgeMs: 30_000,
        cacheRoot,
        fetch: async () => {
          const old = new Date(Date.now() - 120_000)
          await utimes(lock, old, old)
          expect(renewals).toHaveLength(1)
          renewals[0]!()
          await waitUntil(async () => (await stat(lock)).mtimeMs > old.getTime())
          renewed = (await stat(lock)).mtimeMs
          return snapshot(Date.now(), 21)
        },
      })
    } finally {
      globalThis.setInterval = realSetInterval
    }
    expect(Date.now() - renewed!).toBeLessThan(60_000)
    // Released: no renewal touches a lease it no longer holds.
    expect(await stat(lock).then(() => "held", (error: { code?: string }) => error.code)).toBe("ENOENT")
    renewals[0]!()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await readdir(path.dirname(lock))).filter((name) => name.includes(".lock"))).toEqual([])
  })

  it("stores nothing when the fetch finds the login switched to another account", async () => {
    const cacheRoot = await root()
    const failure = await readUsage(tokenA, {
      maxAgeMs: 30_000,
      cacheRoot,
      fetch: async () => { throw new UsageAccountChangedError() },
    }).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(UsageAccountChangedError)
    expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual([])
  })

  it("checks the lease path again if a file appears between inspection and publication", async () => {
    const cacheRoot = await root()
    const lock = recordFile(cacheRoot, tokenA).replace(/\.json$/, ".lock")
    const collision = Object.assign(new Error("publication lost"), { code: "EEXIST" })
    const publish = spyOn(files, "rename").mockImplementationOnce(async (_candidate, target) => {
      await writeFile(target, "other owner", { flag: "wx" })
      throw collision
    })
    let fetches = 0
    try {
      await expect(readUsage(tokenA, { maxAgeMs: 30_000, cacheRoot, fetch: async () => snapshot(T0, ++fetches) }))
        .rejects.toThrow("lease path is not a directory")
    } finally { publish.mockRestore() }
    expect(fetches).toBe(0)
    expect(await readFile(lock, "utf8")).toBe("other owner")
    expect(await readdir(path.dirname(lock))).toEqual([path.basename(lock)])
  })

  it("propagates lease inspection failures other than ENOENT before fetching", async () => {
    const cacheRoot = await root()
    const denied = Object.assign(new Error("cannot inspect lease"), { code: "EACCES" })
    const inspect = spyOn(files, "stat").mockRejectedValueOnce(denied)
    let fetches = 0
    try {
      await expect(readUsage(tokenA, { maxAgeMs: 30_000, cacheRoot, fetch: async () => snapshot(T0, ++fetches) }))
        .rejects.toBe(denied)
    } finally { inspect.mockRestore() }
    expect(fetches).toBe(0)
  })

  it("fails the read when its lease path is taken by a file", async () => {
    const cacheRoot = await root()
    const lock = recordFile(cacheRoot, tokenA).replace(/\.json$/, ".lock")
    await mkdir(path.dirname(lock), { recursive: true })
    await writeFile(lock, "")
    let fetches = 0
    // Windows can let a directory rename replace the file, so it must not get that far.
    const publish = spyOn(files, "rename")
    try {
      await expect(readUsage(tokenA, { maxAgeMs: 30_000, cacheRoot, fetch: async () => snapshot(Date.now(), ++fetches) }))
        .rejects.toThrow("lease path is not a directory")
      expect(publish).not.toHaveBeenCalled()
    } finally { publish.mockRestore() }
    expect(fetches).toBe(0)
    expect((await readdir(path.dirname(lock))).filter((name) => name.startsWith(path.basename(lock)))).toEqual([path.basename(lock)])
  })

  it("lets one of several processes fetch while the others serve the cache", async () => {
    const cacheRoot = await root()
    const log = path.join(cacheRoot, "fetches.log")
    const script = `
      import { appendFileSync } from "node:fs"
      import { readUsage } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/usage-cache.ts"))}
      const [cacheRoot, log, token] = process.argv.slice(2)
      const state = await readUsage(token, {
        maxAgeMs: 3_600_000,
        cacheRoot,
        fetch: async () => {
          appendFileSync(log, process.pid + "\\n")
          await new Promise((resolve) => setTimeout(resolve, 300))
          return { version: 1, fetchedAt: Date.now(), period: "monthly", lanes: [{ id: "total", label: "Total", usedPercent: 1 }] }
        },
      })
      process.stdout.write(JSON.stringify(state))
    `
    const scriptFile = path.join(cacheRoot, "race.ts")
    await writeFile(scriptFile, script)
    const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, scriptFile, cacheRoot, log, tokenA], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    }))
    const results = await Promise.all(children.map(async (child) => {
      const [output, error, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      expect(error).toBe("")
      expect(code).toBe(0)
      return JSON.parse(output) as UsageState
    }))
    expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(1)
    expect(results.some((state) => state.snapshot !== null)).toBe(true)
    const stored = JSON.parse(await readFile(recordFile(cacheRoot, tokenA), "utf8"))
    expect(stored.snapshot.lanes[0].usedPercent).toBe(1)
    expect((await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).filter((name) => !name.endsWith(".json"))).toEqual([])
  })
})

describe("watchUsage", () => {
  it("reports nothing to a watch stopped during the same notification", async () => {
    const cacheRoot = await root()
    const heard: string[] = []
    let stopSecond = () => {}
    const stopFirst = watchUsage(tokenA, () => {
      heard.push("first")
      stopSecond()
    }, { cacheRoot })
    stopSecond = watchUsage(tokenA, () => heard.push("second"), { cacheRoot })
    const file = path.join(cacheRoot, USAGE_CACHE_DIR, `${usageAccountKey(tokenA).key}.json`)
    await writeFile(file, JSON.stringify({ version: 1, updatedAt: 1, error: "e", retryAt: 1 }))
    while (heard.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(heard).toEqual(["first"])
    stopFirst()
  })

  it("reports another writer's newer record until disposed", async () => {
    const cacheRoot = await root()
    const seen: UsageState[] = []
    const stop = watchUsage(tokenA, (state) => seen.push(state), { cacheRoot })
    const file = recordFile(cacheRoot, tokenA)
    await writeFile(file, JSON.stringify({ version: 1, updatedAt: T0, snapshot: snapshot(T0, 33) }))
    await waitUntil(() => seen.length > 0)
    expect(seen.at(-1)?.snapshot?.lanes[0]?.usedPercent).toBe(33)
    const count = seen.length
    // The same record again is not news.
    await writeFile(file, JSON.stringify({ version: 1, updatedAt: T0, snapshot: snapshot(T0, 33) }))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(seen).toHaveLength(count)
    stop()
    await writeFile(file, JSON.stringify({ version: 1, updatedAt: T0 + 1, snapshot: snapshot(T0, 44) }))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(seen).toHaveLength(count)
  }, 15_000)

  it("keeps polling where the platform refuses a directory watch", async () => {
    const blocked = path.join(await root(), "not-a-directory")
    await writeFile(blocked, "")
    const stop = watchUsage(tokenA, () => {}, { cacheRoot: blocked })
    expect(stop).toBeFunction()
    stop()
  })

  it("does not watch a token without a subject", () => {
    expect(watchUsage("opaque-token", () => {})).toBeFunction()
  })
})
