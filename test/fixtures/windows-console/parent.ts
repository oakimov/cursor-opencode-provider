/**
 * Windows only. Run detached, so this process has no console, like OpenCode's
 * background service in #271. Starts the probe through the provider's
 * subprocess helpers, and once with plain `spawnSync` as the control: the
 * child of a console-less parent gets its own console window unless it is
 * created hidden. Prints JSON.
 */
import { spawnSync } from "node:child_process"
import path from "node:path"
import { runFile, runFileSync } from "../../../src/subprocess.js"
import { hasConsoleWindow } from "./console-window.js"

const probe = path.join(import.meta.dir, "probe.ts")
const result = {
  parent: hasConsoleWindow() ? "window" : "none",
  hiddenSync: runFileSync(process.execPath, [probe], 30_000) ?? "failed",
  hiddenAsync: await runFile(process.execPath, [probe], { cwd: import.meta.dir, timeoutMs: 30_000 })
    .catch((error: unknown) => `failed: ${String(error)}`),
  control: spawnSync(process.execPath, [probe], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).stdout,
}
process.stdout.write(JSON.stringify(result))
