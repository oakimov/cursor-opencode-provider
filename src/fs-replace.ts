import fs from "node:fs"
import { rename } from "node:fs/promises"

/**
 * Atomic replace-by-rename for files that other readers may have open.
 *
 * POSIX `rename` swaps the name and open readers keep the old inode. Windows
 * refuses to replace a name any handle still has open and reports EPERM,
 * EACCES or EBUSY until that handle closes, so there those codes are retried
 * for a bounded time. It can outlast only a reader that does not itself wait
 * for the writer: close a handle before awaiting anything but its own reads.
 */
const HELD_OPEN_CODES = new Set(["EPERM", "EACCES", "EBUSY"])
/** About 1.8 s in total. */
const RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160, 250, 250, 250, 250, 250, 250]
/** The sync form blocks the event loop while it waits: about 0.13 s in total. */
const SYNC_RETRY_DELAYS_MS = [1, 2, 4, 8, 16, 32, 64]

/** A Windows reader may still hold the file or directory open. */
export function isWindowsSharingError(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined
  return process.platform === "win32" && typeof code === "string" && HELD_OPEN_CODES.has(code)
}

/** How long to wait before attempt `attempt + 1`; undefined when `error` is final. */
function retryDelay(error: unknown, attempt: number, delays: readonly number[]): number | undefined {
  return isWindowsSharingError(error) ? delays[attempt] : undefined
}

/** Replace `target` with `source`, waiting on Windows for its readers to close it. */
export async function replaceFile(source: string, target: string): Promise<void> {
  await replaceFileIf(source, target)
}

/** Recheck ownership after each wait, before attempting the replacement. */
export async function replaceFileIf(
  source: string, target: string, current?: () => Promise<boolean>,
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    if (current && !await current()) return false
    try {
      await rename(source, target)
      return true
    } catch (error) {
      const delay = retryDelay(error, attempt, RETRY_DELAYS_MS)
      if (delay === undefined) throw error
      await new Promise<void>((resolve) => setTimeout(resolve, delay))
    }
  }
}

/** `replaceFile` for callers that cannot yield between their checks and the rename. */
export function replaceFileSync(source: string, target: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(source, target)
    } catch (error) {
      const delay = retryDelay(error, attempt, SYNC_RETRY_DELAYS_MS)
      if (delay === undefined) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
    }
  }
}
