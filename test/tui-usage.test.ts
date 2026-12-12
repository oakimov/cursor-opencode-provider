import { afterEach, describe, expect, it, mock } from "bun:test"
import type { UsageState } from "../src/usage-cache.js"
import { localDay, USAGE_SNAPSHOT_VERSION } from "../src/usage-limits.js"

/**
 * Stand-ins for the modules the OpenCode TUI provides: nodes are plain objects
 * and accessors are read on demand, enough to check what the plugin renders.
 */
interface Node { tag: string; props: Record<string, unknown> }
mock.module("@opentui/solid", () => ({
  createElement: (tag: string): Node => ({ tag, props: {} }),
  spread: (node: Node, props: Record<string, unknown>) => { node.props = props },
}))
mock.module("solid-js", () => ({
  createSignal: <T>(value: T) => {
    let current = value
    return [() => current, (next: T) => (current = next)]
  },
  createMemo: <T>(compute: () => T) => compute,
}))

const { default: plugin, USAGE_SETTINGS_KEY } = await import("../src/tui/index.js")

function value(input: unknown): unknown {
  let current = input
  while (typeof current === "function") current = (current as () => unknown)()
  return current
}

/** Each node's theme color, from its `fg` or its `style.fg`, paired with its text. */
function colors(node: unknown): [string, string][] {
  const resolved = value(node)
  if (Array.isArray(resolved)) return resolved.flatMap(colors)
  if (resolved === null || typeof resolved !== "object") return []
  const props = (resolved as Node).props
  const fg = props.fg ?? (props.style as { fg?: unknown } | undefined)?.fg
  const own: [string, string][] = typeof fg === "string" ? [[fg, text(resolved)]] : []
  return [...own, ...colors(props.children)]
}

function text(node: unknown): string {
  const resolved = value(node)
  if (resolved === null || resolved === undefined) return ""
  if (Array.isArray(resolved)) return resolved.map(text).join("\n")
  if (typeof resolved === "string") return resolved
  return text((resolved as Node).props.children)
}

const NOW = Date.now()
const state: UsageState = {
  snapshot: {
    version: USAGE_SNAPSHOT_VERSION,
    fetchedAt: NOW,
    period: "monthly",
    lanes: [{ id: "total", label: "Total", usedPercent: 25 }],
    plan: { name: "Pro" },
  },
}

