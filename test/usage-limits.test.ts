import { describe, expect, it } from "bun:test"
import { CursorAuthError } from "../src/errors.js"
import { resetClientVersionCache } from "../src/protocol/client-version.js"
import { unaryDashboard } from "../src/transport/connect.js"
import { fetchCursorUsage } from "../src/usage-fetch.js"
import { dailyShare, formatCountdown, formatResetIn, usageStatusLine, usageView } from "../src/usage-format.js"
import {
  normalizeCursorUsage,
  parseCursorUsageSnapshot,
  spendWindowStart,
  summarizeUsageEvents,
  usagePace,
  USAGE_SNAPSHOT_VERSION,
  type CursorUsageSnapshot,
  type UsageSpend,
} from "../src/usage-limits.js"
import { useTempHostCache } from "./host-cache.js"

useTempHostCache()

const DAY = 24 * 60 * 60 * 1000
const START = Date.UTC(2026, 11, 1)
const END = START + 30 * DAY
const NOW = START + 15 * DAY
/** Spend is counted in local calendar days. */
const LOCAL_NOW = new Date(2026, 11, 16, 15, 0).getTime()
const compact = (value: number) => new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value)

/** `UsageEventDisplay` rows as the live `GetFilteredUsageEvents` answer serializes them. */
function usageEvent(at: number, chargedCents: number | undefined, tokenUsage?: Record<string, number>, id?: string) {
  return {
    timestamp: String(at),
    model: "default",
    kind: "USAGE_EVENT_KIND_INCLUDED_IN_ULTRA",
    isTokenBasedCall: tokenUsage !== undefined,
    ...(chargedCents === undefined ? {} : { chargedCents }),
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(id ? { usageEventId: id } : {}),
  }
}

/** Connect JSON as Cursor IDE's DashboardService fields serialize it (int64 as strings, cents). */
const legacyUsage = {
  billingCycleStart: String(START),
  billingCycleEnd: String(END),
  planUsage: {
    totalSpend: 1200,
    includedSpend: 1200,
    bonusSpend: 0,
    remaining: 800,
    limit: 2000,
    autoSpend: 300,
    autoLimit: 1000,
    apiSpend: 900,
    apiLimit: 1000,
  },
  spendLimitUsage: { totalSpend: 0, individualUsed: 250, individualLimit: 1000, individualRemaining: 750, limitType: "user" },
  enabled: true,
  displayMessage: "You've used 60% of your included usage",
}

const proPlan = {
  planInfo: {
    planName: "Pro",
    includedAmountCents: 2000,
    price: "$20/mo",
    includedUsagePeriod: "INCLUDED_USAGE_PERIOD_MONTHLY",
  },
}

function snapshot(overrides: Partial<CursorUsageSnapshot> = {}): CursorUsageSnapshot {
  return {
    version: USAGE_SNAPSHOT_VERSION,
    fetchedAt: NOW,
    period: "monthly",
    windowStart: START,
    resetsAt: END,
    lanes: [
      { id: "total", label: "Total", usedPercent: 60, spentUsd: 12, limitUsd: 20 },
      { id: "cursor", label: "Cursor", usedPercent: 30, spentUsd: 3, limitUsd: 10 },
      { id: "thirdParty", label: "Third Party", usedPercent: 90, spentUsd: 9, limitUsd: 10 },
    ],
    ...overrides,
  }
}

