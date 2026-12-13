import os from "node:os"
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks"

export type HealthSample = {
  window_closed_at_ms: string
  event_loop_delay_p99_ms: number
  event_loop_delay_max_ms: number
  host_cpu_busy_ratio: number
  load_avg_1m: number
  cpu_count: number
  memory_used_ratio: number
  inflight_requests: number
  process_uptime_ms: string
}

export function createHealthSampler(inflight: () => number): {
  sample: () => HealthSample
  stop: () => void
} {
  const delay: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  const started = Date.now()
  let lastCpu = process.cpuUsage()
  let lastAt = started

  return {
    sample(): HealthSample {
      const now = Date.now()
      const cpu = process.cpuUsage()
      const elapsed = Math.max(1, now - lastAt)
      const usedMicros = (cpu.user - lastCpu.user) + (cpu.system - lastCpu.system)
      lastCpu = cpu
      lastAt = now
      const cores = Math.max(1, os.cpus().length)
      const busy = Math.min(1, usedMicros / (elapsed * 1000 * cores))
      const total = os.totalmem()
      const free = os.freemem()
      const p99 = Number.isFinite(delay.percentile(99)) ? delay.percentile(99) / 1e6 : 0
      const max = Number.isFinite(delay.max) ? delay.max / 1e6 : 0
      delay.reset()
      return {
        window_closed_at_ms: String(now),
        event_loop_delay_p99_ms: p99,
        event_loop_delay_max_ms: max,
        host_cpu_busy_ratio: busy,
        load_avg_1m: os.loadavg()[0] ?? 0,
        cpu_count: cores,
        memory_used_ratio: total > 0 ? (total - free) / total : 0,
        inflight_requests: inflight(),
        process_uptime_ms: String(Math.round(process.uptime() * 1000)),
      }
    },
    stop() {
      delay.disable()
    },
  }
}
