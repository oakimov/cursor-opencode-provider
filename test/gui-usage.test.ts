import { afterEach, describe, expect, it, mock, setSystemTime } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { UsageState } from "../src/usage-cache.js"
import { localDay, USAGE_SNAPSHOT_VERSION } from "../src/usage-limits.js"
import { usageView } from "../src/usage-format.js"

interface FakeUiNode {
  readonly kind: string
  readonly text?: string
  readonly props: Record<string, unknown>
  readonly children: readonly FakeUiNode[]
}

function makeUiNode(
  kind: string,
  props: Record<string, unknown> = {},
  children: readonly FakeUiNode[] = [],
  text?: string,
): FakeUiNode {
  return { kind, ...(text !== undefined ? { text } : {}), props, children }
}

function mergeProps(a?: Record<string, unknown>, b?: Record<string, unknown>): Record<string, unknown> {
  return { ...(a ?? {}), ...(b ?? {}) }
}

const fakeUi = {
  col: (props: Record<string, unknown>, children: readonly FakeUiNode[] = []) => makeUiNode("col", props, children),
  row: (props: Record<string, unknown>, children: readonly FakeUiNode[] = []) => makeUiNode("row", props, children),
  box: (props: Record<string, unknown>, children: readonly FakeUiNode[] = []) => makeUiNode("box", props, children),
  text: (words: string, props?: Record<string, unknown>, extra?: Record<string, unknown>) =>
    makeUiNode("text", mergeProps(props, extra), [], words),
  progressBar: (props: Record<string, unknown>) => makeUiNode("progressBar", props),
  iconButton: (props: Record<string, unknown>) => makeUiNode("iconButton", props),
}

const fakePlugin = {
  contract: "1.22",
  defineWindow(setup: (ctx: unknown) => void) {
    return { __half: "window" as const, __setup: setup }
  },
}

mock.module("@opencode/plugin", () => ({ default: fakePlugin }))
mock.module("@opencode/ui", () => ({ default: fakeUi }))

const {
  default: desktopPlugin,
  DESKTOP_USAGE_CLOCK_MS,
  DESKTOP_USAGE_POLL_MS,
  DESKTOP_USAGE_TIMEOUT_S,
  renderUsagePopover,
  setupDesktopUsage,
  unwrapEventUsageState,
  unwrapRpcUsageState,
} = await import("../src/gui/index.js")

const NOW = Date.now()
const baseState: UsageState = {
  snapshot: {
    version: USAGE_SNAPSHOT_VERSION,
    fetchedAt: NOW,
    period: "monthly",
    lanes: [
      { id: "total", label: "Total", usedPercent: 25 },
      { id: "cursor", label: "Cursor", usedPercent: 50 },
    ],
    plan: { name: "Pro" },
    resetsAt: NOW + 5 * 24 * 60 * 60_000,
  },
}

function collectNodes(node: FakeUiNode, predicate: (n: FakeUiNode) => boolean): FakeUiNode[] {
  const out: FakeUiNode[] = []
  if (predicate(node)) out.push(node)
  for (const child of node.children) out.push(...collectNodes(child, predicate))
  return out
}

function allTexts(node: FakeUiNode): string[] {
  return collectNodes(node, (n) => n.kind === "text").map((n) => n.text ?? "")
}

interface FakeSignal<TArgs extends readonly unknown[] = readonly []> {
  readonly Connect: (handler: (...args: TArgs) => void) => { Disconnect(): void }
  readonly fire: (...args: TArgs) => void
  readonly count: () => number
}

function createFakeSignal<TArgs extends readonly unknown[] = readonly []>(): FakeSignal<TArgs> {
  const handlers = new Set<(...args: TArgs) => void>()
  return {
    Connect(handler) {
      handlers.add(handler)
      return { Disconnect: () => { handlers.delete(handler) } }
    },
    fire(...args) {
      for (const handler of [...handlers]) handler(...args)
    },
    count: () => handlers.size,
  }
}

interface PillRegistration {
  readonly id: string
  readonly show: (props: { sessionId: string; directory: string }) => {
    label: string
    icon?: string
    tone?: string
    title?: string
  } | null | undefined
  readonly renderMenu?: (
    view: { Memo: <T>(key: string, version: string, build: () => T) => T },
    props: { sessionId: string; directory: string },
  ) => FakeUiNode | null | undefined
}

interface CommandRegistration {
  readonly id: string
  readonly title: string
  readonly group?: string
  readonly keywords?: string
  readonly slash?: { readonly name: string }
  readonly enabled?: boolean | (() => boolean)
  readonly run: () => unknown
}

// Desktop has no `Intl` for plugins; its own number service still works without it.
const HostIntl = globalThis.Intl

/** Desktop's compact notation: whole numbers and lowercase units, whatever `maxFraction` says. */
function hostCompact(value: number): string {
  let scaled = Math.abs(value)
  let unit = 0
  while (unit < 4 && Math.round(scaled) >= 1_000) {
    scaled /= 1_000
    unit++
  }
  return `${value < 0 ? "-" : ""}${Math.round(scaled)}${["", "k", "m", "b", "t"][unit]}`
}

type UsageEvent = { type: string; data: unknown; serverId?: string; directory?: string }