describe("normalizeCursorUsage", () => {
  it("maps the IDE's total, Auto and API buckets to lanes with the billing cycle", () => {
    const result = normalizeCursorUsage(legacyUsage, proPlan, NOW)
    expect(result).toEqual({
      version: USAGE_SNAPSHOT_VERSION,
      fetchedAt: NOW,
      period: "monthly",
      windowStart: START,
      resetsAt: END,
      lanes: [
        { id: "total", label: "Total", usedPercent: 60, spentUsd: 12, limitUsd: 20 },
        { id: "cursor", label: "Cursor", usedPercent: 30, spentUsd: 3, limitUsd: 10 },
        { id: "thirdParty", label: "Third Party", usedPercent: 90, spentUsd: 9, limitUsd: 10 },
      ],
      extra: { usedUsd: 2.5, limitUsd: 10, pooled: false },
      plan: { name: "Pro", price: "$20/mo", includedUsd: 20 },
      message: "You've used 60% of your included usage",
    })
  })

  it("reads proto field names too", () => {
    const result = normalizeCursorUsage({
      billing_cycle_start: START,
      billing_cycle_end: END,
      plan_usage: { included_spend: 500, limit: 1000 },
    }, { plan_info: { plan_name: "Pro" } }, NOW)
    expect(result.lanes).toEqual([{ id: "total", label: "Total", usedPercent: 50, spentUsd: 5, limitUsd: 10 }])
    expect(result.plan).toEqual({ name: "Pro" })
  })

  it("resets a weekly plan at its included-usage reset and counts the week before it", () => {
    const reset = NOW + 2 * DAY
    const result = normalizeCursorUsage(
      { billingCycleStart: String(START), billingCycleEnd: String(END), planUsage: { totalPercentUsed: 42.5 } },
      { planInfo: { planName: "Ultra", includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY", includedUsageResetsAt: String(reset) } },
      NOW,
    )
    expect(result.period).toBe("weekly")
    expect(result.resetsAt).toBe(reset)
    expect(result.windowStart).toBe(reset - 7 * DAY)
    expect(result.lanes).toEqual([{ id: "total", label: "Total", usedPercent: 42.5, spentUsd: 0 }])
  })

  it("keeps the usage without a plan response and takes the cycle end from the plan when usage lacks it", () => {
    expect(normalizeCursorUsage({ planUsage: { includedSpend: 100, limit: 400 } }, undefined, NOW)).toEqual({
      version: USAGE_SNAPSHOT_VERSION,
      fetchedAt: NOW,
      period: "monthly",
      lanes: [{ id: "total", label: "Total", usedPercent: 25, spentUsd: 1, limitUsd: 4 }],
    })
    const fromPlan = normalizeCursorUsage({ planUsage: {} }, { planInfo: { billingCycleEnd: String(END) } }, NOW)
    expect(fromPlan.resetsAt).toBe(END)
    expect(fromPlan.lanes).toEqual([])
  })

  it("takes Cursor's total percent and Auto message over a used-up included spend, as a live account reports", () => {
    // Shape of a live GetCurrentPeriodUsage answer: included spend stopped at the limit, bonus usage continues.
    const result = normalizeCursorUsage({
      billingCycleStart: String(START),
      billingCycleEnd: String(END),
      planUsage: {
        totalSpend: 140662,
        includedSpend: 40000,
        bonusSpend: 100662,
        limit: 40000,
        remainingBonus: false,
        autoPercentUsed: 44.66,
        apiPercentUsed: 53.456,
        totalPercentUsed: 45.01184,
      },
      spendLimitUsage: { limitType: "user" },
      enabled: true,
      displayMessage: "You've hit your usage limit",
      autoModelSelectedDisplayMessage: "You've used 45% of your included total usage",
      namedModelSelectedDisplayMessage: "You've used 53% of your included API usage",
    }, { planInfo: { planName: "Ultra", price: "$200/mo", includedUsagePeriod: "INCLUDED_USAGE_PERIOD_MONTHLY" } }, NOW)
    expect(result.lanes).toEqual([
      { id: "total", label: "Total", usedPercent: 45.01184, spentUsd: 400, limitUsd: 400 },
      { id: "cursor", label: "Cursor", usedPercent: 44.66 },
      { id: "thirdParty", label: "Third Party", usedPercent: 53.456 },
    ])
    expect(result.message).toBe("You've used 45% of your included total usage")
    expect(result.extra).toBeUndefined()
  })

  it("shows Cursor's message only while Cursor enables it, and clamps percentages", () => {
    const result = normalizeCursorUsage(
      { ...legacyUsage, enabled: false, planUsage: { includedSpend: 3000, limit: 2000, autoPercentUsed: -5 } },
      undefined,
      NOW,
    )
    expect(result.message).toBeUndefined()
    expect(result.lanes.map((lane) => lane.usedPercent)).toEqual([100, 0])
  })

  it("uses the pooled team budget only without a personal cap, and omits an unused uncapped one", () => {
    const pooled = normalizeCursorUsage(
      { planUsage: {}, spendLimitUsage: { pooledLimit: 50000, pooledUsed: 1234, individualUsed: 0 } },
      undefined,
      NOW,
    )
    expect(pooled.extra).toEqual({ usedUsd: 12.34, limitUsd: 500, pooled: true })
    const none = normalizeCursorUsage({ planUsage: {}, spendLimitUsage: { individualUsed: 0 } }, undefined, NOW)
    expect(none.extra).toBeUndefined()
    const uncapped = normalizeCursorUsage({ planUsage: {}, spendLimitUsage: { individualUsed: 100 } }, undefined, NOW)
    expect(uncapped.extra).toEqual({ usedUsd: 1, pooled: false })
  })
})

describe("usagePace", () => {
  it("compares used against elapsed time in the window", () => {
    expect(usagePace(50, START, END, NOW)).toEqual({
      expectedPercent: 50,
      deltaPercent: 0,
      stage: "onPace",
      lastsUntilReset: true,
    })
    const deficit = usagePace(75, START, END, NOW)!
    expect(deficit.stage).toBe("deficit")
    expect(deficit.deltaPercent).toBe(25)
    expect(deficit.lastsUntilReset).toBe(false)
    // 75% in 15 days runs out after 5 more days.
    expect(deficit.runsOutInMs).toBeCloseTo(5 * DAY, -3)
    expect(usagePace(20, START, END, NOW)).toMatchObject({ stage: "reserve", lastsUntilReset: true })
  })

  it("reports a used-up lane and nothing outside a known window", () => {
    expect(usagePace(100, START, END, NOW)).toMatchObject({ lastsUntilReset: false, runsOutInMs: 0 })
    expect(usagePace(0, START, END, NOW)).toMatchObject({ lastsUntilReset: true })
    expect(usagePace(50, undefined, END, NOW)).toBeUndefined()
    expect(usagePace(50, START, START, NOW)).toBeUndefined()
    expect(usagePace(50, START, END, END)).toBeUndefined()
    expect(usagePace(50, START, END, START - 1)).toBeUndefined()
  })
})

describe("parseCursorUsageSnapshot", () => {
  it("accepts only this version with valid lanes", () => {
    const value = snapshot()
    expect(parseCursorUsageSnapshot(JSON.parse(JSON.stringify(value)))).toEqual(value)
    expect(parseCursorUsageSnapshot({ ...value, version: 2 })).toBeUndefined()
    expect(parseCursorUsageSnapshot({ ...value, fetchedAt: "now" })).toBeUndefined()
    expect(parseCursorUsageSnapshot({ ...value, period: "daily" })).toBeUndefined()
    expect(parseCursorUsageSnapshot({ ...value, lanes: {} })).toBeUndefined()
    expect(parseCursorUsageSnapshot({ ...value, lanes: [{ id: "x", label: "X", usedPercent: 1 }] })).toBeUndefined()
    expect(parseCursorUsageSnapshot(null)).toBeUndefined()
  })
})

describe("usage text", () => {
  it("counts down like CodexBar and spreads what is left over the days to the reset", () => {
    expect(formatCountdown(5 * DAY + 2 * 60 * 60 * 1000 + 59 * 60 * 1000)).toBe("5d 2h")
    expect(formatCountdown(3 * 60 * 60 * 1000 + 20 * 60 * 1000)).toBe("3h 20m")
    expect(formatCountdown(45 * 60 * 1000 + 59_000)).toBe("45m")
    expect(formatCountdown(-1)).toBe("0m")
    expect(formatResetIn(NOW + DAY, NOW)).toBe("Resets in 1d 0h")
    expect(formatResetIn(NOW, NOW)).toBe("Resetting")
    const saturday = new Date(2026, 11, 12, 17, 0).getTime()
    // Saturday through Thursday's 20:25 reset is six days, today included.
    expect(dailyShare(55, new Date(2026, 11, 17, 20, 25).getTime(), saturday)).toBeCloseTo(55 / 6)
    // A midnight reset leaves the reset day to the next allowance.
    expect(dailyShare(50, new Date(2026, 11, 17, 0, 0).getTime(), saturday)).toBeCloseTo(10)
    expect(dailyShare(50, new Date(2026, 11, 12, 18, 0).getTime(), saturday)).toBe(50)
    expect(dailyShare(50, saturday, saturday)).toBeUndefined()
    expect(dailyShare(50, undefined, saturday)).toBeUndefined()
  })

  it("renders one CodexBar card per lane, Total last, then extra usage", () => {
    const view = usageView({
      snapshot: snapshot({ extra: { usedUsd: 2.5, limitUsd: 10, pooled: false }, plan: { name: "Pro" }, message: "Heads up" }),
    }, NOW)
    expect(view.plan).toBe("Pro")
    expect(view.summary).toBe("Cursor 70% · 3P 10% · Total 40%")
    expect(view.cards.map((card) => [card.title, card.reset, card.leftPercent, card.tone])).toEqual([
      ["Cursor 70% left", "Resets in 15d 0h", 70, "normal"],
      ["Third Party 10% left", "Resets in 15d 0h", 10, "warning"],
      ["Total 40% left", "Resets in 15d 0h", 40, "normal"],
    ])
    const [cursor, thirdParty, total] = view.cards.map((card) => card.details.map((line) => line.text))
    expect(total![0]).toBe("10% in deficit · Runs out in 10d 0h")
    expect(total![1]).toMatch(/^≈ 2[.,]\d+% \/ day to last until reset$/)
    expect(cursor![0]).toBe("20% in reserve · Lasts until reset")
    expect(thirdParty![0]).toMatch(/^40% in deficit · Runs out in \dd \d+h$/)
    expect(view.cards[1]!.details[0]!.tone).toBe("warning")
    expect(view.lines).toEqual([{ text: "Extra usage: $2.50 / $10.00", tone: "normal" }])
  })

  it("labels a weekly total, a team budget, a used-up lane and a failed refresh", () => {
    const weekly = snapshot({
      period: "weekly",
      lanes: [{ id: "total", label: "Total", usedPercent: 100 }],
      extra: { usedUsd: 5, limitUsd: 5, pooled: true },
    })
    const view = usageView({ snapshot: weekly, error: "offline", retryAt: NOW + 25 * 60_000 }, NOW)
    expect(view.cards[0]).toMatchObject({ title: "Weekly 0% left", tone: "danger", leftPercent: 0 })
    // No daily share on a weekly window, nor once nothing is left.
    expect(view.cards[0]!.details.map((line) => line.text)).toEqual(["50% in deficit · Runs out now"])
    expect(view.lines).toEqual([
      { text: "Extra usage (team): $5.00 / $5.00", tone: "danger" },
      { text: "Last update failed; retrying in 25m", tone: "warning" },
    ])
    expect(view.summary).toBe("Weekly 0%")
  })

  it("says on pace and leaves out pace without a window", () => {
    const view = usageView({ snapshot: snapshot({ lanes: [{ id: "total", label: "Total", usedPercent: 49 }] }) }, NOW)
    expect(view.cards[0]!.details[0]!.text).toBe("On pace · Lasts until reset")
    const bare = usageView({ snapshot: snapshot({ windowStart: undefined, resetsAt: undefined }) }, NOW)
    expect(bare.cards[0]).not.toHaveProperty("reset")
    expect(bare.cards[0]!.details).toEqual([])
  })

  it("explains loading, missing usage and unavailability", () => {
    expect(usageView({ snapshot: null })).toEqual({ cards: [], metrics: [], lines: [{ text: "Loading usage…", tone: "muted" }] })
    expect(usageView({ snapshot: null, error: "no login" }).lines).toEqual([{ text: "Usage unavailable: no login", tone: "warning" }])
    expect(usageView({ snapshot: null, error: "down", retryAt: NOW + 90 * 60_000 }, NOW).lines[0]!.text)
      .toBe("Usage unavailable: down · retry in 1h 30m")
    const empty = usageView({ snapshot: snapshot({ lanes: [] }) }, NOW)
    expect(empty).toEqual({ cards: [], metrics: [], lines: [{ text: "No plan usage reported", tone: "muted" }] })
  })

  it("puts the Cursor and third-party lanes in the footer, without Total", () => {
    // Short enough not to be cut off: the reset is on each card.
    expect(usageStatusLine({ snapshot: snapshot() })).toEqual({
      text: "Cursor 70% · 3P 10% left",
      tone: "warning",
    })
    const totalOnly = usageStatusLine({ snapshot: snapshot({ lanes: [{ id: "total", label: "Total", usedPercent: 50 }] }) })
    expect(totalOnly).toEqual({ text: "Total 50% left", tone: "muted" })
    const weekly = usageStatusLine({
      snapshot: snapshot({ period: "weekly", lanes: [{ id: "total", label: "Total", usedPercent: 10 }] }),
    })
    expect(weekly).toEqual({ text: "Weekly 90% left", tone: "muted" })
    expect(usageStatusLine({ snapshot: null })).toBeUndefined()
    expect(usageStatusLine({ snapshot: snapshot({ lanes: [] }) })).toBeUndefined()
  })
})

describe("usage events", () => {
  const today = LOCAL_NOW - 60 * 60_000
  const yesterday = new Date(2026, 11, 15, 12, 0).getTime()

  it("starts CodexBar's window at local midnight six days back", () => {
    expect(spendWindowStart(LOCAL_NOW)).toBe(new Date(2026, 11, 10).getTime())
    expect(spendWindowStart(LOCAL_NOW, 1)).toBe(new Date(2026, 11, 16).getTime())
  })

  it("sums metered and token cost, tokens, requests and today's cost like CodexBar", () => {
    const since = spendWindowStart(LOCAL_NOW)
    const spend = summarizeUsageEvents([
      usageEvent(today, 10, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, totalCents: 10 }),
      usageEvent(yesterday, 5.5, { inputTokens: 10, cacheWriteTokens: 5, totalCents: 20 }),
      // Metered without tokens: counts toward the plan, not the token rows.
      usageEvent(yesterday, 0.5),
      // No timestamp: not an event of the window.
      { chargedCents: 1000, tokenUsage: { inputTokens: 1, totalCents: 1000 } },
    ], since, LOCAL_NOW)
    expect(spend).toEqual({
      days: 7,
      since,
      meteredUsd: expect.closeTo(0.16, 10),
      costUsd: expect.closeTo(0.3, 10),
      tokens: 1165,
      requests: 2,
      today: { day: "2026-12-16", costUsd: expect.closeTo(0.1, 10) },
    })
  })

  it("leaves out a sum with a missing or damaged amount rather than show part of it", () => {
    // Without `chargedCents` the metered total is unknown; an omitted `totalCents` is proto3's 0.
    const free = summarizeUsageEvents([
      usageEvent(today, undefined, { inputTokens: 5 }),
      usageEvent(yesterday, 2, { inputTokens: 5, totalCents: 2 }),
    ], 0, LOCAL_NOW)
    expect(free).not.toHaveProperty("meteredUsd")
    expect(free.costUsd).toBeCloseTo(0.02)
    expect(free.today).toEqual({ day: "2026-12-16", costUsd: 0 })
    expect(free.requests).toBe(2)
    const damaged = summarizeUsageEvents([
      usageEvent(today, 1, { inputTokens: 5, totalCents: -1 }),
      usageEvent(yesterday, 2, { inputTokens: 5, totalCents: 2 }),
    ], 0, LOCAL_NOW)
    expect(damaged.meteredUsd).toBeCloseTo(0.03)
    expect(damaged).not.toHaveProperty("costUsd")
    expect(damaged.today).toEqual({ day: "2026-12-16" })
    expect(summarizeUsageEvents([], 0, LOCAL_NOW)).toEqual({ days: 7, since: 0, costUsd: 0, tokens: 0, requests: 0, today: { day: "2026-12-16", costUsd: 0 } })
  })

  it("renders CodexBar's cost grid, with today's cost only while the snapshot is from today", () => {
    const spend: UsageSpend = {
      days: 7,
      since: spendWindowStart(LOCAL_NOW),
      meteredUsd: 338.33,
      costUsd: 338.48,
      tokens: 615_000_000,
      requests: 1_234,
      today: { day: "2026-12-16", costUsd: 70.28 },
    }
    const view = usageView({ snapshot: snapshot({ spend }) }, LOCAL_NOW)
    expect(view.metrics).toEqual([
      { label: "Cursor-metered", value: "$338.33", emphasis: true },
      { label: "Today", value: "$70.28", emphasis: true },
      { label: "Last 7 days Cost", value: "$338.48", emphasis: true },
      { label: "Last 7 days tokens", value: compact(615_000_000), emphasis: false },
      { label: "Requests", value: compact(1_234), emphasis: false },
    ])
    const { meteredUsd: _metered, costUsd: _cost, ...unpriced } = spend
    const nextDay = usageView({ snapshot: snapshot({ spend: unpriced }) }, LOCAL_NOW + DAY).metrics
    expect(nextDay.map((metric) => [metric.label, metric.value])).toEqual([
      ["Today", "—"],
      ["Last 7 days Cost", "—"],
      ["Last 7 days tokens", compact(615_000_000)],
      ["Requests", compact(1_234)],
    ])
    expect(usageView({ snapshot: snapshot() }, LOCAL_NOW).metrics).toEqual([])
  })

  it("drops a damaged spend from a cached snapshot and keeps the rest", () => {
    const value = snapshot({ spend: { days: 7, since: 0, tokens: 1, requests: 1, today: { day: "2026-12-16" } } })
    expect(parseCursorUsageSnapshot(value)).toEqual(value)
    const damaged = parseCursorUsageSnapshot({ ...value, spend: { ...value.spend, costUsd: "lots" } })
    expect(damaged).toEqual(snapshot())
    expect(parseCursorUsageSnapshot({ ...value, spend: { days: 7 } })).not.toHaveProperty("spend")
  })
})

describe("DashboardService fetch", () => {
  const BASE = "https://api2.cursor.sh"

  async function withFetch<T>(
    handler: (url: string, init: RequestInit) => Response | Promise<Response>,
    run: () => Promise<T>,
  ): Promise<T> {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init ?? {})) as typeof fetch
    try {
      return await run()
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  }

  function events(rows: readonly unknown[], total = rows.length) {
    return Response.json({ totalUsageEventsCount: total, usageEventsDisplay: rows })
  }

  function dashboard(eventsAnswer: (body: Record<string, unknown>) => Response) {
    return (url: string, init: RequestInit) => {
      if (url.endsWith("/GetPlanInfo")) return Response.json(proPlan)
      if (url.endsWith("/GetFilteredUsageEvents")) return eventsAnswer(JSON.parse(String(init.body)) as Record<string, unknown>)
      return Response.json(legacyUsage)
    }
  }

  it("posts Connect JSON requests to the three methods with the Bearer token", async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const answer = dashboard(() => events([usageEvent(NOW - 1_000, 12, { inputTokens: 10, totalCents: 12 }, "e1")]))
    const result = await withFetch((url, init) => {
      calls.push({ url, init })
      return answer(url, init)
    }, () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }))
    expect(calls.map((call) => call.url).sort()).toEqual([
      `${BASE}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
      `${BASE}/aiserver.v1.DashboardService/GetFilteredUsageEvents`,
      `${BASE}/aiserver.v1.DashboardService/GetPlanInfo`,
    ])
    for (const call of calls) {
      expect(call.init.method).toBe("POST")
      expect(call.init.body).toBe(call.url.endsWith("/GetFilteredUsageEvents")
        ? JSON.stringify({ startDate: String(spendWindowStart(NOW)), endDate: String(NOW), page: 1, pageSize: 1000 })
        : "{}")
      expect(new Headers(call.init.headers).get("authorization")).toBe("Bearer token-a")
      expect(new Headers(call.init.headers).get("content-type")).toBe("application/json")
    }
    expect(result.plan?.name).toBe("Pro")
    expect(result.lanes).toHaveLength(3)
    expect(result.spend).toMatchObject({ meteredUsd: 0.12, costUsd: 0.12, tokens: 10, requests: 1 })
  })

  it("pages the events and drops a row Cursor repeats at a page boundary", async () => {
    const rows = Array.from({ length: 1_001 }, (_, index) => usageEvent(NOW - index * 1_000, 1, { inputTokens: 1, totalCents: 1 }, `e${index}`))
    const pages: unknown[] = []
    const result = await withFetch(dashboard((body) => {
      pages.push(body.page)
      return body.page === 1 ? events(rows.slice(0, 1_000), 1_001) : events(rows.slice(999), 1_001)
    }), () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }))
    expect(pages).toEqual([1, 2])
    expect(result.spend).toMatchObject({ requests: 1_001, tokens: 1_001, meteredUsd: 10.01 })
  })

  it("counts events without an id one by one, and stops paging after 50 full pages", async () => {
    const anonymous = await withFetch(
      dashboard(() => events([1, 2].map((n) => usageEvent(NOW - n * 1_000, 1, { inputTokens: 1, totalCents: 1 })))),
      () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }),
    )
    expect(anonymous.spend).toMatchObject({ requests: 2, tokens: 2 })

    let pages = 0
    const endless = await withFetch(dashboard((body) => {
      pages++
      const page = Number(body.page)
      return events(Array.from({ length: 1_000 }, (_, index) => usageEvent(NOW - 1_000, 1, { inputTokens: 1, totalCents: 1 }, `p${page}-${index}`)), 60_000)
    }), () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }))
    expect(pages).toBe(50)
    expect(endless.spend).toBeUndefined()
    expect(endless.lanes).toHaveLength(3)
  })

  it("keeps the usage without spend when the events fail or do not add up", async () => {
    const short = await withFetch(
      dashboard(() => events([usageEvent(NOW - 1_000, 1, { inputTokens: 1, totalCents: 1 }, "e1")], 3)),
      () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }),
    )
    expect(short.spend).toBeUndefined()
    expect(short.lanes).toHaveLength(3)
    let page = 0
    const shifting = await withFetch(
      dashboard(() => events(Array.from({ length: 1_000 }, (_, index) => usageEvent(NOW - index, 1, undefined, `p${page}-${index}`)), 1_500 + ++page)),
      () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }),
    )
    expect(shifting.spend).toBeUndefined()
    const failed = await withFetch(
      dashboard(() => new Response("down", { status: 503 })),
      () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }),
    )
    expect(failed.spend).toBeUndefined()
    expect(failed.plan?.name).toBe("Pro")
    const malformed = await withFetch(
      dashboard(() => Response.json({ totalUsageEventsCount: 1, usageEventsDisplay: [42] })),
      () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }),
    )
    expect(malformed.spend).toBeUndefined()
  })

  it("keeps the usage when the plan call fails, and fails with the usage call", async () => {
    const withoutPlan = await withFetch(
      (url) => url.endsWith("/GetPlanInfo") ? new Response("down", { status: 503 }) : Response.json(url.endsWith("/GetFilteredUsageEvents") ? {} : legacyUsage),
      () => fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW }),
    )
    expect(withoutPlan.plan).toBeUndefined()
    expect(withoutPlan.lanes).toHaveLength(3)
    const rejected = await withFetch(
      () => new Response("no", { status: 401 }),
      () => fetchCursorUsage("token-a", { apiBaseURL: BASE }).then(() => undefined, (error: unknown) => error),
    )
    expect(rejected).toBeInstanceOf(CursorAuthError)
    expect((rejected as Error).message).not.toContain("token-a")
  })

  it("cancels and settles the plan and event calls before reporting a failed usage call", async () => {
    const requested: string[] = []
    let open = 0
    let failUsage!: () => void
    const usageAnswered = new Promise<void>((resolve) => { failUsage = resolve })
    const failure = await withFetch(async (url, init) => {
      requested.push(url.slice(url.lastIndexOf("/") + 1))
      if (url.endsWith("/GetCurrentPeriodUsage")) {
        await usageAnswered
        return new Response("no", { status: 401 })
      }
      // Like fetch: pending until answered, rejected once its signal aborts.
      open++
      try {
        return await new Promise<Response>((_, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })
        })
      } finally {
        open--
      }
    }, async () => {
      const result = fetchCursorUsage("token-a", { apiBaseURL: BASE, now: () => NOW })
        .then(() => undefined, (error: unknown) => error)
      for (let tries = 0; requested.length < 3 && tries < 500; tries++) await new Promise((resolve) => setTimeout(resolve, 1))
      expect(open).toBe(2)
      failUsage()
      const error = await result
      // Settled before the failure was reported.
      expect(open).toBe(0)
      return error
    })
    expect(failure).toBeInstanceOf(CursorAuthError)
    expect(requested.sort()).toEqual(["GetCurrentPeriodUsage", "GetFilteredUsageEvents", "GetPlanInfo"])
  })

  it("cancels a unary call when its caller aborts", async () => {
    const caller = new AbortController()
    const error = await withFetch((_url, init) => new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })
      caller.abort()
    }), () => unaryDashboard("GetPlanInfo", "token-a", { apiBaseURL: BASE, signal: caller.signal })
      .then(() => undefined, (cause: unknown) => cause))
    expect((error as Error).message).toBe("GetPlanInfo network request failed")
  })

  it("classifies malformed JSON as a protocol error", async () => {
    const error = await withFetch(
      () => new Response("not json", { status: 200 }),
      () => unaryDashboard("GetCurrentPeriodUsage", "token-a", { apiBaseURL: BASE }).then(() => undefined, (cause: unknown) => cause),
    )
    expect((error as Error).message).toContain("returned malformed JSON")
  })
})
