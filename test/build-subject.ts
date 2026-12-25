import { spawn, spawnSync } from "node:child_process"
import { stopProcessTree } from "./process-cleanup.js"

/** How long a copied tree may take to build. A loaded 4-core machine needs over 20 s. */
export const BUILD_TIMEOUT_MS = 90_000

/**
 * Run a copied tree's `build` script. `spawnSync`'s own timeout stops only the
 * bun parent: `tsc` then keeps writing `dist/` while the test removes the copy.
 * This stops every process of a late build before it throws.
 */
export async function buildSubject(
  directory: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = BUILD_TIMEOUT_MS,
): Promise<void> {
  const child = spawn(process.execPath, ["run", "build"], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk })
  child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk })
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), timeoutMs) })
  const status = await Promise.race([closed, late]).finally(() => clearTimeout(timer))
  if (status === "late") {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"])
    else await stopProcessTree(child.pid!)
    await closed
    throw new Error(`The copied build did not finish in ${timeoutMs} ms: ${output}`)
  }
  if (status !== 0) throw new Error(`The copied build exited ${status}: ${output}`)
}