function createHost(options: {
  live?: boolean
  server?: string | null
  directory?: string
  providerId?: string | null
  dir?: "ltr" | "rtl"
  locale?: string
  rpc?: (rpcId: string, method: string, input: unknown, options: { server?: string; directory?: string }) => Promise<{ ok: boolean; status: number; json?: unknown; text: string; error?: string }>
} = {}) {
  let live = options.live ?? true
  let providerId: string | null = options.providerId === undefined ? "cursor" : options.providerId
  let server = options.server === undefined ? "local" : options.server
  let directory = options.directory ?? "/workspace"
  let direction: "ltr" | "rtl" = options.dir ?? "ltr"
  let locale = options.locale ?? "en-US"
  let dark = true
  let themeId = "default"
  let now = NOW

  const rpcCalls: Array<{ rpcId: string; method: string; input: unknown; options: unknown }> = []
  const pills: PillRegistration[] = []
  const commands: CommandRegistration[] = []
  const events = new Map<string, FakeSignal<[UsageEvent]>>()
  const routeChanged = createFakeSignal<[]>()
  const connected = createFakeSignal<[boolean]>()
  const i18nChanged = createFakeSignal<[]>()
  const disposing = createFakeSignal<[string?]>()

  let signalVersion = 0
  const createdSignal = {
    Connect: (_handler: () => void) => ({ Disconnect() {} }),
    Fire() { signalVersion++ },
    Version: () => signalVersion,
  }

  const services: Record<string, unknown> = {
    App: { RouteChanged: routeChanged },
    Server: {
      IsLive: () => live,
      RpcAsync: async (rpcId: string, method: string, input: unknown, requestOptions: { server?: string; directory?: string }) => {
        rpcCalls.push({ rpcId, method, input, options: requestOptions })
        if (options.rpc) return options.rpc(rpcId, method, input, requestOptions)
        return { ok: true, status: 200, json: { output: baseState }, text: "" }
      },
      OnEvent: (prefix: string) => {
        let sig = events.get(prefix)
        if (!sig) {
          sig = createFakeSignal<[UsageEvent]>()
          events.set(prefix, sig)
        }
        return sig
      },
      Connected: connected,
    },
    Servers: {
      Current: () => server,
    },
    Composer: {
      Directory: () => directory,
      Model: () => providerId === null ? null : { providerId, modelId: "default", name: "Auto" },
    },
    I18n: {
      Number: (value: number, fmt?: { style?: string; notation?: string; maxFraction?: number }) => {
        if (fmt?.style === "currency") {
          return new HostIntl.NumberFormat("en-US", {
            style: "currency",
            currency: "USD",
            maximumFractionDigits: fmt.maxFraction ?? 2,
          }).format(value)
        }
        if (fmt?.notation === "compact") {
          return hostCompact(value)
        }
        return new HostIntl.NumberFormat("en-US", { maximumFractionDigits: fmt?.maxFraction ?? 2 }).format(value)
      },
      Direction: () => direction,
      Locale: () => ({ id: locale }),
      Changed: i18nChanged,
    },
    Theme: {
      Current: () => ({ id: themeId }),
      IsDark: () => dark,
    },
    System: {
      Now: () => now,
    },
  }

  const memoCache = new Map<string, { version: string; value: unknown }>()
  let memoMisses = 0
  const view = {
    Memo<T>(key: string, version: string, build: () => T): T {
      const hit = memoCache.get(key)
      if (hit && hit.version === version) return hit.value as T
      memoMisses++
      const value = build()
      memoCache.set(key, { version, value })
      return value
    },
  }

  const ctx = {
    GetService: (name: string) => services[name],
    CreateSignal: () => createdSignal,
    AddComposerPill: (spec: PillRegistration) => {
      pills.push(spec)
      return { Withdraw() {} }
    },
    AddCommand: (spec: CommandRegistration) => {
      commands.push(spec)
      return { Withdraw() {} }
    },
    Disposing: disposing,
  }

  const pillProps = { sessionId: "ses_1", directory: "/workspace" }

  return {
    ctx,
    rpcCalls,
    pills,
    commands,
    view,
    pillProps,
    pill: () => pills[0]!,
    command: () => commands[0]!,
    toggle: () => commands[1]!,
    memoMisses: () => memoMisses,
    version: () => signalVersion,
    setLive: (v: boolean) => { live = v },
    setServer: (v: string | null) => { server = v },
    setDirectory: (v: string) => { directory = v },
    setProvider: (v: string | null) => { providerId = v },
    setDirection: (v: "ltr" | "rtl") => { direction = v },
    setLocale: (v: string) => { locale = v; i18nChanged.fire() },
    setTheme: (id: string, isDark: boolean) => { themeId = id; dark = isDark },
    setNow: (v: number) => { now = v },
    navigate: () => routeChanged.fire(),
    emitChanged: (data: unknown, serverId?: string, folder?: string) =>
      events.get("rpc.cursor.usage.changed")!.fire({
        type: "rpc.cursor.usage.changed", data, ...(serverId ? { serverId } : {}), ...(folder ? { directory: folder } : {}),
      }),
    emitConnected: (up: boolean) => connected.fire(up),
    dispose: () => disposing.fire("quit"),
  }
}

