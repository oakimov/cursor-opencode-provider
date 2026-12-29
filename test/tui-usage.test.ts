import { afterEach, describe, expect, it, mock, spyOn } from "bun:test"
import type { UsageState } from "../src/usage-cache.js"
import { localDay, USAGE_SNAPSHOT_VERSION } from "../src/usage-limits.js"
import { solidJsStub } from "./solid-js-stub.js"

/**
 * Stand-ins for the modules the OpenCode TUI provides: nodes are plain objects
 * and accessors are read on demand, enough to check what the plugin renders.
 */
interface Node { tag: string; props: Record<string, unknown> }
mock.module("@opentui/solid", () => ({
  createElement: (tag: string): Node => ({ tag, props: {} }),
  spread: (node: Node, props: Record<string, unknown>) => { node.props = props },
}))
mock.module("solid-js", () => solidJsStub)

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

function host(options: { get?: () => Promise<unknown>; setEnabled?: (enabled: boolean, ifUnset?: boolean) => Promise<unknown>; provider?: string; hidden?: boolean; save?: () => Promise<void> } = {}) {
  const settings: { enabled?: boolean; open?: boolean } = options.hidden ? { enabled: false } : {}
  const calls: unknown[] = []
  const slots = new Map<string, (input: Record<string, unknown>) => unknown>()
  let layer: (() => { mode?: string; commands: readonly { id: string; title: string; palette?: boolean; slash?: { name: string }; run: () => void }[] }) | undefined
  const events = new Map<string, (event: { data?: unknown }) => void>()
  const disposed: string[] = []
  const ctx = {
    client: {
      rpc: () => ({
        get: async (input: unknown) => {
          calls.push(input)
          return options.get ? options.get() : state
        },
        setEnabled: async ({ enabled, ifUnset }: { enabled: boolean; ifUnset?: boolean }) => {
          calls.push(ifUnset ? { enabled, ifUnset } : { enabled })
          if (options.setEnabled) return options.setEnabled(enabled, ifUnset)
          return enabled ? state : { snapshot: null, disabled: true }
        },
      }),
    },
    data: {
      on: (type: string, handler: (event: { data?: unknown }) => void) => {
        expect(events.has(type)).toBe(false)
        events.set(type, handler)
        return () => { disposed.push(type) }
      },
      session: { get: () => ({ model: { providerID: options.provider ?? "cursor" } }) },
    },
    theme: { text: { base: "base", muted: "muted", action: { primary: { base: "accent" } }, feedback: { warning: { base: "warn" }, error: { base: "err" } } } },
    keymap: { layer: (factory: typeof layer) => { layer = factory } },
    storage: {
      store: (key: string, init: { initial: object }) => {
        expect(key).toBe(USAGE_SETTINGS_KEY)
        expect(init.initial).toEqual({ open: true })
        // Like the host's store: a write that fails changes nothing.
        return [settings, async (mutate: (draft: typeof settings) => void) => {
          await options.save?.()
          mutate(settings)
        }] as const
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
    mode: () => layer!().mode,
    disposed,
    changed: (data: unknown) => events.get("rpc.cursor.usage.changed")!({ data }),
    connected: () => events.get("server.connected")!({ data: {} }),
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

  it("uses the current server's optional provider id in the footer", async () => {
    const h = host({ provider: "grokbuild" })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const footer = () => text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))
    expect(footer()).toBe("")
    h.changed({ ...state, providerID: "grokbuild" })
    expect(footer()).toBe("Total 75% left")
    h.changed(state)
    expect(footer()).toBe("")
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
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    await settle()
    expect(answers).toBe(2)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
    expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("")
    h.changed({ snapshot: { ...state.snapshot!, lanes: [{ id: "total", label: "Total", usedPercent: 90 }] } })
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 10% left")
  })

  it("follows a server that restarted with the display off, also while its plugins still load", async () => {
    let restarted = false
    let answers = 0
    const h = host({
      get: () => {
        if (!restarted) return Promise.resolve(state)
        return ++answers === 1
          ? Promise.reject({ type: "rpc.unavailable", message: "RPC is unavailable: cursor.usage" })
          : Promise.resolve({ snapshot: null, disabled: true })
      },
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
    restarted = true
    h.connected()
    await settle()
    expect(answers).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    await settle()
    expect(answers).toBe(2)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    // Answered: nothing is left to retry, and a reconnect reads at once.
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect(answers).toBe(2)
    h.connected()
    expect(answers).toBe(3)
  })

  it("reads at once when the server is back, not after the retry delay it had reached", async () => {
    let answers = 0
    const h = host({ get: () => { answers++; return Promise.reject({ message: "connection refused" }) } })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect(answers).toBe(2)
    // The next retry would wait two seconds; the reconnect reads now and starts again at one.
    h.connected()
    expect(answers).toBe(3)
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect(answers).toBe(4)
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

  it("toggles the server's switch, refreshes on request, and cleans up", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    const refreshable = () => (h.command("cursor.usage.refresh") as unknown as { enabled: () => boolean }).enabled()
    expect(h.command("cursor.usage.toggle").title).toBe("Hide Cursor usage")
    h.command("cursor.usage.toggle").run()
    await settle()
    expect(h.command("cursor.usage.toggle").title).toBe("Show Cursor usage")
    expect(refreshable()).toBe(false)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("")

    h.command("cursor.usage.toggle").run()
    await settle()
    expect(refreshable()).toBe(true)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
    h.command("cursor.usage.refresh").run()
    expect(h.calls).toEqual([{}, { enabled: false }, { enabled: true }, { refresh: true }])
    await settle()
    cleanup()
    cleanup = undefined
    expect(h.disposed.sort()).toEqual(["prompt.footer.status", "rpc.cursor.usage.changed", "server.connected", "sidebar.content"])
  })

  it("keeps its commands reachable from slash completion and the palette", () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    // Both leave the host's `base` mode, which a layer without a mode belongs to
    // (OpenCode 2.6.7 `packages/tui/src/context/keymap.tsx`, `prompt/autocomplete.tsx`, `ui/dialog.tsx`).
    expect(h.mode()).toBe("global")
    const toggle = h.command("cursor.usage.toggle") as { palette?: boolean; slash?: { name: string } }
    const refresh = h.command("cursor.usage.refresh") as { palette?: boolean; slash?: { name: string } }
    expect(toggle).toMatchObject({ palette: true, slash: { name: "cursor-usage" } })
    expect(refresh.palette).toBe(true)
  })

  it("follows the switch another client flips", async () => {
    const h = host()
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.changed({ snapshot: null, disabled: true })
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    expect(h.command("cursor.usage.toggle").title).toBe("Show Cursor usage")
    h.changed(state)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
  })

  it("ignores a read the switch overtook, and shows a switch that failed", async () => {
    const reads: ((value: unknown) => void)[] = []
    let answers = 0
    const h = host({
      get: () => ++answers === 1 ? Promise.resolve(state) : new Promise((resolve) => { reads.push(resolve) }),
      setEnabled: async (enabled) => {
        if (enabled) return state
        return answers === 2 ? { snapshot: null, disabled: true } : Promise.reject({ message: "read-only cache" })
      },
    })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.command("cursor.usage.toggle").run()
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Last update failed")

    h.command("cursor.usage.refresh").run()
    h.command("cursor.usage.toggle").run()
    await settle()
    reads[0]!(state)
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
  })

  it("ignores a read that a change from another client overtook", async () => {
    const off = { snapshot: null, disabled: true }
    for (const late of [() => Promise.resolve(state), () => Promise.reject(new Error("old read failed"))]) {
      for (const [event, shown] of [[off, false], [state, true]] as const) {
        const release = Promise.withResolvers<void>()
        let reads = 0
        const h = host({ get: async () => reads++ === 0 ? state : release.promise.then(late) })
        const dispose = plugin.setup(h.ctx as never)
        try {
          await settle()
          h.command("cursor.usage.refresh").run()
          h.changed(event)
          release.resolve()
          await settle()
          const sidebar = text(h.slots.get("sidebar.content")!({ sessionID: "s" }))
          expect(sidebar.includes("Total")).toBe(shown)
          expect(sidebar).not.toContain("old read failed")
        } finally {
          dispose()
        }
      }
    }
  })

  it("ignores its own switch's answer once another client's later change arrived", async () => {
    const release = Promise.withResolvers<unknown>()
    const h = host({ setEnabled: () => release.promise })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.command("cursor.usage.toggle").run()
    h.changed(state)
    release.resolve({ snapshot: null, disabled: true })
    await settle()
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total")
  })

  it("settles the older hide's hand-over although a change arrived before its answer", async () => {
    const release = Promise.withResolvers<unknown>()
    const h = host({ hidden: true, setEnabled: () => release.promise })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.changed(state)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    release.resolve(state)
    await settle()
    expect(h.settings.enabled).toBe(true)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total")
  })

  it("hands an older hide over when a change is the first it hears from the server", async () => {
    const h = host({ hidden: true, get: () => Promise.reject(new Error("rpc.unavailable")) })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.changed(state)
    await settle()
    expect(h.calls).toEqual([{}, { enabled: false, ifUnset: true }])
    expect(h.settings.enabled).toBe(true)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
  })

  it("hands a display hidden by an older version to the server once", async () => {
    const h = host({ hidden: true })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    expect(h.calls).toEqual([{}, { enabled: false, ifUnset: true }])
    expect(h.settings.enabled).toBe(true)
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    h.command("cursor.usage.toggle").run()
    await settle()
    expect(h.calls).toEqual([{}, { enabled: false, ifUnset: true }, { enabled: true }])
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
  })

  it("keeps the older hide pending when the handoff fails, retries next start, and lets the user turn usage back on", async () => {
    let fail = true
    const first = host({
      hidden: true,
      setEnabled: async (enabled) => {
        if (fail) throw { message: "read-only cache" }
        return enabled ? state : { snapshot: null, disabled: true }
      },
    })
    cleanup = plugin.setup(first.ctx as never)
    await settle()
    expect(first.calls).toEqual([{}, { enabled: false, ifUnset: true }])
    expect(first.settings.enabled).toBe(false)
    expect(text(first.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
    expect(text(first.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("")
    expect(first.command("cursor.usage.toggle").title).toBe("Show Cursor usage")

    // Next TUI start retries the handoff because settings still record enabled: false.
    cleanup()
    fail = false
    const second = host({ hidden: true })
    cleanup = plugin.setup(second.ctx as never)
    await settle()
    expect(second.calls).toEqual([{}, { enabled: false, ifUnset: true }])
    expect(second.settings.enabled).toBe(true)
    expect(text(second.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")

    // Explicitly toggling usage back on after a failed handoff also clears the older hide.
    cleanup()
    let calls = 0
    const third = host({
      hidden: true,
      setEnabled: async (enabled) => {
        if (++calls === 1) throw { message: "read-only cache" }
        return enabled ? state : { snapshot: null, disabled: true }
      },
    })
    cleanup = plugin.setup(third.ctx as never)
    await settle()
    expect(third.settings.enabled).toBe(false)
    third.command("cursor.usage.toggle").run()
    await settle()
    expect(third.calls).toEqual([{}, { enabled: false, ifUnset: true }, { enabled: true }])
    expect(third.settings.enabled).toBe(true)
    expect(text(third.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
  })

  it("keeps an older version's hidden setting until the server saved it, asking once per start", async () => {
    let refuse: (() => void) | undefined
    const h = host({
      hidden: true,
      setEnabled: () => new Promise((_resolve, reject) => { refuse = () => reject({ message: "read-only cache" }) }),
    })
    const stillHidden = () => {
      expect(h.calls).toEqual([{}, { enabled: false, ifUnset: true }])
      expect(h.settings.enabled).toBe(false)
      expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toBe("")
      expect(text(h.slots.get("prompt.footer.status")!({ sessionID: "s" }))).toBe("")
      expect(h.command("cursor.usage.toggle").title).toBe("Show Cursor usage")
    }
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    stillHidden()
    refuse!()
    await settle()
    stillHidden()
    // One request per start, whatever the server reports next.
    h.changed(state)
    await settle()
    stillHidden()
  })

  it("takes a switch another client turned off for the older setting's hand-over", async () => {
    const h = host({ hidden: true, setEnabled: () => Promise.reject({ message: "read-only cache" }) })
    cleanup = plugin.setup(h.ctx as never)
    await settle()
    h.changed({ snapshot: null, disabled: true })
    await settle()
    expect(h.settings.enabled).toBe(true)
    h.changed(state)
    expect(h.calls).toEqual([{}, { enabled: false, ifUnset: true }])
    expect(text(h.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
  })

  it("shows usage on request although neither the server nor the settings file can save it", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const failure = new Error("read-only state")
      const h = host({
        hidden: true,
        setEnabled: () => Promise.reject({ message: "read-only cache" }),
        save: () => Promise.reject(failure),
      })
      cleanup = plugin.setup(h.ctx as never)
      await settle()
      h.command("cursor.usage.toggle").run()
      await settle()
      expect(h.calls).toEqual([{}, { enabled: false, ifUnset: true }, { enabled: true }])
      expect(h.command("cursor.usage.toggle").title).toBe("Hide Cursor usage")
      const sidebar = text(h.slots.get("sidebar.content")!({ sessionID: "s" }))
      expect(sidebar).toContain("Total 75% left")
      expect(sidebar).toContain("Last update failed")
      expect(error).toHaveBeenCalledWith("Failed to persist Cursor usage display state", failure)
      h.changed(state)
      expect(h.calls).toHaveLength(3)
    } finally {
      error.mockRestore()
    }
  })

  it("ignores the hand-over's answer once the user turned usage back on", async () => {
    const answers: ((value: unknown) => void)[] = []
    const failures: ((error: unknown) => void)[] = []
    for (const late of ["answer", "failure"]) {
      answers.length = failures.length = 0
      const h = host({
        hidden: true,
        setEnabled: () => new Promise((resolve, reject) => { answers.push(resolve); failures.push(reject) }),
      })
      cleanup?.()
      cleanup = plugin.setup(h.ctx as never)
      await settle()
      h.command("cursor.usage.toggle").run()
      await settle()
      expect(h.calls).toEqual([{}, { enabled: false, ifUnset: true }, { enabled: true }])
      answers[1]!(state)
      await settle()
      if (late === "answer") answers[0]!({ snapshot: null, disabled: true })
      else failures[0]!({ message: "read-only cache" })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const sidebar = text(h.slots.get("sidebar.content")!({ sessionID: "s" }))
      expect(sidebar).toContain("Total 75% left")
      expect(sidebar).not.toContain("Last update failed")
      expect(h.settings.enabled).toBe(true)
    }
  })

  it("preserves a server-saved show on restart when the TUI settings file could not be updated", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      let savedChoice: boolean | undefined
      const serverToggle = async (enabled: boolean, ifUnset?: boolean) => {
        if (!ifUnset || savedChoice === undefined) savedChoice = enabled
        return savedChoice ? state : { snapshot: null, disabled: true }
      }
      const serverGet = async () => (savedChoice === false ? { snapshot: null, disabled: true } : state)

      // Start 1: server saves the hand-over hide, settings write fails, then user turns usage back on.
      const first = host({ hidden: true, get: serverGet, setEnabled: serverToggle, save: () => Promise.reject(new Error("read-only")) })
      cleanup = plugin.setup(first.ctx as never)
      await settle()
      expect(savedChoice).toBe(false)
      expect(first.settings.enabled).toBe(false)
      first.command("cursor.usage.toggle").run()
      await settle()
      expect(savedChoice).toBe(true)
      expect(text(first.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")

      // Start 2: TUI still reads enabled: false from disk, sends ifUnset: true, and follows the server's saved show.
      cleanup()
      const second = host({ hidden: true, get: serverGet, setEnabled: serverToggle, save: () => Promise.reject(new Error("read-only")) })
      cleanup = plugin.setup(second.ctx as never)
      await settle()
      expect(savedChoice).toBe(true)
      expect(second.calls).toEqual([{}, { enabled: false, ifUnset: true }])
      expect(text(second.slots.get("sidebar.content")!({ sessionID: "s" }))).toContain("Total 75% left")
      expect(second.command("cursor.usage.toggle").title).toBe("Hide Cursor usage")
    } finally {
      error.mockRestore()
    }
  })
})
