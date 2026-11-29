import { expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"

// Each Python suite runs several subprocesses. The lifecycle fixtures have
// their own bounded waits and must finish cleaning up before Bun stops them.
it.each(["Platforms", "Execution", "Lifecycles"])("validates the local harness %s suite", (suite) => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", [
    "-B", path.join(import.meta.dir, "test_harness_test.py"), suite,
  ], { encoding: "utf8" })
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
}, 60_000)
