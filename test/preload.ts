import { afterAll, afterEach, beforeEach } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileEnded, fileStarted, saveLeftovers, testEnded, testStarted } from "./diagnostics.js"
import { installNetworkGuard, takeNetworkAttempts } from "./network-guard.js"
import { SYSTEM_TOOLS } from "./system-path.js"
import { runRunEnd, runTestEnd } from "./test-end.js"

/**
 * Every test run gets a private TMPDIR. Whatever a test leaves in it fails the
 * run, and the directory is removed either way, so a run never leaves anything
 * in the caller's TMPDIR. Child processes inherit it through the environment.
 *
 * TMPDIR is reached through a link, as macOS reaches its temp folder through
 * `/var` → `/private/var`. A path the code resolves (realpath) then differs
 * from the one it was given on every platform, so a test that compares them
 * fails on Linux CI too, not only on a Mac.
 */
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-test-"))
const runReal = path.join(runRoot, "real")
fs.mkdirSync(runReal)
const runTmp = path.join(runRoot, "tmp")
fs.symlinkSync(runReal, runTmp, process.platform === "win32" ? "junction" : "dir")
process.env.TMPDIR = runTmp
process.env.TMP = runTmp
process.env.TEMP = runTmp

/**
 * The native host cache root (`$XDG_CACHE_HOME/opencode`) lives in it too, so a
 * test that does not set its own cache root never writes to the operator's
 * real cache. Anything left there fails the run like any other leftover,
 * except the transpiler cache of the `bun` processes tests spawn.
 */
const HOST_CACHE_HOME = "xdg-cache"
const hostCacheHome = path.join(runTmp, HOST_CACHE_HOME)
fs.mkdirSync(hostCacheHome)
process.env.XDG_CACHE_HOME = hostCacheHome
const hostCacheLeftovers = () => fs.readdirSync(hostCacheHome).filter((entry) => entry !== "bun")

/**
 * So does the native data root (`$XDG_DATA_HOME/opencode`), which holds the
 * credential store `auth.json`; it starts empty, and `OPENCODE_AUTH_CONTENT` and
 * `CURSOR_API_KEY` are cleared, so a script a test starts cannot inherit the
 * operator's key either. No test reads the operator's Cursor login or renews its session: a
 * test that needs a credential writes a fake one. A test that points the store
 * elsewhere puts it back, and anything left in the root fails the run.
 */
const HOST_DATA_HOME = "xdg-data"
const hostDataHome = path.join(runTmp, HOST_DATA_HOME)
fs.mkdirSync(hostDataHome)
process.env.XDG_DATA_HOME = hostDataHome
delete process.env.OPENCODE_AUTH_CONTENT
delete process.env.CURSOR_API_KEY
// The provider reads MCP server names from the config there.
delete process.env.OPENCODE_CONFIG_DIR

/**
 * The client version sent to Cursor is fixed. Unset, it is the newest Cursor
 * CLI build installed under the operator's home, or else the one named on
 * Cursor's installer page, which is a request to cursor.com.
 */
process.env.CURSOR_CLIENT_VERSION = "cli-test"

/**
 * Retention tests assert the default age policy unless they set an override
 * themselves. An operator's longer window must not disable their expiry and
 * quarantine branches, including the barriers those tests wait for.
 */
delete process.env.CURSOR_PROVIDER_CACHE_TTL_MS

/**
 * Progress-only continuation tests assert the default follow-up Run unless they
 * set the opt-out themselves. An operator's `CURSOR_PROGRESS_CONTINUATION=0`
 * must not turn it off for them.
 */
delete process.env.CURSOR_PROGRESS_CONTINUATION

/** Nothing a test does reaches Cursor or any other host (`test/network-guard.ts`). */
installNetworkGuard()

/** Where the test runner and the review harness keep their logs, when a test runs one of them. */
const TEST_RESULTS = "test-results"
process.env.CURSOR_TEST_RESULTS = path.join(runTmp, TEST_RESULTS)

const removeRunTmp = () => fs.rmSync(runRoot, { recursive: true, force: true })
process.on("exit", removeRunTmp)

/** Files under the leftover entries, so a CI failure shows what wrote them. */
function leftoverFiles(): string[] {
  try {
    return (fs.readdirSync(runTmp, { recursive: true }) as string[]).sort().slice(0, 40)
  } catch {
    return []
  }
}

/** Refused network attempts since the last check, as one failure message. */
function networkFailure(): string | undefined {
  const attempts = [...new Set(takeNetworkAttempts())]
  return attempts.length > 0
    ? `tried to reach the network (${attempts.join(", ")}); stub fetch or use a local server`
    : undefined
}

fileStarted(runRoot)
beforeEach(testStarted)

/**
 * These hooks run after the test's own, also when it timed out. A test that
 * tried the network fails even when the code under test swallowed the refusal,
 * and so does one that leaves the credential store pointing elsewhere, which
 * is put back so the tests after it stay isolated.
 */
afterEach(() => {
  testEnded(runTmp)
  runTestEnd()
  const failures = [networkFailure()]
  if (process.env.XDG_DATA_HOME !== hostDataHome || process.env.OPENCODE_AUTH_CONTENT !== undefined
    || process.env.CURSOR_API_KEY !== undefined) {
    process.env.XDG_DATA_HOME = hostDataHome
    delete process.env.OPENCODE_AUTH_CONTENT
    delete process.env.CURSOR_API_KEY
    failures.push("left XDG_DATA_HOME, OPENCODE_AUTH_CONTENT or CURSOR_API_KEY changed; restore what the test sets")
  }
  if (process.env.CURSOR_PROVIDER_CACHE_TTL_MS !== undefined) {
    delete process.env.CURSOR_PROVIDER_CACHE_TTL_MS
    failures.push("left CURSOR_PROVIDER_CACHE_TTL_MS changed; restore what the test sets")
  }
  if (process.env.CURSOR_PROGRESS_CONTINUATION !== undefined) {
    delete process.env.CURSOR_PROGRESS_CONTINUATION
    failures.push("left CURSOR_PROGRESS_CONTINUATION changed; restore what the test sets")
  }
  const failed = failures.filter((failure) => failure !== undefined)
  if (failed.length > 0) throw new Error(`This test ${failed.join(", and ")}.`)
})

afterAll(async () => {
  await runRunEnd()
  const network = networkFailure()
  const left = fs.readdirSync(runTmp).filter((entry) => {
    if (entry === HOST_CACHE_HOME) return hostCacheLeftovers().length > 0
    if (entry === SYSTEM_TOOLS || entry === TEST_RESULTS) return false
    if (entry === HOST_DATA_HOME) return fs.readdirSync(hostDataHome).length > 0
    return true
  })
  const files = leftoverFiles()
  if (left.length > 0) saveLeftovers(runTmp, left)
  removeRunTmp()
  fileEnded()
  const failures = network ? [`After the last test ended, code ${network}.`] : []
  if (left.length > 0) {
    failures.push(
      `Tests left ${left.length} entr${left.length === 1 ? "y" : "ies"} in TMPDIR; remove them in the test that `
        + `creates them: ${left.slice(0, 20).join(", ")}\n${files.join("\n")}`,
    )
  }
  if (failures.length > 0) throw new Error(failures.join("\n"))
})
