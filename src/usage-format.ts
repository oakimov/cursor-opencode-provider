/**
 * CodexBar-style text for a usage state, for any client: one card per lane
 * (`Total 55% left` · `Resets in 5d 2h`, a bar, the pace, and on a monthly
 * window the daily share that lasts until the reset), as CodexBar's menu card
 * and terminal cards lay it out, then CodexBar's Cursor cost grid. Numbers use the runtime default locale, as
 * OpenCode formats its own counts; money uses the USD format of OpenCode's
 * Context sidebar.
 */

import { localDay, usagePace, type CursorUsageSnapshot, type UsageLane, type UsageSpend } from "./usage-limits.js"
import type { UsageState } from "./usage-cache.js"

export type UsageTone = "normal" | "muted" | "warning" | "danger"

export interface UsageLine {
  readonly text: string
  readonly tone: UsageTone
}

export interface UsageCard {
  /** `Total 55% left`. */
  readonly title: string
  /** `Resets in 5d 2h`, when the reset is known. */
  readonly reset?: string
  /** 0–100, for the bar. */
  readonly leftPercent: number
  readonly tone: UsageTone
  /** Pace and daily share, CodexBar's two detail lines. */
  readonly details: readonly UsageLine[]
}

/** One cell of CodexBar's cost grid: a muted label over its value. */
export interface UsageMetric {
  readonly label: string
  readonly value: string
  /** CodexBar sets amounts of money in bold. */
  readonly emphasis: boolean
}

/** Number formatters for hosts without `Intl` (such as OpenCode Desktop's Psychoscript VM). */
export interface UsageNumberFormat {
  readonly money: (value: number) => string
  readonly compact: (value: number) => string
  readonly percent: (value: number) => string
}

export interface UsageView {
  readonly cards: readonly UsageCard[]
  /** CodexBar's cost grid, two cells to a row: metered, today, the window's cost, tokens and requests. */
  readonly metrics: readonly UsageMetric[]
  /** Extra usage, failures, or why there is nothing to show. */
  readonly lines: readonly UsageLine[]
  /** The plan name, for the section title. */
  readonly plan?: string
  /** `Cursor 55% · 3P 47% · Total 55%`, for a collapsed section. */
  readonly summary?: string
}

const LOW_LEFT_PERCENT = 10
const DAY_MS = 24 * 60 * 60 * 1000

let intlMoney: Intl.NumberFormat | undefined
let intlCompact: Intl.NumberFormat | undefined

function formatMoneyFallback(value: number): string {
  const sign = value < 0 ? "-" : ""
  const abs = Math.abs(value).toFixed(2)
  const [whole, frac] = abs.split(".")
  return `${sign}$${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac}`
}

function formatCompactFallback(value: number): string {
  const abs = Math.abs(value)
  const units: readonly (readonly [number, string])[] = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ]
  for (const [threshold, suffix] of units) {
    if (abs >= threshold) {
      const scaled = (value / threshold).toFixed(1).replace(/\.0$/, "")
      return `${scaled}${suffix}`
    }
  }
  return String(Math.round(value))
}

function defaultNumberFormat(): UsageNumberFormat {
  if (typeof Intl !== "undefined" && typeof Intl.NumberFormat === "function") {
    intlMoney ??= new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
    intlCompact ??= new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 })
    return {
      money: (value) => intlMoney!.format(value),
      compact: (value) => intlCompact!.format(value),
      percent: (value) => value.toLocaleString(undefined, { maximumFractionDigits: 2 }),
    }
  }
  return {
    money: formatMoneyFallback,
    compact: formatCompactFallback,
    percent: (value) => String(Math.round(value * 100) / 100),
  }
}

