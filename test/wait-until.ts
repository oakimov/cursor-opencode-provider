/**
 * Wait for what the test expects, however long a busy machine takes. A fixed
 * wait instead passes or fails with the load of the machine, which files that
 * run in parallel raise. Both helpers fail at the line that called them, before
 * the runner's 20 s limit would end the test without saying what it waited for,
 * and keep working while a test fakes `setTimeout` or `Date`.
 *
 * Give a shorter limit only where being prompt is what the test checks.
 */

export const STUCK_AFTER_MS = 15_000

const { setTimeout: startTimer, clearTimeout: stopTimer } = globalThis

function stuckError(what: string, limitMs: number, helper: (...args: never[]) => unknown): Error {
  const error = new Error(`Still waiting after ${limitMs} ms for ${what}`)
  Error.captureStackTrace(error, helper)
  return error
}

/** Returns once `ready` holds. */
export async function waitUntil(ready: () => boolean | Promise<boolean>, limitMs = STUCK_AFTER_MS): Promise<void> {
  const stuck = stuckError(ready.toString().replace(/\s+/g, " "), limitMs, waitUntil)
  const started = performance.now()
  for (let pauseMs = 1; !(await ready()); pauseMs = Math.min(pauseMs * 2, 25)) {
    if (performance.now() - started > limitMs) throw stuck
    await new Promise<void>((resolve) => { startTimer(resolve, pauseMs) })
  }
}

/** The value of a promise that must settle, when one that never does is the failure. */
export async function settles<T>(promise: Promise<T>, limitMs = STUCK_AFTER_MS): Promise<T> {
  const stuck = stuckError("a promise to settle", limitMs, settles)
  let timer: ReturnType<typeof startTimer> | undefined
  const late = new Promise<never>((_, reject) => { timer = startTimer(() => reject(stuck), limitMs) })
  try {
    return await Promise.race([promise, late])
  } finally {
    stopTimer(timer)
  }
}
