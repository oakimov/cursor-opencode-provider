import { afterEach, describe, expect, it, mock, setSystemTime } from "bun:test"
import path from "node:path"
import type { UsageState } from "../src/usage-cache.js"
import { localDay, USAGE_SNAPSHOT_VERSION } from "../src/usage-limits.js"

/**
 * Stand-ins for what the OpenCode desktop app's window provides: its
 * `solid-js` (signals as plain getters, effects run once and on demand) and a
 * DOM small enough to read back what the popover renders.
 */
const effects: (() => void)[] = []
mock.module("solid-js", () => ({
  createSignal: <T>(value: T) => {
    let current = value
    return [() => current, (next: T) => (current = next)]
  },
  createMemo: <T>(compute: () => T) => compute,
  createRenderEffect: (effect: () => void) => {
    effects.push(effect)
    effect()
  },
}))

class FakeElement {
  readonly attributes: Record<string, string> = {}
  readonly style: Record<string, string> = {}
  children: (FakeElement | string)[] = []
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string) { this.attributes[name] = value }
  append(...nodes: (FakeElement | string)[]) { this.children.push(...nodes) }
  replaceChildren(...nodes: (FakeElement | string)[]) { this.children = nodes }
  get textContent(): string {
    return this.children.map((child) => typeof child === "string" ? child : child.textContent).join("")
  }
  /** Each direct child's text, the popover's rows. */
  rows(): string[] {
    return this.children.map((child) => typeof child === "string" ? child : child.textContent)
  }
  find(slot: string): FakeElement[] {
    const found: FakeElement[] = []
    for (const child of this.children) {
      if (typeof child === "string") continue
      if (child.attributes["data-slot"] === slot) found.push(child)
      found.push(...child.find(slot))
    }
    return found
  }
}
;(globalThis as { document?: unknown }).document = { createElement: (tag: string) => new FakeElement(tag) }

const { default: plugin, GUI_REGISTRY } = await import("../src/gui/index.js")
const { USAGE_CLOCK_MS, USAGE_POLL_MS } = await import("../src/usage-feed.js")

const NOW = Date.now()
const state: UsageState = {
  snapshot: {
    version: USAGE_SNAPSHOT_VERSION,
    fetchedAt: NOW,
    period: "monthly",
    lanes: [{ id: "total", label: "Total", usedPercent: 25 }, { id: "cursor", label: "Cursor", usedPercent: 50 }],
    plan: { name: "Pro" },
    resetsAt: NOW + 5 * 24 * 60 * 60_000,
  },
}

interface Pill {
  show: (input: unknown) => { label: string; icon?: string; tone?: string; title?: string } | undefined
  menu: (input: unknown) => FakeElement
}

