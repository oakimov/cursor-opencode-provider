import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** Removed with the run's TMPDIR; `test/preload.ts` does not count it as a leftover. */
export const SYSTEM_TOOLS = "system-tools"

const MAC_SANDBOX = process.platform === "darwin" && process.env.CURSOR_ISOLATE_SANDBOX === "1"

/**
 * A PATH with the system's own tools and none the operator installed. Two hosts
 * need links for that: NixOS has almost no tools in `/usr/bin` and `/bin`, and
 * the git and python3 of macOS only start Xcode's, which the macOS sandbox does
 * not let them read. The sandbox's PATH has the ones they would start.
 */
export function systemPath(): string {
  const usual = "/usr/bin:/bin"
  if (MAC_SANDBOX) {
    return `${linkOnce((directory) => {
      // A local fetch starts git under its second name.
      for (const [name, tool] of [["git", "git"], ["git-upload-pack", "git"], ["python3", "python3"]] as const) {
        const found = Bun.which(tool)
        if (!found) throw new Error(`The sandbox has no ${tool}`)
        fs.symlinkSync(found, path.join(directory, name))
      }
    })}:${usual}`
  }
  if (process.platform === "win32" || fs.existsSync("/usr/bin/cat") || fs.existsSync("/bin/cat")) return usual
  return `${linkOnce((directory) => {
    const linked = spawnSync("bash", ["-c", 'source scripts/isolate-run.sh && isolate_link_tools "$SYSTEM_TOOLS_DIR"'], {
      cwd: path.resolve(import.meta.dir, ".."),
      encoding: "utf8",
      env: { ...process.env, SYSTEM_TOOLS_DIR: directory },
    })
    if (linked.status !== 0) throw new Error(linked.stderr || "Could not link the system tools")
  })}:${usual}`
}

function linkOnce(link: (directory: string) => void): string {
  const directory = path.join(os.tmpdir(), SYSTEM_TOOLS)
  if (!fs.existsSync(directory)) {
    fs.mkdirSync(directory)
    link(directory)
  }
  return directory
}