function host(options: { get?: () => Promise<unknown>; provider?: string } = {}) {
  const settings: { enabled: boolean; open?: boolean } = { enabled: true }
  const calls: unknown[] = []
  const slots = new Map<string, (input: Record<string, unknown>) => unknown>()
  let layer: (() => { commands: readonly { id: string; title: string; run: () => void }[] }) | undefined
  let changed: ((event: { data?: unknown }) => void) | undefined
  const disposed: string[] = []
  const ctx = {
    client: {
      rpc: () => ({
        get: async (input: unknown) => {
          calls.push(input)
          return options.get ? options.get() : state
        },
        events: {
          on: (_name: string, handler: (event: { data?: unknown }) => void) => {
            changed = handler
            return () => { disposed.push("events") }
          },
        },
      }),
    },
    data: { session: { get: () => ({ model: { providerID: options.provider ?? "cursor" } }) } },
    theme: { text: { base: "base", muted: "muted", action: { primary: { base: "accent" } }, feedback: { warning: { base: "warn" }, error: { base: "err" } } } },
    keymap: { layer: (factory: typeof layer) => { layer = factory } },
    storage: {
      store: (key: string, init: { initial: object }) => {
        expect(key).toBe(USAGE_SETTINGS_KEY)
        expect(init.initial).toEqual({ enabled: true, open: true })
        return [settings, async (mutate: (draft: typeof settings) => void) => mutate(settings)] as const
      },
    },
    ui: {
      slot: (claim: { append: string; render: (input: Record<string, unknown>) => unknown }) => {
        slots.set(claim.append, claim.render)
        return () => { disposed.push(claim.append) }
      },
    },
  }
  const command = (id: string) => layer!().commands.find((entry) => entry.id === id)!
  return {
    ctx,
    settings,
    calls,
    slots,
    command,
    disposed,
    subscribed: () => changed !== undefined,
    changed: (data: unknown) => changed!({ data }),
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe("Cursor usage TUI plugin", () => {
  let cleanup: (() => void) | undefined
  afterEach(() => { cleanup?.(); cleanup = undefined })

  it("renders the sidebar block and the footer line for a Cursor session", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    expect(plugin.id).toBe("cursor.usage")
    expect(h.calls).toEqual([{}])
    await settle()
    const sidebar = text(h.slots.get("sidebar.content")!({ sessionID: "s" })).split("\n")
    expect(sidebar.slice(0, 4)).toEqual(["▼", "Cursor Usage", " · Pro", "Total 75% left"])
    expect(sidebar[4]).toBe("━".repeat(27))
    expect(sidebar[5]).toBe("─".repeat(9))
    expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("Total 75% left")
    expect(text(h.slots.get("prompt.footer.status")!({}))).toBe("")
  })

  it("puts Total last and CodexBar's cost grid below the cards, a blank row apart", async () => {
    const spend = { days: 7, since: 0, meteredUsd: 338.33, costUsd: 338.48, tokens: 1_500, requests: 3, today: { day: localDay(Date.now()), costUsd: 70.28 } }
    const h = host({
      get: async () => ({
        snapshot: {
          ...state.snapshot!,
          lanes: [{ id: "total", label: "Total", usedPercent: 25 }, { id: "cursor", label: "Cursor", usedPercent: 50 }],
          spend,
        },
      }),
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const section = value(h.slots.get("sidebar.content")!({ sessionID: "s" })) as Node
    expect(section.props.gap).toBe(1)
    const parts = value(section.props.children) as Node[]
    expect(parts.map((part) => text(part).split("\n")[0])).toEqual(["▼", "Cursor 50% left", "Total 75% left", "Cursor-metered"])
    const grid = value(parts[3]!.props.children) as Node[]
    expect(grid.map((row) => text(row).split("\n"))).toEqual([
      ["Cursor-metered", "$338.33", "Today", "$70.28"],
      ["Last 7 days Cost", "$338.48", "Last 7 days tokens", new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(1_500)],
      ["Requests", "3", ""],
    ])
  })

  it("retries until the server registers the RPC, then follows changes; no footer outside Cursor sessions", async () => {
    let answers = 0
    const h = host({
      get: () => ++answers === 1 ? Promise.reject({ type: "NotFound", message: "no rpc" }) : Promise.resolve(state),
      provider: "anthropic",
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    expect(h.subscribed()).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    await settle()
    expect(answers).toBe(2)
    expect(h.subscribed()).toBe(true)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
    expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("")
    h.changed({ snapshot: { ...state.snapshot!, lanes: [{ id: "total", label: "Total", usedPercent: 90 }] } })
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 10% left")
  })

  it("shows a failed refresh with the RPC failure's message", async () => {
    let answers = 0
    const h = host({ get: () => ++answers === 1 ? Promise.resolve(state) : Promise.reject({ type: "Internal", message: "server gone" }) })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.command("cursor.usage.refresh").run()
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Last update failed")
  })

  it("collapses to its title and lane summary, like the MCP section", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const sidebar = h.slots.get("sidebar.content")!({ sessionID: "s" })
    const header = () => (value((value(sidebar) as Node).props.children) as Node[])[0]!
    ;(header().props.onMouseDown as () => void)()
    await settle()
    expect(h.settings).toMatchObject({ open: false })
    expect(text(sidebar).split("\n")).toEqual(["▶", "Cursor Usage", " (Total 75%)"])
    ;(header().props.onMouseDown as () => void)()
    await settle()
    expect(text(sidebar)).toContain("Total 75% left")
  })

  it("colors each line by its tone from the host theme", async () => {
    const spend = { days: 7, since: 0, meteredUsd: 1, costUsd: 2, tokens: 3, requests: 4, today: { day: localDay(Date.now()), costUsd: 6 } }
    const h = host({
      get: async () => ({
        snapshot: {
          ...state.snapshot!,
          lanes: [
            { id: "total", label: "Total", usedPercent: 25 },
            { id: "cursor", label: "Cursor", usedPercent: 95 },
            { id: "thirdParty", label: "Third Party", usedPercent: 100 },
          ],
          resetsAt: NOW + 5 * 24 * 60 * 60_000,
          spend,
        },
      }),
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const sidebar = colors(h.slots.get("sidebar.content")!({ sessionID: "s" }))
    const of = (line: string) => sidebar.filter(([, text]) => text === line).map(([fg]) => fg)
    expect(of("▼")).toEqual(["base"])
    expect(of(" · Pro")).toEqual(["muted"])
    expect(of("Total 75% left")).toEqual(["base"])
    expect(of("Cursor 5% left")).toEqual(["warn"])
    expect(of("Third Party 0% left")).toEqual(["err"])
    expect(of("━".repeat(27))).toEqual(["accent"])
    expect(of("━".repeat(2))).toEqual(["warn"])
    expect(of("─".repeat(36))).toEqual(["muted"])
    expect(sidebar.filter(([, text]) => text.startsWith("Resets in")).map(([fg]) => fg)).toEqual(["muted", "muted", "muted"])
    expect(of("Cursor-metered")).toEqual(["muted"])
    expect(of("$1.00")).toEqual(["base"])
    expect(colors(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toEqual([["err", "Cursor 5% · 3P 0% left"]])
  })

  it("toggles off and on, refreshes on request, and cleans up", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    expect(h.command("cursor.usage.toggle").title).toBe("Hide Cursor usage")
    h.command("cursor.usage.toggle").run()
    await settle()
    expect(h.settings.enabled).toBe(false)
    expect(h.command("cursor.usage.toggle").title).toBe("Show Cursor usage")
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("")
    h.command("cursor.usage.refresh").run()
    expect(h.calls).toEqual([{}])

    h.command("cursor.usage.toggle").run()
    await settle()
    expect(h.settings.enabled).toBe(true)
    expect(h.calls).toEqual([{}, {}])
    await settle()
    h.command("cursor.usage.refresh").run()
    expect(h.calls).toEqual([{}, {}, { refresh: true }])
    cleanup()
    cleanup = undefined
    expect(h.disposed.sort()).toEqual(["events", "prompt.footer.status", "sidebar.content"])
  })
})