const REQUEST_OPTIONS = { server: "local", directory: "/workspace", timeout: DESKTOP_USAGE_TIMEOUT_S }

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe("Cursor usage OpenCode Desktop (Psychoscript) plugin", () => {
  const realTask = (globalThis as { task?: unknown }).task
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!()
    ;(globalThis as { task?: unknown }).task = realTask
    setSystemTime()
  })

  it("unwraps RPC output envelopes and event payloads across host shapes", () => {
    expect(unwrapRpcUsageState({ output: baseState })).toBe(baseState)
    expect(unwrapRpcUsageState({ data: { output: baseState } })).toBe(baseState)
    expect(unwrapRpcUsageState(baseState)).toBe(baseState)
    expect(unwrapRpcUsageState({ output: { missing: true } })).toBeUndefined()
    expect(unwrapRpcUsageState(null)).toBeUndefined()

    expect(unwrapEventUsageState(baseState)).toBe(baseState)
    expect(unwrapEventUsageState({ data: baseState })).toBe(baseState)
    expect(unwrapEventUsageState({ other: 1 })).toBeUndefined()
    expect(unwrapEventUsageState(undefined)).toBeUndefined()
  })

  it("exports a valid Psychoscript window half and registers composer pill and refresh command", async () => {
    expect(desktopPlugin.__half).toBe("window")
    expect(typeof desktopPlugin.__setup).toBe("function")

    const h = createHost()
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()

    expect(h.pills).toHaveLength(1)
    expect(h.pill().id).toBe("usage")
    expect(h.commands).toHaveLength(2)
    expect(h.toggle()).toMatchObject({ id: "toggle", title: "Show or hide Cursor usage", group: "Cursor", slash: { name: "cursor-usage" } })
    expect(h.command()).toMatchObject({ id: "refresh", title: "Refresh Cursor usage", group: "Cursor" })
    expect((h.command().enabled as () => boolean)()).toBe(true)
    h.setLive(false)
    expect((h.command().enabled as () => boolean)()).toBe(false)
    expect((h.toggle().enabled as () => boolean)()).toBe(false)
    expect(h.rpcCalls).toEqual([{ rpcId: "cursor.usage", method: "get", input: {}, options: REQUEST_OPTIONS }])
  })

  it("shows the pill on grokbuild only when the server opted in", async () => {
    const h = createHost({ providerId: "grokbuild" })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()
    expect(h.pill().show(h.pillProps)).toBeNull()
    h.emitChanged({ ...baseState, providerID: "grokbuild" })
    expect(h.pill().show(h.pillProps)).toMatchObject({ label: "Cursor 50% left" })
    h.setProvider("cursor")
    expect(h.pill().show(h.pillProps)).toMatchObject({ label: "Cursor 50% left" })
  })

  it("retries initial RPC errors via task.delay and shows the pill on Cursor sessions only", async () => {
    const delayed: Array<{ seconds: number; cb: () => void; cancelled: boolean }> = []
    ;(globalThis as { task?: unknown }).task = {
      spawn: (fn: () => Promise<void>) => { void fn(); return {} },
      delay: (seconds: number, cb: () => void) => {
        const entry = { seconds, cb, cancelled: false }
        delayed.push(entry)
        return entry
      },
      cancel: (handle: { cancelled: boolean }) => { handle.cancelled = true },
    }

    let attempts = 0
    const h = createHost({
      rpc: async () => {
        attempts++
        if (attempts === 1) return { ok: false, status: 404, text: "", error: "no rpc" }
        if (attempts === 2) throw new Error("transient")
        return { ok: true, status: 200, json: { output: baseState }, text: "" }
      },
    })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()

    expect(h.pill().show(h.pillProps)).toBeNull()
    expect(h.pill().renderMenu!(h.view, h.pillProps)).toBeNull()
    expect(delayed).toHaveLength(1)
    expect(delayed[0]!.seconds).toBe(1)

    // Second attempt throws -> backs off to 2s.
    delayed[0]!.cb()
    await settle()
    expect(delayed).toHaveLength(2)
    expect(delayed[1]!.seconds).toBe(2)

    // Third attempt succeeds.
    delayed[1]!.cb()
    await settle()
    expect(h.pill().show(h.pillProps)).toEqual({
      label: "Cursor 50% left",
      icon: "status",
      title: "Cursor usage",
    })
    h.setProvider("anthropic")
    expect(h.pill().show(h.pillProps)).toBeNull()
    expect(h.pill().renderMenu!(h.view, h.pillProps)).toBeNull()
    h.setProvider(null)
    expect(h.pill().show(h.pillProps)).toBeNull()

    // Warning and danger tones reflect live changed events (direct and wrapped).
    h.setProvider("cursor")
    h.emitChanged({ snapshot: { ...baseState.snapshot!, lanes: [{ id: "cursor", label: "Cursor", usedPercent: 95 }] } })
    expect(h.pill().show(h.pillProps)).toEqual({
      label: "Cursor 5% left",
      icon: "status",
      title: "Cursor usage",
      tone: "warning",
    })
    h.emitChanged({ data: { snapshot: { ...baseState.snapshot!, lanes: [{ id: "total", label: "Total", usedPercent: 100 }] } } })
    expect(h.pill().show(h.pillProps)).toEqual({
      label: "Total 0% left",
      icon: "status",
      title: "Cursor usage",
      tone: "danger",
    })
    // Empty lanes still show the fallback label; baseState popover without lines renders cleanly.
    h.emitChanged(baseState)
    expect(allTexts(h.pill().renderMenu!(h.view, h.pillProps)!)).toContain("Cursor 50% left")
    h.emitChanged({ snapshot: { ...baseState.snapshot!, lanes: [] } })
    expect(h.pill().show(h.pillProps)).toEqual({
      label: "Cursor usage",
      icon: "status",
      title: "Cursor usage",
    })

    // Disposing cancels any pending `task.delay` retry handle cleanly.
    const h2 = createHost({
      rpc: async () => ({ ok: false, status: 503, text: "", error: "unavailable" }),
    })
    setupDesktopUsage(h2.ctx as never)
    await settle()
    const pendingRetry = delayed.at(-1)!
    expect(pendingRetry.cancelled).toBe(false)
    h2.dispose()
    expect(pendingRetry.cancelled).toBe(true)
  })

  it("renders CodexBar cards, progress bars, 2-column cost grid, extra usage, and memoizes by version/locale/theme", async () => {
    const spend = {
      days: 7,
      since: 0,
      meteredUsd: 338.33,
      costUsd: 338.48,
      tokens: 1_500,
      requests: 3,
      today: { day: localDay(NOW), costUsd: 70.28 },
    }
    const rich: UsageState = {
      snapshot: {
        ...baseState.snapshot!,
        spend,
        extra: { usedUsd: 5, limitUsd: 20, pooled: false },
      },
    }
    const h = createHost({
      rpc: async () => ({ ok: true, status: 200, json: { output: rich }, text: "" }),
    })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()

    const root = h.pill().renderMenu!(h.view, h.pillProps)!
    expect(h.memoMisses()).toBe(1)
    // Repeated render with unchanged version/locale/theme hits memo.
    expect(h.pill().renderMenu!(h.view, h.pillProps)).toBe(root)
    expect(h.memoMisses()).toBe(1)

    const texts = allTexts(root)
    expect(texts).toContain("Cursor Usage")
    expect(texts).toContain(" · Pro")
    expect(texts).toContain("Cursor 50% left")
    expect(texts).toContain("Total 75% left")
    expect(texts).toContain("Cursor-metered")
    expect(texts).toContain("$338.33")
    expect(texts).toContain("Today")
    expect(texts).toContain("$70.28")
    expect(texts).toContain("Last 7 days Cost")
    expect(texts).toContain("$338.48")
    expect(texts).toContain("Last 7 days tokens")
    expect(texts).toContain("1.5K")
    expect(texts).toContain("Requests")
    expect(texts).toContain("3")
    expect(texts).toContain("Extra usage: $5.00 / $20.00")

    const bars = collectNodes(root, (n) => n.kind === "progressBar")
    expect(bars.map((b) => ({ value: b.props.value, tone: b.props.tone, height: b.props.height }))).toEqual([
      { value: 50, tone: "accent", height: 4 },
      { value: 75, tone: "accent", height: 4 },
    ])

    // Refresh button in popover header triggers RPC refresh.
    const refreshBtn = collectNodes(root, (n) => n.kind === "iconButton")[0]!
    expect(refreshBtn.props.icon).toBe("refresh")
    ;(refreshBtn.props.onPress as () => void)()
    await settle()
    expect(h.rpcCalls).toEqual([
      { rpcId: "cursor.usage", method: "get", input: {}, options: REQUEST_OPTIONS },
      { rpcId: "cursor.usage", method: "get", input: { refresh: true }, options: REQUEST_OPTIONS },
    ])

    // Locale and theme changes invalidate the memo.
    h.setDirection("rtl")
    h.setLocale("ar")
    const rtlRoot = h.pill().renderMenu!(h.view, h.pillProps)!
    expect(h.memoMisses()).toBe(2)
    expect(collectNodes(rtlRoot, (n) => n.kind === "text")[0]!.props.dir).toBe("rtl")

    h.setTheme("light-theme", false)
    h.pill().renderMenu!(h.view, h.pillProps)
    expect(h.memoMisses()).toBe(3)

    // Warning/danger card bar tones and planless/resetless cards render cleanly.
    const bare = renderUsagePopover(
      usageView({
        snapshot: {
          version: USAGE_SNAPSHOT_VERSION,
          fetchedAt: NOW,
          period: "monthly",
          lanes: [
            { id: "cursor", label: "Cursor", usedPercent: 95 },
            { id: "total", label: "Total", usedPercent: 100 },
          ],
        },
        error: "stale",
      }, NOW),
      "ltr",
      () => {},
    ) as FakeUiNode
    expect(collectNodes(bare, (n) => n.kind === "progressBar").map((b) => b.props.tone)).toEqual(["warning", "danger"])
    expect(allTexts(bare)).toContain("Last update failed")
  })

  it("handles reconnects, post-load errors, 30s clock ticks, 5m polling, command refresh, and disposal", async () => {
    const realSetInterval = globalThis.setInterval
    const ticks: Array<() => void> = []
    let cleared = 0
    const realClearInterval = globalThis.clearInterval
    globalThis.setInterval = ((cb: () => void, delay: number) => {
      expect(delay).toBe(DESKTOP_USAGE_CLOCK_MS)
      ticks.push(cb)
      return 12345 as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval
    globalThis.clearInterval = ((id: unknown) => {
      if (id === 12345) cleared++
    }) as typeof clearInterval

    let mode: "ok" | "invalid" | "http-err" | "throw" = "ok"
    const h = createHost({
      rpc: async () => {
        if (mode === "invalid") return { ok: true, status: 200, json: { bad: true }, text: "" }
        if (mode === "http-err") return { ok: false, status: 500, text: "", error: "boom" }
        if (mode === "throw") throw new Error("network down")
        return { ok: true, status: 200, json: { output: baseState }, text: "" }
      },
    })

    try {
      setupDesktopUsage(h.ctx as never)
      await settle()
      expect(h.rpcCalls).toHaveLength(1)

      // Clock tick before 5 min updates version without polling.
      const beforeTick = h.version()
      h.setNow(NOW + DESKTOP_USAGE_CLOCK_MS)
      ticks[0]!()
      expect(h.version()).toBe(beforeTick + 1)
      expect(h.rpcCalls).toHaveLength(1)

      // Clock tick at 5 min polls again.
      h.setNow(NOW + DESKTOP_USAGE_POLL_MS)
      ticks[0]!()
      await settle()
      expect(h.rpcCalls).toHaveLength(2)

      // Command refresh forces refresh: true.
      h.command().run()
      await settle()
      expect(h.rpcCalls.at(-1)).toEqual({ rpcId: "cursor.usage", method: "get", input: { refresh: true }, options: REQUEST_OPTIONS })

      // Invalid JSON, HTTP failure, and thrown error preserve the snapshot and surface error status.
      mode = "invalid"
      h.command().run()
      await settle()
      expect(allTexts(h.pill().renderMenu!(h.view, h.pillProps)!)).toContain("Last update failed")

      mode = "http-err"
      h.command().run()
      await settle()
      expect(allTexts(h.pill().renderMenu!(h.view, h.pillProps)!)).toContain("Last update failed")

      mode = "throw"
      h.command().run()
      await settle()
      expect(allTexts(h.pill().renderMenu!(h.view, h.pillProps)!)).toContain("Last update failed")

      // Server reconnect triggers fresh load; disconnect does nothing.
      mode = "ok"
      h.emitConnected(false)
      await settle()
      const countBeforeReconnect = h.rpcCalls.length
      h.emitConnected(true)
      await settle()
      expect(h.rpcCalls.length).toBe(countBeforeReconnect + 1)

      // Disposal clears interval and ignores subsequent ticks/events.
      h.dispose()
      expect(cleared).toBe(1)
      const afterDispose = h.version()
      ticks[0]!()
      h.emitChanged(baseState)
      h.emitConnected(true)
      h.setLocale("fr")
      expect(h.version()).toBe(afterDispose)
    } finally {
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
    }
  })

  it("cancels pending retry timer on disposal without task global (setTimeout fallback)", async () => {
    ;(globalThis as { task?: unknown }).task = undefined
    const h = createHost({
      rpc: async () => ({ ok: false, status: 503, text: "", error: "unavailable" }),
    })
    setupDesktopUsage(h.ctx as never)
    await settle()
    // Disposing cancels the pending setTimeout retry cleanly.
    h.dispose()
    expect(h.rpcCalls).toHaveLength(1)
  })

  it("lets explicit refresh preempt an in-flight poll and ignores stale out-of-order RPC replies", async () => {
    const resolvers: Array<(res: { ok: boolean; status: number; json?: unknown; text: string }) => void> = []
    const h = createHost({
      rpc: () => new Promise((resolve) => { resolvers.push(resolve) }),
    })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    expect(h.rpcCalls).toHaveLength(1)

    // Explicit refresh runs even while the initial background poll is still in flight.
    h.command().run()
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.rpcCalls[1]!.input).toEqual({ refresh: true })

    // Newer refresh settles with 80% left; stale first poll settles afterwards with 10% left and is ignored.
    const freshState: UsageState = {
      snapshot: { ...baseState.snapshot!, lanes: [{ id: "cursor", label: "Cursor", usedPercent: 20 }] },
    }
    const staleState: UsageState = {
      snapshot: { ...baseState.snapshot!, lanes: [{ id: "cursor", label: "Cursor", usedPercent: 90 }] },
    }
    resolvers[1]!({ ok: true, status: 200, json: { output: freshState }, text: "" })
    await settle()
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 80% left")

    resolvers[0]!({ ok: true, status: 200, json: { output: staleState }, text: "" })
    await settle()
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 80% left")

    // A pushed `changed` event also supersedes an in-flight poll.
    h.command().run()
    expect(h.rpcCalls).toHaveLength(3)
    const pushedState: UsageState = {
      snapshot: { ...baseState.snapshot!, lanes: [{ id: "cursor", label: "Cursor", usedPercent: 35 }] },
    }
    h.emitChanged(pushedState)
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 65% left")
    resolvers[2]!({ ok: true, status: 200, json: { output: staleState }, text: "" })
    await settle()
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 65% left")
  })

  /** The texts of the popover for one snapshot's spend, as the desktop number service formats them. */
  const spendState = (tokens: number, requests: number): UsageState => ({
    snapshot: {
      ...baseState.snapshot!,
      spend: { days: 7, since: 0, meteredUsd: 1_234.5, costUsd: 12.34, tokens, requests, today: { day: localDay(NOW), costUsd: 70.28 } },
      extra: { usedUsd: 0, limitUsd: 34_300, pooled: true },
    },
  })

  it("keeps one decimal in counts, which Desktop's compact notation drops", async () => {
    const h = createHost()
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()
    const cases: Array<[number, string]> = [
      [0, "0"], [999, "999"], [1_000, "1K"], [1_500, "1.5K"], [999_949, "999.9K"], [999_950, "1M"],
      [1_500_000, "1.5M"], [615_000_000, "615M"], [2_340_000_000, "2.3B"], [1.2e12, "1.2T"], [1.5e15, "1,500T"],
    ]
    for (const [value, text] of cases) {
      h.emitChanged(spendState(value, 42))
      const texts = allTexts(h.pill().renderMenu!(h.view, h.pillProps)!)
      expect(texts[texts.indexOf("Last 7 days tokens") + 1]).toBe(text)
      expect(texts[texts.indexOf("Requests") + 1]).toBe("42")
    }
  })

  it("reads the new project's provider choice before showing its usage on the same server", async () => {
    let fail = false
    const h = createHost({
      rpc: async (_id, _method, _input, { directory }) => {
        if (fail) return { ok: false, status: 404, text: "" }
        const output = directory === "/opt-in" ? { ...baseState, providerID: "grokbuild" } : baseState
        return { ok: true, status: 200, json: { output }, text: "" }
      },
    })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()
    expect(h.pill().show(h.pillProps)).not.toBeNull()

    h.setProvider("grokbuild")
    h.setDirectory("/opt-in")
    h.navigate()
    h.emitChanged(baseState, "local", "/workspace")
    await settle()
    expect(h.rpcCalls.at(-1)!.options).toEqual({ ...REQUEST_OPTIONS, directory: "/opt-in" })
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 50% left")
    h.navigate()
    expect(h.rpcCalls).toHaveLength(2)

    fail = true
    h.setDirectory("/workspace")
    expect(h.pill().show(h.pillProps)).toBeNull()
    expect(h.pill().renderMenu!(h.view, h.pillProps)).toBeNull()
    h.navigate()
    await settle()
    h.emitChanged({ ...baseState, providerID: "grokbuild" }, "local", "/opt-in")
    expect(h.pill().show(h.pillProps)).toBeNull()
    h.setProvider("cursor")
    expect(h.pill().show(h.pillProps)).toBeNull()
    fail = false
    h.command().run()
    await settle()
    expect(h.pill().show(h.pillProps)).not.toBeNull()
    expect(h.rpcCalls).toHaveLength(4)
  })

  it("asks in the workspace of the Cursor composer, where a plugin listed only in a project answers", async () => {
    const h = createHost({ providerId: "anthropic", directory: "" })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    // No workspace yet: the server picks the Location.
    expect(h.rpcCalls[0]!.options).toEqual({ server: "local", timeout: DESKTOP_USAGE_TIMEOUT_S })
    await settle()

    const next = async () => {
      h.command().run()
      await settle()
      return (h.rpcCalls.at(-1)!.options as { directory?: string }).directory
    }
    h.setProvider("cursor")
    h.setDirectory("/project")
    expect(await next()).toBe("/project")
    // A project on another provider may not have the plugin; keep the one that answered.
    h.setProvider("anthropic")
    h.setDirectory("/other")
    expect(await next()).toBe("/project")
    // A screen without a composer has no workspace.
    h.setProvider("cursor")
    h.setDirectory("")
    expect(await next()).toBe("/project")
  })

  it("finds the workspace on a retry while no server plugin has answered", async () => {
    const delayed: Array<() => void> = []
    ;(globalThis as { task?: unknown }).task = {
      spawn: (fn: () => Promise<void>) => { void fn(); return {} },
      delay: (_seconds: number, cb: () => void) => { delayed.push(cb); return {} },
      cancel: () => {},
    }
    const h = createHost({ providerId: "anthropic", rpc: async () => ({ ok: false, status: 404, text: "", error: "rpc.unavailable" }) })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()
    h.setDirectory("/project")
    delayed[0]!()
    expect(h.rpcCalls.map((call) => (call.options as { directory?: string }).directory)).toEqual(["/workspace", "/project"])
  })

  it("never shows one server's usage on another", async () => {
    const usage = (usedPercent: number): UsageState => ({
      snapshot: { ...baseState.snapshot!, lanes: [{ id: "cursor", label: "Cursor", usedPercent }] },
    })
    type Reply = { ok: boolean; status: number; json?: unknown; text: string }
    const pending: Array<{ server?: string; resolve: (reply: Reply) => void }> = []
    const answer = async (index: number, state: UsageState | undefined) => {
      pending[index]!.resolve(state ? { ok: true, status: 200, json: { output: state }, text: "" } : { ok: false, status: 404, text: "" })
      await settle()
    }
    const h = createHost({
      rpc: (_id, _method, _input, options) => new Promise((resolve) => {
        pending.push({ ...(options.server ? { server: options.server } : {}), resolve })
      }),
    })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await answer(0, usage(10))
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 90% left")

    // The window moves while a read of the first server is still out: hidden at once, and read anew.
    h.command().run()
    h.setServer("remote")
    expect(h.pill().show(h.pillProps)).toBeNull()
    expect(h.pill().renderMenu!(h.view, h.pillProps)).toBeNull()
    h.emitConnected(true)
    expect(pending.map((call) => call.server)).toEqual(["local", "local", "remote"])
    await answer(1, usage(20))
    expect(h.pill().show(h.pillProps)).toBeNull()
    // The new server has no Cursor plugin.
    await answer(2, undefined)
    expect(h.pill().show(h.pillProps)).toBeNull()

    // A push from the server the window moved to counts for that server.
    h.setServer("third")
    h.emitChanged(usage(30), "third")
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 70% left")

    // A push tagged with another server's id is ignored and does not cancel the current server's poll.
    h.command().run()
    h.emitChanged(usage(95), "local")
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 70% left")
    await answer(3, usage(45))
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 55% left")

    // `null`: a server this plugin may not use. Nothing is known to have changed.
    h.setServer(null)
    h.emitConnected(true)
    expect(pending.at(-1)!.server).toBe("third")
    await answer(4, usage(40))
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 60% left")
  })

  it("drops the previous server's state and retries immediately when moving to an offline server", async () => {
    const delayed: Array<{ seconds: number; cb: () => void; cancelled: boolean }> = []
    ;(globalThis as { task?: unknown }).task = {
      spawn: (fn: () => Promise<void>) => { void fn(); return {} },
      delay: (seconds: number, cb: () => void) => {
        const entry = { seconds, cb, cancelled: false }
        delayed.push(entry)
        return entry
      },
      cancel: (handle: { cancelled: boolean }) => { handle.cancelled = true },
    }
    const h = createHost({ rpc: async () => ({ ok: false, status: 404, text: "" }) })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()
    expect(delayed).toHaveLength(1)
    expect(delayed[0]!.cancelled).toBe(false)

    h.setServer("remote")
    h.setLive(false)
    const beforeVersion = h.version()
    h.emitConnected(false)
    expect(delayed[0]!.cancelled).toBe(true)
    expect(h.version()).toBe(beforeVersion + 1)
    expect(h.rpcCalls).toHaveLength(1)
  })

  it("starts over on a server that is still offline", async () => {
    const realSetInterval = globalThis.setInterval
    let tick = () => {}
    globalThis.setInterval = ((cb: () => void) => {
      tick = cb
      return realSetInterval(() => {}, 60_000)
    }) as typeof setInterval
    const resolvers: Array<() => void> = []
    const h = createHost({
      rpc: () => new Promise((resolve) => {
        resolvers.push(() => { resolve({ ok: true, status: 200, json: { output: baseState }, text: "" }) })
      }),
    })
    cleanups.push(() => h.dispose())
    try {
      setupDesktopUsage(h.ctx as never)
    } finally {
      globalThis.setInterval = realSetInterval
    }
    h.setServer("remote")
    h.setLive(false)
    h.setDirectory("")
    h.emitConnected(true)
    expect(h.rpcCalls).toHaveLength(1)
    // The first server's late answer is not the second's.
    resolvers[0]!()
    await settle()
    expect(h.pill().show(h.pillProps)).toBeNull()
    // Read on the first tick it is up, without the first server's workspace.
    h.setLive(true)
    tick()
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.rpcCalls[1]!.options).toEqual({ server: "remote", timeout: DESKTOP_USAGE_TIMEOUT_S })
  })

  it("drops the previous server's retry and its backoff", async () => {
    const delayed: Array<{ seconds: number; cb: () => void; cancelled: boolean }> = []
    ;(globalThis as { task?: unknown }).task = {
      spawn: (fn: () => Promise<void>) => { void fn(); return {} },
      delay: (seconds: number, cb: () => void) => {
        const entry = { seconds, cb, cancelled: false }
        delayed.push(entry)
        return entry
      },
      cancel: (handle: { cancelled: boolean }) => { handle.cancelled = true },
    }
    const h = createHost({ rpc: async () => ({ ok: false, status: 404, text: "" }) })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()
    delayed[0]!.cb()
    await settle()
    h.setServer("remote")
    h.emitConnected(true)
    await settle()
    expect(delayed.map(({ seconds, cancelled }) => [seconds, cancelled])).toEqual([[1, false], [2, true], [1, false]])
  })

  it("follows a server that restarted with the display off, also while its plugins still load", async () => {
    const delayed: Array<{ seconds: number; cb: () => void; cancelled: boolean }> = []
    ;(globalThis as { task?: unknown }).task = {
      spawn: (fn: () => Promise<void>) => { void fn(); return {} },
      delay: (seconds: number, cb: () => void) => {
        const entry = { seconds, cb, cancelled: false }
        delayed.push(entry)
        return entry
      },
      cancel: (handle: { cancelled: boolean }) => { handle.cancelled = true },
    }
    let answer: { ok: boolean; status: number; json?: unknown; error?: string } = { ok: true, status: 200, json: { output: baseState } }
    const h = createHost({ rpc: async () => ({ text: "", ...answer }) })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 50% left")

    // OpenCode 2.6.7 answers this until the restarted server has loaded its plugins.
    answer = { ok: false, status: 400, error: "RPC is unavailable: cursor.usage" }
    h.emitConnected(false)
    h.emitConnected(true)
    await settle()
    delayed[0]!.cb()
    await settle()
    expect(delayed.map(({ seconds, cancelled }) => [seconds, cancelled])).toEqual([[1, false], [2, false]])

    // Another reconnect reads at once and drops the delay reached so far.
    h.emitConnected(true)
    await settle()
    expect(delayed.map(({ seconds, cancelled }) => [seconds, cancelled])).toEqual([[1, false], [2, true], [1, false]])

    answer = { ok: true, status: 200, json: { output: { snapshot: null, disabled: true } } }
    delayed[2]!.cb()
    await settle()
    expect(h.pill().show(h.pillProps)).toBeNull()
    expect(delayed).toHaveLength(3)

    // A switch that failed is shown, not sent again.
    answer = { ok: false, status: 500, error: "read-only cache" }
    h.toggle().run()
    await settle()
    expect(delayed).toHaveLength(3)
  })

  it("/cursor-usage flips the server's switch, which also hides the pill from elsewhere", async () => {
    const realSetInterval = globalThis.setInterval
    let tick = () => {}
    globalThis.setInterval = ((cb: () => void) => {
      tick = cb
      return realSetInterval(() => {}, 60_000)
    }) as typeof setInterval
    let answering = false
    const h = createHost({
      rpc: async (_id, method, input) => {
        if (!answering) return { ok: false, status: 404, text: "" }
        const off = method === "setEnabled" && !(input as { enabled: boolean }).enabled
        return { ok: true, status: 200, json: { output: off ? { snapshot: null, disabled: true } : baseState }, text: "" }
      },
    })
    cleanups.push(() => h.dispose())
    try {
      setupDesktopUsage(h.ctx as never)
    } finally {
      globalThis.setInterval = realSetInterval
    }
    await settle()
    // The switch is unknown until the server answers.
    h.toggle().run()
    expect(h.rpcCalls).toHaveLength(1)
    answering = true
    h.command().run()
    await settle()
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 50% left")

    h.toggle().run()
    await settle()
    expect(h.rpcCalls.at(-1)).toEqual({ rpcId: "cursor.usage", method: "setEnabled", input: { enabled: false }, options: REQUEST_OPTIONS })
    expect(h.pill().show(h.pillProps)).toBeNull()
    expect(h.pill().renderMenu!(h.view, h.pillProps)).toBeNull()
    expect((h.command().enabled as () => boolean)()).toBe(false)
    expect((h.toggle().enabled as () => boolean)()).toBe(true)
    // Nothing is drawn, so the clock asks for no redraw.
    const drawn = h.version()
    tick()
    expect(h.version()).toBe(drawn)

    h.toggle().run()
    await settle()
    expect(h.rpcCalls.at(-1)!.input).toEqual({ enabled: true })
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 50% left")

    h.emitChanged({ snapshot: null, disabled: true })
    expect(h.pill().show(h.pillProps)).toBeNull()

    // Another server's switch is another one, unknown until it answers.
    h.setServer("remote")
    const asked = h.rpcCalls.length
    h.toggle().run()
    expect(h.rpcCalls).toHaveLength(asked)
  })

  it("leaves the server to Desktop when it names none", async () => {
    const h = createHost({ server: null })
    cleanups.push(() => h.dispose())
    setupDesktopUsage(h.ctx as never)
    await settle()
    expect(h.rpcCalls[0]!.options).toEqual({ directory: "/workspace", timeout: DESKTOP_USAGE_TIMEOUT_S })
    expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 50% left")
  })

  it("builds a plugin.toml + init.js bundle that runs without Intl and requires only @opencode/plugin and @opencode/ui", async () => {
    const root = path.resolve(import.meta.dir, "..")
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      version: string
      exports: Record<string, unknown>
    }
    expect(pkg.exports["./gui-experimental"]).toBe("./dist/gui-experimental/plugin.toml")

    const manifestPath = path.join(root, "dist/gui-experimental/plugin.toml")
    const initPath = path.join(root, "dist/gui-experimental/init.js")
    if (!existsSync(manifestPath) || !existsSync(initPath)) return

    const manifest = readFileSync(manifestPath, "utf8")
    expect(manifest).toContain('id = "cursor-usage"')
    expect(manifest).toContain('name = "Cursor Usage"')
    expect(manifest).toContain(`version = "${pkg.version}"`)
    expect(manifest).toContain('contract = "1.22"')
    expect(manifest).toContain('entry = "init.js"')
    expect(manifest).toContain('capabilities = ["server-rpc"]')

    const code = readFileSync(initPath, "utf8")
    const required: string[] = []
    const module: { exports: Record<string, unknown> } = { exports: {} }
    const savedIntl = globalThis.Intl
    ;(globalThis as { Intl?: unknown }).Intl = undefined
    try {
      // Evaluate the exact CommonJS bundle as OpenCode Desktop's Psychoscript VM does.
      new Function("require", "module", "exports", code)((name: string) => {
        required.push(name)
        if (name === "@opencode/plugin") return fakePlugin
        if (name === "@opencode/ui") return fakeUi
        throw new Error(`unexpected require: ${name}`)
      }, module, module.exports)

      const h = createHost({
        rpc: async (_id, _method, _input, { directory }) => {
          const output = directory === "/opt-in" ? { ...baseState, providerID: "grokbuild" } : spendState(1_500_000, 42)
          return { ok: true, status: 200, json: { output }, text: "" }
        },
      })
      cleanups.push(() => h.dispose())
      ;(module.exports.__setup as (ctx: unknown) => void)(h.ctx)
      await settle()
      const texts = allTexts(h.pill().renderMenu!(h.view, h.pillProps)!)
      expect(texts).toContain("$1,234.50")
      expect(texts).toContain("1.5M")
      expect(texts).toContain("Extra usage (team): $0.00 / $34,300.00")
      expect(texts.some((text) => text.includes("% / day to last until reset"))).toBe(true)

      // The shipped bundle also has to drop the menu memo from the old project.
      h.setDirectory("/opt-in")
      h.setProvider("grokbuild")
      h.navigate()
      await settle()
      expect(h.pill().show(h.pillProps)?.label).toBe("Cursor 50% left")
      expect(allTexts(h.pill().renderMenu!(h.view, h.pillProps)!)).not.toContain("$1,234.50")
    } finally {
      ;(globalThis as { Intl?: unknown }).Intl = savedIntl
    }
    expect([...new Set(required)].sort()).toEqual(["@opencode/plugin", "@opencode/ui"])
    expect(module.exports.__half).toBe("window")
    expect(typeof module.exports.__setup).toBe("function")
  })
})
