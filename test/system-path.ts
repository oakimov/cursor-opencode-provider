import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** Removed with the run's TMPDIR; `test/preload.ts` does not count it as a leftover. */
export const SYSTEM_TOOLS = "system-tools"

/**
 * A PATH with the system's own tools and none the operator installed. NixOS
 * has almost none in `/usr/bin` and `/bin`; the harness links them there.
 */
export function systemPath(): string {
  const usual = "/usr/bin:/bin"
  if (process.platform === "win32" || fs.existsSync("/usr/bin/cat") || fs.existsSync("/bin/cat")) return usual
  const directory = path.join(os.tmpdir(), SYSTEM_TOOLS)
  if (!fs.existsSync(directory)) {
    const linked = spawnSync("bash", ["-c", 'source scripts/isolate-run.sh && isolate_link_tools "$SYSTEM_TOOLS_DIR"'], {
      cwd: path.resolve(import.meta.dir, ".."),
      encoding: "utf8",
      env: { ...process.env, SYSTEM_TOOLS_DIR: directory },
    })
    if (linked.status !== 0) throw new Error(linked.stderr || "Could not link the system tools")
  }
  return `${directory}:${usual}`
}
