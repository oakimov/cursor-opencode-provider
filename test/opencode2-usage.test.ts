import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resetClientVersionCache } from "../src/protocol/client-version.js"
import { registerCursorUsage } from "../src/opencode2/usage.js"
import { cursorUsageRpc } from "../src/opencode2/usage-rpc.js"
import type { PluginContext } from "../src/opencode2/types.js"
import { resetUsageCacheForTests, usageAccountKey, type UsageState } from "../src/usage-cache.js"
import * as ui from "../src/usage-ui.js"
import { USAGE_CACHE_DIR } from "../src/shared.js"
import { processShared } from "../src/process-shared.js"
import { useTempHostCache } from "./host-cache.js"
import { waitUntil } from "./wait-until.js"

useTempHostCache()

const roots: string[] = []
const realFetch = globalThis.fetch
const previousUi = process.env.CURSOR_USAGE_UI

beforeEach(() => {
  delete process.env.CURSOR_USAGE_UI
})

afterEach(async () => {
  if (previousUi === undefined) delete process.env.CURSOR_USAGE_UI
  else process.env.CURSOR_USAGE_UI = previousUi
  globalThis.fetch = realFetch
  resetClientVersionCache()
  resetUsageCacheForTests()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function jwt(sub: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "none" })}.${part({ sub, exp: 9_999_999_999 })}.sig`
}

const usage = {
  billingCycleStart: "1900000000000",
  billingCycleEnd: "1902592000000",
  planUsage: { includedSpend: 500, limit: 1000 },
}

/** Answers DashboardService calls; `status` may vary per call. */
function serveDashboard(status: () => number = () => 200) {
  const calls: { url: string; token: string | null }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, token: new Headers(init?.headers).get("authorization") })
    const code = status()
    if (code !== 200) return new Response("refused", { status: code })
    return Response.json(url.endsWith("/GetPlanInfo") ? { planInfo: { planName: "Pro" } } : usage)
  }) as typeof fetch
  return calls
}

interface Harness {
  readonly ctx: Pick<PluginContext, "rpc" | "integration" | "session">
  readonly handlers: () => {
    get: (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>
    setEnabled: (input: { enabled: boolean; ifUnset?: boolean }, context: { signal: AbortSignal }) => Promise<unknown>
  }
  readonly emitted: UsageState[]
  readonly definitions: unknown[]
  disposed: number
  token: string | undefined
  provider: string
  /** Makes the credential lookup fail. */
  loadFailure?: Error
  beforeResolve?: () => Promise<void>
  /** Makes `changed` events fail to send. */
  emitFailure?: Error
}

function harness(): Harness {
  let registered: Harness["handlers"] extends () => infer H ? H : never
  const state: Harness = {
    handlers: () => registered,
    emitted: [],
    definitions: [],
    disposed: 0,
    token: jwt("auth0|user-a"),
    provider: "cursor",
    ctx: undefined as never,
  }
  ;(state as { ctx: Harness["ctx"] }).ctx = {
    rpc: {
      register: async (definition, handlers) => {
        state.definitions.push(definition)
        registered = handlers as typeof registered
        return {
          dispose: async () => { state.disposed++ },
          events: {
            emit: async (_name: string, data: Record<string, unknown>) => {
              if (state.emitFailure) throw state.emitFailure
              state.emitted.push(data as unknown as UsageState)
            },
          },
        }
      },
    },
    integration: {
      connection: {
        active: async () => state.token === undefined ? undefined : { type: "credential", id: "c1", label: "Cursor" },
        resolve: async () => {
          const token = state.token
          await state.beforeResolve?.()
          if (state.loadFailure) throw state.loadFailure
          return token === undefined ? undefined : { type: "key", key: token }
        },
      },
    } as unknown as PluginContext["integration"],
    session: {
      get: async () => ({ id: "s", location: { directory: "/w" }, model: { providerID: state.provider, id: "auto" } }),
    } as unknown as PluginContext["session"],
  }
  return state
}

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(os.tmpdir(), "cursor-usage-rpc-"))
  roots.push(value)
  return value
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5))
}

describe("cursor.usage RPC", () => {
  it("is skipped by a host without an RPC domain", async () => {
    const { ctx } = harness()
    expect(await registerCursorUsage({ ...ctx, rpc: undefined })).toBeUndefined()
  })

  it("registers the definition and serves the shared snapshot", async () => {
    const calls = serveDashboard()
    const h = harness()
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    expect(h.definitions).toEqual([cursorUsageRpc])
    const signal = new AbortController().signal
    const first = await h.handlers().get({}, { signal }) as UsageState
    expect(first.snapshot?.lanes).toEqual([{ id: "total", label: "Total", usedPercent: 50, spentUsd: 5, limitUsd: 10 }])
    expect(first.snapshot?.plan).toEqual({ name: "Pro" })
    expect(calls).toHaveLength(3)
    expect(calls.every((call) => call.token === `Bearer ${h.token}`)).toBe(true)
    // Within the refresh window a read serves the cache; an explicit refresh past 30 s fetches.
    now += 60_000
    await h.handlers().get(undefined, { signal })
    expect(calls).toHaveLength(3)
    await h.handlers().get({ refresh: true }, { signal })
    expect(calls).toHaveLength(6)
    await service.dispose()
    expect(h.disposed).toBe(1)
  })

  describe("display switch", () => {
    const signal = new AbortController().signal
    const get = (h: Harness, input = {}) => h.handlers().get(input, { signal }) as Promise<UsageState>
    const setEnabled = (h: Harness, enabled: boolean, ifUnset?: boolean) =>
      h.handlers().setEnabled(ifUnset ? { enabled, ifUnset: true } : { enabled }, { signal }) as Promise<UsageState>
    const OFF = { snapshot: null, disabled: true } as const

    it("CURSOR_USAGE_UI=0 answers disabled without a login or a request, until turned on", async () => {
      process.env.CURSOR_USAGE_UI = "0"
      const calls = serveDashboard()
      const h = harness()
      h.loadFailure = new Error("the login must not be read")
      const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
      expect(await get(h)).toEqual(OFF)
      expect(await get(h, { refresh: true })).toEqual(OFF)
      service.executionEnded("s")
      service.credentialChanged()
      await settle()
      expect(calls).toHaveLength(0)
      expect(h.emitted.every((state) => state.disabled)).toBe(true)

      h.loadFailure = undefined
      const on = await setEnabled(h, true)
      expect(on.disabled).toBeUndefined()
      expect(on.snapshot?.plan).toEqual({ name: "Pro" })
      expect(h.emitted.at(-1)).toEqual(on)
      await service.dispose()
    })

    it("turns every Location and process off and on, and keeps new usage to itself while off", async () => {
      serveDashboard()
      const cacheRoot = await root()
      const [a, b] = [harness(), harness()]
      const services = [(await registerCursorUsage(a.ctx, { cacheRoot }))!, (await registerCursorUsage(b.ctx, { cacheRoot }))!]
      await get(a)
      await get(b)

      // File events arrive late or twice on some systems: the last state counts, and no usage follows it.
      expect(await setEnabled(a, false)).toEqual(OFF)
      expect(a.emitted.at(-1)).toEqual(OFF)
      await waitUntil(() => b.emitted.at(-1)?.disabled === true)
      expect(b.emitted.at(-1)).toEqual(OFF)
      a.emitted.length = b.emitted.length = 0
      expect(await get(b)).toEqual(OFF)

      // Another process stores newer usage: not news while off.
      const file = path.join(cacheRoot, USAGE_CACHE_DIR, `${usageAccountKey(a.token!).key}.json`)
      const record = JSON.parse(await readFile(file, "utf8")) as { updatedAt: number }
      await writeFile(file, JSON.stringify({ ...record, updatedAt: record.updatedAt + 1 }))
      await new Promise((resolve) => setTimeout(resolve, 2_200))
      expect([...a.emitted, ...b.emitted].every((state) => state.disabled)).toBe(true)

      await setEnabled(b, true)
      await waitUntil(() => a.emitted.at(-1)?.snapshot != null)
      expect(a.emitted.at(-1)?.snapshot?.plan).toEqual({ name: "Pro" })

      // A disposed Location follows nothing.
      await services[0]!.dispose()
      const heard = a.emitted.length
      await setEnabled(b, false)
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(a.emitted).toHaveLength(heard)
      await services[1]!.dispose()
      const shared = processShared("usage-limits.v2", () => ({ watchers: new Map<string, unknown>() }))
      expect(shared.watchers.size).toBe(0)
    }, 20_000)

    it("a fetch that outlasts the switch does not bring the display back", async () => {
      serveDashboard()
      const dashboard = globalThis.fetch
      let release = () => {}
      const held = new Promise<void>((resolve) => { release = resolve })
      let started = () => {}
      const fetching = new Promise<void>((resolve) => { started = resolve })
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        started()
        await held
        return dashboard(input, init)
      }) as typeof fetch
      const h = harness()
      const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
      const first = get(h)
      await fetching
      await setEnabled(h, false)
      release()
      expect(await first).toEqual(OFF)
      await settle()
      // The switch's file event can repeat the same state.
      expect(h.emitted.length).toBeGreaterThan(0)
      expect(h.emitted.every((state) => state.disabled && state.snapshot === null)).toBe(true)
      await service.dispose()
    })

    it("reports a switch it cannot save, and one whose usage cannot be read", async () => {
      serveDashboard()
      const cacheRoot = await root()
      const h = harness()
      const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
      await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR), "")
      await expect(setEnabled(h, false)).rejects.toThrow()
      expect(h.emitted).toEqual([])
      await service.dispose()
    })

    it("ifUnset adopts an unset switch once without undoing a later explicit show", async () => {
      serveDashboard()
      const cacheRoot = await root()
      const h = harness()
      const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
      expect(await setEnabled(h, false, true)).toEqual(OFF)
      expect(h.emitted).toEqual([OFF])

      const shown = await setEnabled(h, true)
      expect(shown.disabled).toBeUndefined()
      expect(shown.snapshot?.plan).toEqual({ name: "Pro" })
      h.emitted.length = 0

      // A restarted TUI whose settings file stayed read-only retries with ifUnset and leaves the saved show intact.
      const kept = await setEnabled(h, false, true)
      expect(kept.disabled).toBeUndefined()
      expect(kept.snapshot?.plan).toEqual({ name: "Pro" })
      expect(h.emitted).toEqual([])
      await service.dispose()
    })
  })

  it("stores fresh RPC data through a broken website setting and retries the summary on schedule", async () => {
    const h = harness()
    const cacheRoot = await root()
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot, now: () => now }))!
    const get = (input = {}) => h.handlers().get(input, { signal: new AbortController().signal }) as Promise<UsageState>
    const previous = process.env.CURSOR_WEBSITE_URL
    const site = "https://dashboard.example.test"
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith("/GetMe")) return Response.json({ teamId: 7 })
      if (url.endsWith("/GetPlanInfo")) return Response.json({ planInfo: { planName: "Enterprise" } })
      if (url === site + "/api/usage-summary?teamId=7") {
        return Response.json({ individualUsage: { overall: { used: 2, limit: 10 } } })
      }
      return Response.json({})
    }) as typeof fetch
    try {
      process.env.CURSOR_WEBSITE_URL = site
      const first = await get()
      now += 31_000
      process.env.CURSOR_WEBSITE_URL = ""
      const refreshed = await get({ refresh: true })
      const file = path.join(cacheRoot, USAGE_CACHE_DIR, usageAccountKey(h.token!).key + ".json")
      const saved = JSON.parse(await readFile(file, "utf8"))
      process.env.CURSOR_WEBSITE_URL = site
      now += 300_000
      const next = await get()
      expect(first.snapshot?.lanes[0]?.usedPercent).toBe(20)
      expect(refreshed).toEqual({ snapshot: expect.objectContaining({ fetchedAt: now - 300_000, lanes: [] }) })
      expect(saved.snapshot).toEqual(refreshed.snapshot)
      expect(saved).not.toHaveProperty("retryAt")
      expect(next.snapshot?.lanes).toEqual(first.snapshot!.lanes)
      expect(next.snapshot?.fetchedAt).toBe(now)
      expect(calls).toHaveLength(13)
    } finally {
      if (previous === undefined) delete process.env.CURSOR_WEBSITE_URL
      else process.env.CURSOR_WEBSITE_URL = previous
      await service.dispose()
    }
  })

  it("reads only a selected scope the active login belongs to, including after a switch", async () => {
    const h = harness()
    const first = h.token!
    const calls: { url: string; headers: Headers; body: unknown }[] = []
    let configured = " 111 "
    const provider = { get: async () => ({ data: { headers: {
      "X-Cursor-Team-Id": configured, authorization: "unrelated", "x-other": "unrelated",
    } } }) }
    const cacheRoot = await root()
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot }))!
    const get = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, headers, body: JSON.parse(String(init?.body ?? "{}")) })
      const a = headers.get("authorization") === `Bearer ${first}`
      if (url.endsWith("/GetTeams")) return Response.json({ teams: a ? [{ id: 111 }, { id: "333" }] : [{ id: 222 }] })
      if (url.endsWith("/GetMe")) return Response.json({ teamId: a ? 999 : 222 })
      if (url.includes("/api/usage-summary")) {
        const used = Number(new URL(url).searchParams.get("teamId")) / 111
        return Response.json({ individualUsage: { overall: { used, limit: 10 } } })
      }
      return Response.json({})
    }) as typeof fetch
    try {
      const [a, concurrent] = await Promise.all([get(), get()])
      expect(a.snapshot?.lanes[0]?.usedPercent).toBe(10)
      expect(concurrent).toEqual(a)
      expect(await get()).toEqual(a)
      expect(calls).toHaveLength(5)
      expect(calls[0]!.url).toEndWith("/GetTeams")
      expect(calls[0]!.body).toEqual({ activeOnly: true, includePersonalTeam: true })
      expect(calls[0]!.headers.get("x-cursor-team-id")).toBeNull()
      for (const call of calls.slice(1, 4)) {
        expect(call.headers.get("x-cursor-team-id")).toBe("111")
        expect(call.headers.get("x-other")).toBeNull()
        expect(call.headers.get("authorization")).toBe(`Bearer ${first}`)
      }
      expect(calls[4]!.url).toEndWith("/api/usage-summary?teamId=111")
      expect(calls[4]!.headers.has("x-cursor-team-id")).toBe(false)
      expect(calls[4]!.headers.has("authorization")).toBe(false)
      configured = "333"
      expect((await get()).snapshot?.lanes[0]?.usedPercent).toBe(30)
      const offset = calls.length
      h.token = jwt("auth0|user-b")
      expect((await get()).snapshot?.lanes[0]?.usedPercent).toBe(20)
      expect(calls.slice(offset).every(c => !c.headers.has("x-cursor-team-id"))).toBe(true)
      expect(calls.at(-1)?.url).toEndWith("/api/usage-summary?teamId=222")
      expect((await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).sort()).toEqual([
        usageAccountKey(first, 111), usageAccountKey(first, 333), usageAccountKey(h.token),
      ].map(x => x.key + ".json").sort())
    } finally {
      await service.dispose()
    }
  })

  it.each([
    ["default", ["cursor"], "111"],
    ["current", ["grokbuild"], "222"],
    ["no-field", ["grokbuild", "cursor"], "111"],
    ["no-provider", ["grokbuild", "cursor"], "111"],
    ["headers-get", ["grokbuild"], "222"],
    ["invalid", ["grokbuild"], null],
  ] as const)(
    "reads the allowance from the primary provider (%s)", async (scenario, lookups, expected) => {
      const h = harness()
      const lookedUp: string[] = []
      const accounts: string[] = []
      const active = h.ctx.integration.connection.active
      const integration = {
        ...h.ctx.integration,
        connection: { ...h.ctx.integration.connection, active: (id: string) => { accounts.push(id); return active(id) } },
      }
      let starting = scenario === "no-provider"
      const provider = { get: async ({ providerID }: { providerID: string }) => {
        lookedUp.push(providerID)
        if (providerID === "grokbuild" && starting) throw new Error("not ready")
        if (providerID === "grokbuild" && scenario === "headers-get") {
          const headers = { get: (key: string) => key === "x-cursor-team-id" ? "222" : null }
          return { data: { headers: headers as unknown as Record<string, string> } }
        }
        const headers: Record<string, string> = {}
        if (providerID === "cursor") headers["x-cursor-team-id"] = "111"
        else if (scenario !== "no-field") headers["X-Cursor-Team-ID"] = scenario === "invalid" ? "0" : "222"
        return { data: { headers } }
      } }
      const scopes: (string | null)[] = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/GetTeams")) return Response.json({ teams: [{ id: 111 }, { id: 222 }] })
        const id = new Headers(init?.headers).get("x-cursor-team-id")
        scopes.push(id)
        return Response.json({ ...usage, planUsage: { includedSpend: id === "222" ? 700 : 100, limit: 1000 } })
      }) as typeof fetch
      const primary = scenario === "default" ? undefined : "grokbuild"
      const service = (await registerCursorUsage({ ...h.ctx, provider, integration }, { cacheRoot: await root() }, primary))!
      try {
        const read = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
        const first = await read()
        expect(lookedUp).toEqual([...lookups])
        expect(accounts).toEqual(["cursor"])
        expect(scopes).toEqual([expected, expected, expected])
        if (starting) {
          // The provider can appear while the previous reading is still fresh.
          starting = false
          expect(first.snapshot?.lanes[0]?.usedPercent).toBe(10)
          expect((await read()).snapshot?.lanes[0]?.usedPercent).toBe(70)
          expect(scopes.slice(3)).toEqual(["222", "222", "222"])
        }
      } finally {
        await service.dispose()
      }
    },
  )

  it("ignores a late selection when the same login has already returned to its previous allowance", async () => {
    const h = harness()
    let selected = "222"
    const provider = { get: async () => ({ data: { headers: { "x-cursor-team-id": selected } } }) }
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot: await root() }))!
    const gate = Promise.withResolvers<void>()
    let checks = 0
    const scopes: (string | null)[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/GetTeams")) {
        if (++checks === 2) await gate.promise
        return Response.json({ teams: [{ id: 111 }, { id: 222 }] })
      }
      const id = new Headers(init?.headers).get("x-cursor-team-id")
      scopes.push(id)
      return Response.json({ ...usage, planUsage: { includedSpend: id === "222" ? 700 : 100, limit: 1000 } })
    }) as typeof fetch
    const read = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    try {
      const first = await read()
      expect(first.snapshot?.lanes[0]?.usedPercent).toBe(70)
      selected = "111"
      const pending = read()
      await waitUntil(() => checks === 2)
      selected = "222"
      expect(await read()).toEqual(first)
      gate.resolve()
      expect(await pending).toEqual(first)
      expect(scopes).toEqual(["222", "222", "222"])
    } finally {
      gate.resolve()
      await service.dispose()
    }
  })

  it("does not consult memberships or forward malformed or unavailable provider headers", async () => {
    const h = harness()
    const calls = serveDashboard()
    let headers: unknown
    const provider = {
      get: async () => {
        if (headers instanceof Error) throw headers
        return { data: { headers: headers as Record<string, string> } }
      },
    }
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot: await root(), now: () => now }))!
    try {
      for (headers of [
        new Error("not ready"), undefined, { "X-Cursor-Team-ID": "12", "x-cursor-team-id": "34" },
        ...[12, true, "", " ", "0", "-1", "0x2a", "1e2", "2.5", "2147483648", "42\nother: 1"].map(value => ({ "x-cursor-team-id": value })),
      ]) {
        const offset = calls.length
        const read = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
        expect(read.snapshot?.lanes[0]?.usedPercent).toBe(50)
        expect(calls.slice(offset)).toHaveLength(3)
        now += 300_001
      }
    } finally {
      await service.dispose()
    }
  })

  it("falls back to the active account on a failed membership check without creating a scoped snapshot", async () => {
    const h = harness()
    const headers = new Headers({ "x-cursor-team-id": "111" })
    const provider = { get: async () => ({ data: { headers: headers as unknown as Record<string, string> } }) }
    const cacheRoot = await root()
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot }))!
    const scopes: (string | null)[] = []
    let checks = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/GetTeams")) {
        checks++
        return new Response("private", { status: 503 })
      }
      scopes.push(new Headers(init?.headers).get("x-cursor-team-id"))
      return Response.json(usage)
    }) as typeof fetch
    try {
      const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
      expect(state.snapshot?.lanes[0]?.usedPercent).toBe(50)
      expect(scopes).toEqual([null, null, null])
      expect(checks).toBe(1)
      expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual([usageAccountKey(h.token!).key + ".json"])
    } finally {
      await service.dispose()
    }
  })

  for (const end of ["switch", "hide", "dispose"] as const) it(`drops a late membership response after ${end}`, async () => {
    const h = harness()
    const first = h.token!
    const provider = { get: async () => ({ data: { headers: { "x-cursor-team-id": "111" } } }) }
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot: await root() }))!
    const gate = Promise.withResolvers<void>()
    let pending = false
    const tokens: (string | null)[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get("authorization")
      if (String(input).endsWith("/GetTeams")) {
        if (token !== `Bearer ${first}`) return Response.json({ teams: [] })
        pending = true
        await gate.promise
        return Response.json({ teams: [{ id: 111 }] })
      }
      tokens.push(token)
      return Response.json(usage)
    }) as typeof fetch
    try {
      const slow = h.handlers().get({}, { signal: new AbortController().signal })
      await waitUntil(() => pending)
      if (end === "switch") {
        h.token = jwt("auth0|user-b")
        service.credentialChanged()
        await waitUntil(() => h.emitted.at(-1)?.snapshot != null)
      } else if (end === "hide") {
        await h.handlers().setEnabled({ enabled: false }, { signal: new AbortController().signal })
      } else {
        await service.dispose()
      }
      gate.resolve()
      expect(await slow).toEqual(end === "dispose" ? { snapshot: null } : h.emitted.at(-1))
      expect(tokens).toEqual(end === "switch" ? Array(3).fill(`Bearer ${h.token}`) : [])
    } finally {
      gate.resolve()
      if (!h.disposed) await service.dispose()
    }
  })

  it("asks for a connection when there is no Cursor login", async () => {
    serveDashboard()
    const h = harness()
    h.token = undefined
    await registerCursorUsage(h.ctx, { cacheRoot: await root() })
    expect(await h.handlers().get({}, { signal: new AbortController().signal }))
      .toEqual({ snapshot: null, error: "Connect Cursor to see its usage" })
  })

  it("reports a login that cannot be loaded", async () => {
    const calls = serveDashboard()
    const h = harness()
    h.loadFailure = new Error("keychain locked")
    await registerCursorUsage(h.ctx, { cacheRoot: await root() })
    const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
    expect(state.snapshot).toBeNull()
    expect(state.error).toContain("keychain locked")
    expect(calls).toHaveLength(0)
  })

  it("keeps serving when a changed event cannot be sent", async () => {
    const calls = serveDashboard()
    const h = harness()
    h.emitFailure = new Error("event stream closed")
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    await h.handlers().get({}, { signal: new AbortController().signal })
    now += 31_000
    service.executionEnded("s")
    await settle()
    expect(calls).toHaveLength(6)
    expect(h.emitted).toHaveLength(0)
    const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
    expect(state.snapshot).not.toBeNull()
    await service.dispose()
  })

  it("renews a rejected token once", async () => {
    let call = 0
    const calls = serveDashboard(() => (++call <= 3 ? 401 : 200))
    const h = harness()
    await registerCursorUsage(h.ctx, { cacheRoot: await root() })
    const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
    expect(state.error).toBeUndefined()
    expect(state.snapshot).not.toBeNull()
    expect(calls).toHaveLength(6)
  })

  it("rechecks the selection when renewal restores a rejected membership lookup", async () => {
    const h = harness()
    const first = h.token!
    const provider = { get: async () => ({ data: { headers: { "x-cursor-team-id": "111" } } }) }
    const scopes: (string | null)[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      if (headers.get("authorization") === `Bearer ${first}`) {
        h.token = first + "-renewed"
        return new Response("expired", { status: 401 })
      }
      if (String(input).endsWith("/GetTeams")) return Response.json({ teams: [{ id: 111 }] })
      scopes.push(headers.get("x-cursor-team-id"))
      return Response.json(usage)
    }) as typeof fetch
    const cacheRoot = await root()
    const service = (await registerCursorUsage({ ...h.ctx, provider }, { cacheRoot }))!
    try {
      const result = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
      expect(result.snapshot?.lanes[0]?.usedPercent).toBe(50)
      expect(scopes).toEqual(["111", "111", "111"])
      expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual([usageAccountKey(first, 111).key + ".json"])
    } finally {
      await service.dispose()
    }
  })

  it("reads the new account again when a renewal finds the login switched", async () => {
    const h = harness()
    const first = h.token!
    const second = jwt("auth0|user-b")
    const calls = serveDashboard(() => {
      if (calls.at(-1)!.token !== `Bearer ${first}`) return 200
      h.token = second
      return 401
    })
    const cacheRoot = await root()
    await registerCursorUsage(h.ctx, { cacheRoot })
    const state = await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState
    expect(state.error).toBeUndefined()
    expect(state.snapshot).not.toBeNull()
    expect(calls.slice(-3).map((call) => call.token)).toEqual(Array(3).fill(`Bearer ${second}`))
    // Only the second account's usage is stored, under its own key.
    expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual([`${usageAccountKey(second).key}.json`])
  })

  it("reads again when another package copy's shared read found the login switched", async () => {
    const calls = serveDashboard()
    const h = harness()
    const token = h.token!
    // Another Location's copy started this read; its error has that copy's class.
    class OtherCopyAccountChanged extends Error {
      readonly code = "cursor_usage_account_changed"
    }
    const shared = processShared("usage-limits.v2", () => ({
      records: new Map(),
      inflight: new Map<string, Promise<unknown>>(),
      watchers: new Map(),
    }))
    const { key } = usageAccountKey(token)
    let fail!: () => void
    const pending = new Promise<never>((_, reject) => {
      fail = () => {
        shared.inflight.delete(key)
        reject(new OtherCopyAccountChanged("The Cursor login changed to another account"))
      }
    })
    shared.inflight.set(key, pending)
    await registerCursorUsage(h.ctx, { cacheRoot: await root() })
    const reading = h.handlers().get({}, { signal: new AbortController().signal })
    await settle()
    // The read joined the other copy's instead of fetching.
    expect(calls).toHaveLength(0)
    fail()
    const state = await reading as UsageState
    expect(state.error).toBeUndefined()
    expect(state.snapshot).not.toBeNull()
    expect(calls.map((call) => call.token)).toEqual(Array(3).fill(`Bearer ${token}`))
  })

  it("never shows the previous account's usage from a read the switch overtook", async () => {
    const h = harness()
    const first = h.token!
    const second = jwt("auth0|user-b")
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let hold = false
    const tokens: (string | null)[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const token = new Headers(init?.headers).get("authorization")
      tokens.push(token)
      if (hold && token === `Bearer ${first}`) await gate
      const includedSpend = token === `Bearer ${first}` ? 500 : 900
      return Response.json(url.endsWith("/GetPlanInfo")
        ? { planInfo: { planName: "Pro" } }
        : { ...usage, planUsage: { includedSpend, limit: 1000 } })
    }) as typeof fetch
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    const used = (state: UsageState | undefined) => state?.snapshot?.lanes.find((lane) => lane.id === "total")?.usedPercent
    expect(used(await h.handlers().get({}, { signal: new AbortController().signal }) as UsageState)).toBe(50)

    // A turn ends: its refresh for the first account is slow.
    now += 31_000
    hold = true
    service.executionEnded("s")
    await waitUntil(() => tokens.length === 6)
    // The login switches meanwhile; the second account's usage is shown.
    const switched = h.emitted.length
    h.token = second
    service.credentialChanged()
    const shown = () => h.emitted.slice(switched).map(used)
    await waitUntil(() => shown().at(-1) === 90)

    // The slow read ends: it is read again for the second account, never shown as the first's.
    const before = shown().length
    release()
    await waitUntil(() => shown().length > before)
    expect(new Set(shown())).toEqual(new Set([90]))
    await service.dispose()
  })

  for (const trigger of ["event", "read", "same login"] as const) {
    for (const fails of [false, true]) it(`ignores a superseded credential lookup (${trigger}) (fails: ${fails})`, async () => {
      const h = harness()
      const first = h.token
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const includedSpend = new Headers(init?.headers).get("authorization") === `Bearer ${first}` ? 500 : 900
        return Response.json(String(input).endsWith("/GetPlanInfo")
          ? { planInfo: { planName: "Pro" } }
          : { ...usage, planUsage: { includedSpend, limit: 1000 } })
      }) as typeof fetch
      const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
      const used = (state?: UsageState) => state?.snapshot?.lanes.find(lane => lane.id === "total")?.usedPercent
      const get = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
      const gate = Promise.withResolvers<void>()
      try {
        expect(used(await get())).toBe(50)
        h.beforeResolve = async () => {
          delete h.beforeResolve
          await gate.promise
          if (fails) throw new Error("previous login expired")
        }
        const slow = get()
        await waitUntil(() => !h.beforeResolve)
        if (trigger !== "same login") h.token = jwt("auth0|user-b")
        const expected = trigger === "same login" ? 50 : 90
        if (trigger === "event") {
          service.credentialChanged()
          await waitUntil(() => used(h.emitted.at(-1)) === 90)
        } else {
          // Another RPC can observe the new active credential before its event arrives.
          expect(used(await get())).toBe(expected)
        }
        gate.resolve()
        expect(used(await slow)).toBe(expected)
        if (trigger === "event") expect(used(h.emitted.at(-1))).toBe(90)
      } finally {
        gate.resolve()
        await service.dispose()
      }
    })
  }

  for (const end of ["hide", "dispose"] as const) it(`starts no fetch when a lookup outlasts ${end}`, async () => {
    const calls = serveDashboard()
    const h = harness()
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    const gate = Promise.withResolvers<void>()
    const context = { signal: new AbortController().signal }
    h.beforeResolve = async () => {
      delete h.beforeResolve
      await gate.promise
    }
    const slow = h.handlers().get({}, context)
    try {
      await waitUntil(() => !h.beforeResolve)
      if (end === "hide") {
        await h.handlers().setEnabled({ enabled: false }, context)
        h.token = jwt("auth0|user-b")
        service.credentialChanged()
        await waitUntil(() => h.emitted.length >= 2)
      } else {
        await service.dispose()
      }
      gate.resolve()
      const answer = await slow
      if (end === "hide") expect(answer).toEqual({ snapshot: null, disabled: true })
      expect(calls).toHaveLength(0)
    } finally {
      gate.resolve()
      if (!h.disposed) await service.dispose()
    }
  })

  it("does not publish an old login error after the final display check", async () => {
    serveDashboard()
    const h = harness()
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    const gate = Promise.withResolvers<void>()
    const check = ui.usageUiEnabled
    let held = false
    const display = spyOn(ui, "usageUiEnabled")
    try {
      h.beforeResolve = async () => {
        delete h.beforeResolve
        display.mockImplementationOnce(async (options) => {
          held = true
          await gate.promise
          return check(options)
        })
        throw new Error("old login")
      }
      const slow = h.handlers().get({}, { signal: new AbortController().signal })
      await waitUntil(() => held)
      h.token = jwt("auth0|user-b")
      service.credentialChanged()
      await waitUntil(() => h.emitted.at(-1)?.snapshot != null)
      gate.resolve()
      expect(await slow).toEqual(h.emitted.at(-1))
    } finally {
      gate.resolve()
      display.mockRestore()
      await service.dispose()
    }
  })

  for (const end of ["switch", "dispose"] as const) it(`drops late renewal after ${end} without caching a failure`, async () => {
    const h = harness()
    const first = h.token!
    const cacheRoot = await root()
    const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
    const gate = Promise.withResolvers<void>()
    let renewing = false
    const calls = serveDashboard(() => {
      if (calls.at(-1)?.token !== `Bearer ${first}`) return 200
      h.beforeResolve = async () => {
        delete h.beforeResolve
        renewing = true
        await gate.promise
      }
      return 401
    })
    try {
      const slow = h.handlers().get({}, { signal: new AbortController().signal })
      await waitUntil(() => renewing)
      if (end === "switch") {
        h.token = jwt("auth0|user-b")
        service.credentialChanged()
        await waitUntil(() => h.emitted.at(-1)?.snapshot != null)
      } else {
        await service.dispose()
      }
      gate.resolve()
      expect(await slow).toEqual(end === "switch" ? h.emitted.at(-1) : { snapshot: null })
      expect(calls.filter(call => call.token === `Bearer ${first}`)).toHaveLength(3)
      const files = await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))
      expect(files).toEqual(end === "switch" ? [`${usageAccountKey(h.token!).key}.json`] : [])
    } finally {
      gate.resolve()
      if (!h.disposed) await service.dispose()
    }
  })

  it("preserves a storage failure when the service closes during the fetch", async () => {
    const h = harness()
    const cacheRoot = await root()
    const file = path.join(cacheRoot, USAGE_CACHE_DIR, `${usageAccountKey(h.token!).key}.json`)
    await mkdir(file, { recursive: true })
    const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
    const gate = Promise.withResolvers<void>()
    const calls = serveDashboard()
    const dashboard = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = dashboard(input, init)
      await gate.promise
      return response
    }) as typeof fetch
    try {
      const reading = h.handlers().get({}, { signal: new AbortController().signal })
      await waitUntil(() => calls.length === 3)
      await service.dispose()
      gate.resolve()
      await expect(reading).rejects.toThrow(path.basename(file))
      expect(h.emitted).toEqual([])
    } finally {
      gate.resolve()
      if (!h.disposed) await service.dispose()
    }
  })

  it("stops after one retry when a second switch overtakes the replacement lookup", async () => {
    const calls = serveDashboard()
    const h = harness()
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    const get = () => h.handlers().get({}, { signal: new AbortController().signal })
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const hold = (gate: Promise<void>) => {
      h.beforeResolve = async () => {
        delete h.beforeResolve
        await gate
      }
    }
    try {
      hold(first.promise)
      const slow = get()
      await waitUntil(() => !h.beforeResolve)
      h.token = jwt("auth0|user-b")
      await get()
      hold(second.promise)
      first.resolve()
      await waitUntil(() => !h.beforeResolve)
      h.token = jwt("auth0|user-c")
      const latest = await get()
      second.resolve()
      await expect(slow).rejects.toThrow("The Cursor login changed to another account")
      expect(await get()).toEqual(latest)
      expect(calls).toHaveLength(6)
    } finally {
      first.resolve()
      second.resolve()
      await service.dispose()
    }
  })

  it("does not make concurrent disconnected reads invalidate each other", async () => {
    const h = harness()
    h.token = undefined
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    try {
      const reads = Array.from({ length: 5 }, () => h.handlers().get({}, { signal: new AbortController().signal }))
      expect(await Promise.all(reads)).toEqual(Array(5).fill({ snapshot: null, error: "Connect Cursor to see its usage" }))
    } finally {
      await service.dispose()
    }
  })

  it("retries a failed refresh on schedule after restart", async () => {
    const h = harness()
    const cacheRoot = await root()
    let now = 1_900_000_000_000
    let status = 200
    const calls = serveDashboard(() => status)
    const start = () => registerCursorUsage(h.ctx, { cacheRoot, now: () => now })
    const get = (refresh = false) => h.handlers().get({ refresh }, { signal: new AbortController().signal }) as Promise<UsageState>
    let service = (await start())!
    try {
      const first = await get()
      now += 31_000
      status = 503
      const failed = await get(true)
      expect(failed.snapshot).toEqual(first.snapshot)
      expect(failed.retryAt).toBe(now + 1_800_000)
      expect(calls).toHaveLength(6)
      await service.dispose()
      resetUsageCacheForTests()
      service = (await start())!
      status = 200
      expect(await get()).toEqual(failed)
      expect(calls).toHaveLength(6)
      now = failed.retryAt!
      expect((await get()).snapshot?.fetchedAt).toBe(now)
      expect(calls).toHaveLength(9)
    } finally {
      await service.dispose()
    }
  })

  it("reads nothing more for a read that ends after disposal", async () => {
    const h = harness()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      await gate
      return Response.json(String(input).endsWith("/GetPlanInfo") ? { planInfo: { planName: "Pro" } } : usage)
    }) as typeof fetch
    let lookups = 0
    const active = h.ctx.integration.connection.active
    ;(h.ctx.integration.connection as { active: typeof active }).active = (...args) => {
      lookups++
      return active(...args)
    }
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root() }))!
    const reading = h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    await settle()
    expect(lookups).toBe(1)
    await service.dispose()
    release()
    expect((await reading).snapshot).not.toBeNull()
    expect(lookups).toBe(1)
  })

  it("stops following the last account's usage once Cursor is disconnected", async () => {
    serveDashboard()
    const h = harness()
    const cacheRoot = await root()
    const file = path.join(cacheRoot, USAGE_CACHE_DIR, `${usageAccountKey(h.token!).key}.json`)
    const service = (await registerCursorUsage(h.ctx, { cacheRoot }))!
    const get = () => h.handlers().get({}, { signal: new AbortController().signal }) as Promise<UsageState>
    const snapshot = (await get()).snapshot!
    const write = (updatedAt: number) =>
      writeFile(file, JSON.stringify({ version: 1, updatedAt, snapshot: { ...snapshot, fetchedAt: updatedAt } }))
    await mkdir(path.dirname(file), { recursive: true })
    await write(Date.now() + 60_000)
    await waitUntil(() => h.emitted.length > 0)
    expect(h.emitted).toHaveLength(1)

    h.token = undefined
    expect(await get()).toEqual({ snapshot: null, error: "Connect Cursor to see its usage" })
    await write(Date.now() + 120_000)
    // Past the watch's 2 s re-read.
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(h.emitted).toHaveLength(1)
    await service.dispose()
  }, 15_000)

  it("refreshes after a Cursor turn only while a client watches", async () => {
    const calls = serveDashboard()
    const h = harness()
    let now = 1_900_000_000_000
    const service = (await registerCursorUsage(h.ctx, { cacheRoot: await root(), now: () => now }))!
    service.executionEnded("s")
    service.credentialChanged()
    await settle()
    expect(calls).toHaveLength(0)
    expect(h.emitted).toHaveLength(0)

    await h.handlers().get({}, { signal: new AbortController().signal })
    expect(calls).toHaveLength(3)
    now += 31_000
    service.executionEnded("s")
    await settle()
    expect(calls).toHaveLength(6)
    expect(h.emitted.at(-1)?.snapshot).not.toBeNull()

    h.provider = "anthropic"
    now += 31_000
    service.executionEnded("s")
    await settle()
    expect(calls).toHaveLength(6)

    const emitted = h.emitted.length
    service.credentialChanged()
    await settle()
    expect(h.emitted.length).toBeGreaterThan(emitted)

    now += 11 * 60_000
    h.provider = "cursor"
    service.executionEnded("s")
    await settle()
    expect(calls).toHaveLength(6)
    await service.dispose()
  })
})
