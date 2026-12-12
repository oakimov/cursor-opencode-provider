/** Fetches a Cursor usage snapshot from Cursor's DashboardService (see `usage-limits.ts`). */

import { unaryDashboard, type DashboardUsageMethod } from "./transport/connect.js"
import {
  normalizeCursorUsage,
  spendWindowStart,
  summarizeUsageEvents,
  USAGE_SPEND_DAYS,
  type CursorUsageSnapshot,
  type UsageEvent,
  type UsageSpend,
} from "./usage-limits.js"

export interface FetchCursorUsageOptions {
  readonly apiBaseURL?: string
  readonly timeoutMs?: number
  readonly now?: () => number
}

/** CodexBar's page size for Cursor's usage events. */
const EVENTS_PAGE_SIZE = 1_000
/** A paging bug must not loop for ever: 50 000 events in the window. */
const EVENTS_MAX_PAGES = 50
/** One page carries up to a thousand events; the default unary deadline is for small answers. */
const EVENTS_TIMEOUT_MS = 30_000

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/**
 * Every usage event of the window, or `undefined` when the pages do not add up
 * to Cursor's own count. The window's end is fixed before the first page, so
 * events arriving meanwhile cannot shift rows between pages; a row repeated at
 * a page boundary is recognised by its `usageEventId`.
 */
async function fetchUsageEvents(
  call: (body: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>,
  since: number,
  until: number,
): Promise<UsageEvent[] | undefined> {
  const events = new Map<string, UsageEvent>()
  const anonymous: UsageEvent[] = []
  let expected: number | undefined
  for (let page = 1; page <= EVENTS_MAX_PAGES; page++) {
    const response = await call({
      startDate: String(since),
      endDate: String(until),
      page,
      pageSize: EVENTS_PAGE_SIZE,
    })
    const rows = response.usageEventsDisplay ?? response.usage_events_display ?? []
    if (!Array.isArray(rows)) return undefined
    const count = Number(response.totalUsageEventsCount ?? response.total_usage_events_count ?? 0)
    if (!Number.isInteger(count) || count < 0 || (expected !== undefined && count !== expected)) return undefined
    expected = count
    for (const row of rows) {
      const event = record(row)
      if (!event) return undefined
      const id = event.usageEventId ?? event.usage_event_id
      if (typeof id === "string" && id !== "") events.set(id, event)
      else anonymous.push(event)
    }
    if (rows.length < EVENTS_PAGE_SIZE) {
      const all = [...events.values(), ...anonymous]
      return all.length === expected ? all : undefined
    }
  }
  return undefined
}

async function fetchUsageSpend(
  call: (body: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>,
  now: number,
): Promise<UsageSpend | undefined> {
  const since = spendWindowStart(now)
  const events = await fetchUsageEvents(call, since, now)
  return events && summarizeUsageEvents(events, since, now, USAGE_SPEND_DAYS)
}

/**
 * Reads the three calls in parallel. The usage call decides success; a failed
 * plan call drops only the plan fields, and failed or incomplete events only
 * the spend. When the usage call fails, the others are cancelled and settled
 * before the failure is reported, so no event page is requested after it.
 */
export async function fetchCursorUsage(
  token: string,
  options: FetchCursorUsageOptions = {},
): Promise<CursorUsageSnapshot> {
  const now = (options.now ?? Date.now)()
  const siblings = new AbortController()
  const call = (method: DashboardUsageMethod, body?: Readonly<Record<string, unknown>>, timeoutMs = options.timeoutMs) =>
    unaryDashboard(method, token, {
      ...(options.apiBaseURL ? { apiBaseURL: options.apiBaseURL } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      signal: siblings.signal,
    }, body)
  const pending = call("GetCurrentPeriodUsage")
  const planned = call("GetPlanInfo").catch(() => undefined)
  const spent = fetchUsageSpend((body) => call("GetFilteredUsageEvents", body, options.timeoutMs ?? EVENTS_TIMEOUT_MS), now)
    .catch(() => undefined)
  let usage: Record<string, unknown>
  try {
    usage = await pending
  } catch (error) {
    // Nothing uses the plan or the events without the usage.
    siblings.abort()
    await Promise.all([planned, spent])
    throw error
  }
  const [planInfo, spend] = await Promise.all([planned, spent])
  const snapshot = normalizeCursorUsage(usage, planInfo, now)
  return spend ? { ...snapshot, spend } : snapshot
}