/** CodexBar's compact countdown: `5d 2h`, `3h 20m`, `45m`. */
export function formatCountdown(ms: number): string {
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

/** `Resets in 5d 2h`, or `Resetting` once the time has passed. */
export function formatResetIn(at: number, now: number): string {
  return at > now ? `Resets in ${formatCountdown(at - now)}` : "Resetting"
}

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * CodexBar's daily target: what is left, spread over the calendar days until
 * the reset, today included; a reset at midnight starts the next allowance.
 */
export function dailyShare(leftPercent: number, resetsAt: number | undefined, now: number): number | undefined {
  if (resetsAt === undefined || resetsAt <= now || leftPercent < 0) return undefined
  const resetDay = startOfDay(resetsAt)
  const days = Math.round((resetDay - startOfDay(now)) / DAY_MS)
  return leftPercent / Math.max(1, days + (resetsAt > resetDay ? 1 : 0))
}

function left(lane: UsageLane): number {
  return Math.round(100 - lane.usedPercent)
}

function laneLabel(lane: UsageLane, snapshot: CursorUsageSnapshot): string {
  return lane.id === "total" && lane.label === "Total" && snapshot.period === "weekly" ? "Weekly" : lane.label
}

function laneTone(leftPercent: number): UsageTone {
  if (leftPercent <= 0) return "danger"
  return leftPercent <= LOW_LEFT_PERCENT ? "warning" : "normal"
}

function paceLine(snapshot: CursorUsageSnapshot, lane: UsageLane, now: number): UsageLine | undefined {
  const pace = usagePace(lane.usedPercent, snapshot.windowStart, snapshot.resetsAt, now)
  if (!pace) return undefined
  const delta = Math.round(Math.abs(pace.deltaPercent))
  const stage = pace.stage === "onPace" || delta === 0
    ? "On pace"
    : `${delta}% in ${pace.stage === "deficit" ? "deficit" : "reserve"}`
  const outlook = pace.lastsUntilReset
    ? "Lasts until reset"
    : pace.runsOutInMs === undefined || pace.runsOutInMs <= 0
      ? "Runs out now"
      : `Runs out in ${formatCountdown(pace.runsOutInMs)}`
  return { text: `${stage} · ${outlook}`, tone: pace.lastsUntilReset ? "muted" : "warning" }
}

function card(
  snapshot: CursorUsageSnapshot,
  lane: UsageLane,
  now: number,
  format: UsageNumberFormat,
): UsageCard {
  const leftPercent = left(lane)
  const details: UsageLine[] = []
  const pace = paceLine(snapshot, lane, now)
  if (pace) details.push(pace)
  // CodexBar shows the daily share on monthly windows only.
  const share = snapshot.period === "monthly" ? dailyShare(100 - lane.usedPercent, snapshot.resetsAt, now) : undefined
  if (share !== undefined && leftPercent > 0) {
    details.push({ text: `≈ ${format.percent(share)}% / day to last until reset`, tone: "muted" })
  }
  return {
    title: `${laneLabel(lane, snapshot)} ${leftPercent}% left`,
    ...(snapshot.resetsAt === undefined ? {} : { reset: formatResetIn(snapshot.resetsAt, now) }),
    leftPercent: Math.min(100, Math.max(0, 100 - lane.usedPercent)),
    tone: laneTone(leftPercent),
    details,
  }
}

/**
 * Short lane names for one line: Cursor's own models, and third-party (API)
 * models as `3P`; the total keeps its card's name (`Total`, `Weekly`, or
 * `Team` for a team's pooled allowance).
 */
const SHORT_LABEL: Record<Exclude<UsageLane["id"], "total">, string> = { cursor: "Cursor", thirdParty: "3P" }

function laneSummary(snapshot: CursorUsageSnapshot): string | undefined {
  if (snapshot.lanes.length === 0) return undefined
  return snapshot.lanes
    .map((lane) => `${lane.id === "total" ? laneLabel(lane, snapshot) : SHORT_LABEL[lane.id]} ${left(lane)}%`)
    .join(" · ")
}

/** CodexBar's Cursor cost KPIs; today's cost only while the snapshot is from today. */
function spendMetrics(
  spend: UsageSpend | undefined,
  now: number,
  format: UsageNumberFormat,
): UsageMetric[] {
  if (!spend) return []
  const amount = (usd: number | undefined) => usd === undefined ? "—" : format.money(usd)
  const window = `Last ${spend.days} days`
  return [
    ...(spend.meteredUsd === undefined ? [] : [{ label: "Cursor-metered", value: format.money(spend.meteredUsd), emphasis: true }]),
    { label: "Today", value: amount(spend.today.day === localDay(now) ? spend.today.costUsd : undefined), emphasis: true },
    { label: `${window} Cost`, value: amount(spend.costUsd), emphasis: true },
    { label: `${window} tokens`, value: format.compact(spend.tokens), emphasis: false },
    { label: "Requests", value: format.compact(spend.requests), emphasis: false },
  ]
}

/** The sidebar section's content, without its title. */
export function usageView(
  state: UsageState,
  now = Date.now(),
  format: UsageNumberFormat = defaultNumberFormat(),
): UsageView {
  const snapshot = state.snapshot
  if (!snapshot) {
    if (!state.error) return { cards: [], metrics: [], lines: [{ text: "Loading usage…", tone: "muted" }] }
    const retry = state.retryAt === undefined || state.retryAt <= now ? "" : ` · retry in ${formatCountdown(state.retryAt - now)}`
    return { cards: [], metrics: [], lines: [{ text: `Usage unavailable: ${state.error}${retry}`, tone: "warning" }] }
  }
  const lines: UsageLine[] = []
  if (snapshot.lanes.length === 0) lines.push({ text: "No plan usage reported", tone: "muted" })
  if (snapshot.extra) {
    const limit = snapshot.extra.limitUsd === undefined ? "" : ` / ${format.money(snapshot.extra.limitUsd)}`
    const reached = snapshot.extra.limitUsd !== undefined && snapshot.extra.usedUsd >= snapshot.extra.limitUsd
    lines.push({
      text: `Extra usage${snapshot.extra.pooled ? " (team)" : ""}: ${format.money(snapshot.extra.usedUsd)}${limit}`,
      tone: reached ? "danger" : "normal",
    })
  }
  if (state.error) {
    const retry = state.retryAt === undefined || state.retryAt <= now ? "" : `; retrying in ${formatCountdown(state.retryAt - now)}`
    lines.push({ text: `Last update failed${retry}`, tone: "warning" })
  }
  // The split lanes first; the total closes the section.
  const ordered = [...snapshot.lanes.filter((lane) => lane.id !== "total"), ...snapshot.lanes.filter((lane) => lane.id === "total")]
  const summary = laneSummary({ ...snapshot, lanes: ordered })
  return {
    cards: ordered.map((lane) => card(snapshot, lane, now, format)),
    metrics: spendMetrics(snapshot.spend, now, format),
    lines,
    ...(snapshot.plan ? { plan: snapshot.plan.name } : {}),
    ...(summary ? { summary } : {}),
  }
}

/**
 * The TUI footer's and the desktop pill's line: the Cursor and third-party
 * lanes' left percentages, short enough not to be cut off; the reset is on
 * each card. Total stays in the cards; a plan reporting only a total shows it here.
 */
export function usageStatusLine(state: UsageState): UsageLine | undefined {
  const snapshot = state.snapshot
  if (!snapshot || snapshot.lanes.length === 0) return undefined
  const split = snapshot.lanes.filter((lane) => lane.id !== "total")
  const lanes = split.length > 0 ? split : snapshot.lanes
  const lowest = Math.min(...lanes.map(left))
  return {
    text: `${laneSummary({ ...snapshot, lanes })} left`,
    tone: laneTone(lowest) === "normal" ? "muted" : laneTone(lowest),
  }
}