function host(options: { get?: () => Promise<unknown> } = {}) {
  const calls: unknown[] = []
  const added = new Map<string, unknown[]>()
  const withdrawn: string[] = []
  const handlers: ((event: { data?: unknown }) => void)[] = []
  const stopped: number[] = []
  const server = () => ({
    rpc: (definition: { id: string }) => {
      expect(definition.id).toBe("cursor.usage")
      return {
        get: async (input: unknown) => {
          calls.push(input)
          return options.get ? options.get() : state
        },
        events: {
          on: (name: string, handler: (event: { data?: unknown }) => void) => {
            expect(name).toBe("changed")
            const index = handlers.push(handler) - 1
            return () => { stopped.push(index) }
          },
        },
      }
    },
  })
  let client = server()
  const ctx = {
    get client() { return client },
    add: (registry: { kind: string; id: string }, item: unknown) => {
      expect(registry.kind).toBe("registry")
      added.set(registry.id, [...added.get(registry.id) ?? [], item])
      return () => { withdrawn.push(registry.id) }
    },
  }
  const pill = () => added.get("composer-pill")![0] as Pill
  const session = (providerID: string | undefined) => ({
    screen: { composer: { model: () => providerID === undefined ? undefined : { providerID } } },
  })
  return {
    ctx,
    calls,
    added,
    withdrawn,
    stopped,
    pill,
    session,
    subscriptions: () => handlers.length,
    changed: (data: unknown) => handlers.at(-1)!({ data }),
    restartServer: () => { client = server() },
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe("Cursor usage desktop plugin", () => {
  let cleanup: (() => void) | undefined
  afterEach(() => {
    cleanup?.()
    cleanup = undefined
    effects.length = 0
  })

  it("contributes a style, a composer pill and a refresh command by the app's registry ids", () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    expect(Object.keys(plugin)).toEqual(["setup"])
    expect(GUI_REGISTRY).toEqual({
      command: { kind: "registry", id: "command" },
      composerPill: { kind: "registry", id: "composer-pill" },
      style: { kind: "registry", id: "style" },
    })
    expect([...h.added.keys()]).toEqual(["style", "composer-pill", "command"])
    expect(h.added.get("style")![0]).toContain('[data-component="cursor-usage"]')
    expect(h.added.get("command")![0]).toMatchObject({ id: "usage.refresh", title: "Refresh Cursor usage" })
  })

  it("shows the footer's line as a pill on a Cursor session only, once the server answered", async () => {
    let answers = 0
    const h = host({
      get: () => ++answers === 1 ? Promise.reject({ type: "NotFound", message: "no rpc" }) : Promise.resolve(state),
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    expect(h.pill().show(h.session("cursor"))).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    await settle()
    expect(answers).toBe(2)
    expect(h.pill().show(h.session("cursor"))).toMatchObject({ label: "Cursor 50% left", icon: "status", title: "Cursor usage" })
    expect(h.pill().show(h.session("cursor"))!.tone).toBeUndefined()
    expect(h.pill().show(h.session("anthropic"))).toBeUndefined()
    expect(h.pill().show(h.session(undefined))).toBeUndefined()

    h.changed({ snapshot: { ...state.snapshot!, lanes: [{ id: "cursor", label: "Cursor", usedPercent: 95 }] } })
    expect(h.pill().show(h.session("cursor"))).toMatchObject({ label: "Cursor 5% left", tone: "warning" })
  })

  it("renders CodexBar's cards, cost grid and lines in the popover, and follows changes", async () => {
    const spend = { days: 7, since: 0, meteredUsd: 338.33, costUsd: 338.48, tokens: 1_500, requests: 3, today: { day: localDay(Date.now()), costUsd: 70.28 } }
    const h = host({ get: async () => ({ snapshot: { ...state.snapshot!, spend, extra: { usedUsd: 5, limitUsd: 20, pooled: false } } }) })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const popover = h.pill().menu(h.session("cursor"))
    expect(popover.attributes["data-component"]).toBe("cursor-usage")
    const rows = popover.rows()
    expect(rows[0]).toBe("Cursor Usage · Pro")
    expect(rows[1]).toStartWith("Cursor 50% left")
    expect(rows[2]).toStartWith("Total 75% left")
    expect(rows[3]).toBe("Cursor-metered$338.33Today$70.28Last 7 days Cost$338.48Last 7 days tokens"
      + new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(1_500) + "Requests3")
    expect(rows[4]).toBe("Extra usage: $5.00 / $20.00")
    expect(popover.find("fill").map((fill) => fill.style.width)).toEqual(["50%", "75%"])

    h.changed({ snapshot: { ...state.snapshot!, lanes: [{ id: "total", label: "Total", usedPercent: 100 }] } })
    for (const effect of effects) effect()
    expect(popover.rows()[1]).toStartWith("Total 0% left")
    expect(popover.find("fill")[0]!.attributes["data-tone"]).toBe("danger")
  })

  it("subscribes again after the app's server restarts, refreshes on request, and cleans up", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    expect(h.subscriptions()).toBe(1)
    const refresh = h.added.get("command")![0] as { run: () => void }
    refresh.run()
    await settle()
    expect(h.calls).toEqual([{}, { refresh: true }])
    expect(h.subscriptions()).toBe(1)

    h.restartServer()
    refresh.run()
    await settle()
    expect(h.subscriptions()).toBe(2)
    expect(h.stopped).toEqual([0])
    cleanup()
    cleanup = undefined
    expect(h.stopped).toEqual([0, 1])
  })

  it("moves the clock every 30 s and reads again once five minutes passed", async () => {
    const realSetInterval = globalThis.setInterval
    const ticks: (() => void)[] = []
    globalThis.setInterval = ((callback: () => void, delay: number) => {
      expect(delay).toBe(USAGE_CLOCK_MS)
      ticks.push(callback)
      return realSetInterval(() => {}, 1 << 30)
    }) as typeof setInterval
    const h = host()
    try {
      cleanup = plugin.setup(h.ctx as never)
    } finally {
      globalThis.setInterval = realSetInterval
    }
    await settle()
    expect(h.calls).toEqual([{}])
    try {
      setSystemTime(new Date(Date.now() + USAGE_CLOCK_MS))
      ticks[0]!()
      expect(h.calls).toEqual([{}])
      setSystemTime(new Date(Date.now() + USAGE_POLL_MS))
      ticks[0]!()
      await settle()
      expect(h.calls).toEqual([{}, {}])
    } finally {
      setSystemTime()
    }
  })

  it("builds to one CommonJS bundle the app can evaluate, requiring only its own solid-js", async () => {
    const built = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../src/gui/index.ts")],
      format: "cjs",
      target: "browser",
      external: ["solid-js"],
    })
    expect(built.success).toBe(true)
    expect(built.outputs).toHaveLength(1)
    const code = await built.outputs[0]!.text()
    const required: string[] = []
    const module: { exports: Record<string, unknown> } = { exports: {} }
    // As opencode `evaluatePluginBundle` evaluates it.
    new Function("require", "module", "exports", code)((name: string) => {
      required.push(name)
      return {}
    }, module, module.exports)
    expect([...new Set(required)]).toEqual(["solid-js"])
    const definition = module.exports.default as Record<string, unknown>
    expect(Object.keys(definition)).toEqual(["setup"])
    expect(typeof definition.setup).toBe("function")
  })
})
