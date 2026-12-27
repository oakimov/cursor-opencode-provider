import { describe, expect, it, setDefaultTimeout } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { posixOnly } from "./platform.js"
import { bash, root, run, secret, selectedPython, SYSTEM_PATH, writeTimeoutAdapter } from "./review-scripts-fixture.js"

/**
 * How long a test waits for a script to get its command going, and to end after
 * a signal, before it calls it stuck. A passing test never waits this long: on
 * macOS one boundary took 15 s to set up while other test files ran beside it.
 */
const START_LIMIT_MS = 60_000
const EXIT_LIMIT_MS = 20_000
setDefaultTimeout(START_LIMIT_MS + EXIT_LIMIT_MS + 10_000)

describe.skipIf(posixOnly)("effective opencode permissions", () => {
  it("denies env files, sibling temp directories, and symlink targets", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "permission-order-"))
    const directory = path.join(parent, "checkout")
    const reviewHome = path.join(parent, "review-home")
    const sibling = path.join(parent, "other-temp")
    fs.mkdirSync(path.join(directory, "dist"), { recursive: true })
    fs.mkdirSync(sibling)
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    fs.writeFileSync(path.join(sibling, "secret.env"), "nope\n")
    try {
      const configured = bash(["scripts/configure-opencode.sh"], {
        env: { ...process.env, OPENCODE_CONFIG_ROOT: directory, OPENCODE_REVIEW_HOME: reviewHome },
      })
      expect(configured.status, configured.stderr).toBe(0)
      const configPath = path.join(reviewHome, "config", "opencode2", "opencode.json")
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"))
      expect(config.permission.external_directory["/tmp/*"]).toBeUndefined()
      expect(Object.keys(config.permission.read)[0]).toBe("*")
      expect(Object.keys(config.permission.read).at(-1)).toBe("*.env.example")
      expect(Object.keys(config.permission.edit).at(-1)).toBe("*.env.example")
      const decide = (action: string, resource: string) => {
        const decided = run("bun", ["scripts/opencode-permission.mjs", configPath, action, resource])
        if (decided.status !== 0) throw new Error(`${action} ${resource}\n${decided.stderr}`)
        return decided.stdout.trim()
      }
      for (const action of ["read", "edit"]) {
        expect(decide(action, ".env")).toBe("deny")
        expect(decide(action, "src/app/.env")).toBe("deny")
        expect(decide(action, "credentials.env")).toBe("deny")
        expect(decide(action, "env")).toBe("deny")
        expect(decide(action, ".env.local")).toBe("deny")
        expect(decide(action, "a/b/.env.local")).toBe("deny")
        expect(decide(action, ".env.example")).toBe("allow")
        expect(decide(action, "docs/.env.example")).toBe("allow")
        expect(decide(action, "src/index.ts")).toBe("allow")
      }
      const owned = path.join(reviewHome, "tmp")
      expect(decide("external_directory", `${sibling}/*`)).toBe("deny")
      expect(decide("external_directory", `${owned}/*`)).toBe("allow")
      const link = path.join(owned, "escape")
      fs.symlinkSync(path.join(sibling, "secret.env"), link)
      expect(decide("external_directory", `${path.dirname(fs.realpathSync(link))}/*`)).toBe("deny")
      expect(decide("read", path.join(sibling, "secret.env"))).toBe("deny")
    } finally {
      fs.rmSync(parent, { recursive: true, force: true })
    }
  })

  it("does not treat a shell-looking checkout path as a command", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "configure-literal-"))
    const marker = path.join(parent, "not-created")
    const directory = path.join(parent, `dir with space ' ; $(touch ${marker})`)
    fs.mkdirSync(path.join(directory, "dist"), { recursive: true })
    fs.mkdirSync(path.join(directory, "scripts"))
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    fs.copyFileSync(path.join(root, "scripts/configure-opencode.sh"), path.join(directory, "scripts/configure-opencode.sh"))
    try {
      const result = bash([path.join(directory, "scripts/configure-opencode.sh")])
      expect(result.status, result.stderr).toBe(0)
      expect(fs.existsSync(marker)).toBe(false)
      expect(fs.existsSync(path.join(directory, ".opencode-local/opencode.json"))).toBe(true)
    } finally {
      fs.rmSync(parent, { recursive: true, force: true })
    }
  })
})

describe.skipIf(posixOnly)("live test deadlines and cleanup", () => {
  it("reports a missing deadline command instead of a command-not-found failure", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-no-timeout-"))
    const bin = path.join(directory, "bin")
    const reviewHome = path.join(directory, "review-home")
    try {
      fs.mkdirSync(bin)
      fs.mkdirSync(path.join(directory, "dist"), { recursive: true })
      fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
      fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
      fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
      // Dedupe by name: existsSync follows links, so a broken host link (an
      // Ubuntu image ships one) read as missing and was linked twice.
      const linked = new Set(["timeout", "gtimeout"])
      for (const dir of SYSTEM_PATH.split(":")) {
        for (const name of fs.readdirSync(dir)) {
          if (linked.has(name)) continue
          linked.add(name)
          fs.symlinkSync(path.join(dir, name), path.join(bin, name))
        }
      }
      fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\necho should-not-run > \"$HOME/ran\"\nexit 0\n")
      fs.writeFileSync(path.join(bin, "opencode1"), "#!/bin/sh\necho should-not-run > \"$HOME/ran\"\nexit 0\n")
      fs.rmSync(path.join(bin, "python3"), { force: true })
      fs.symlinkSync(selectedPython(), path.join(bin, "python3"))
      fs.chmodSync(path.join(bin, "opencode"), 0o755)
      fs.chmodSync(path.join(bin, "opencode1"), 0o755)
      const result = bash(["scripts/live-test.sh"], {
        env: {
          ...process.env,
          HOME: directory,
          PATH: bin,
          CURSOR_API_KEY: secret,
          OPENCODE_CONFIG_ROOT: directory,
          OPENCODE_REVIEW_HOME: reviewHome,
          LIVE_TEST_TIMEOUT: "",
        },
      })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
      expect(`${result.stdout}${result.stderr}`).toContain("A deadline command is required")
      expect(`${result.stdout}${result.stderr}`).not.toContain("command not found")
      expect(fs.existsSync(path.join(directory, "ran"))).toBe(false)
      const temps = fs.readdirSync(path.join(reviewHome, "tmp")).filter((name) => name.startsWith("tmp."))
      expect(temps).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("stops a short command at the adapter deadline", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "timeout-adapter-"))
    const python = selectedPython()
    const adapter = path.join(directory, "review-timeout")
    writeTimeoutAdapter(adapter, python)
    try {
      const started = Date.now()
      const result = spawnSync(adapter, ["1", "sleep", "30"], { encoding: "utf8" })
      expect(result.status).toBe(124)
      expect(Date.now() - started).toBeLessThan(5000)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  // The signal goes to the script's pid alone. QUIT once left OpenCode, which
  // holds the key, running: bash does not run the EXIT trap for it.
  for (const [signal, code] of [["SIGTERM", 143], ["SIGQUIT", 131]] as const) it(`removes plugin-list files and stops OpenCode when the live test receives ${signal}`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-cancel-"))
    const bin = path.join(directory, "bin")
    const reviewHome = path.join(directory, "review-home")
    const pidFile = path.join(directory, "sleep.pid")
    const python = selectedPython()
    fs.mkdirSync(bin)
    fs.mkdirSync(path.join(directory, "dist"), { recursive: true })
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    writeTimeoutAdapter(path.join(bin, "review-timeout"), python)
    fs.symlinkSync(python, path.join(bin, "python3"))
    fs.writeFileSync(path.join(bin, "opencode"), `#!/bin/sh\nmkdir -p "$TMPDIR/runtime-created"\nprintf native-library > "$TMPDIR/runtime-created/library.bin"\necho $$ > ${JSON.stringify(pidFile)}\nsleep 60\n`)
    fs.writeFileSync(path.join(bin, "opencode1"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(bin, "opencode"), 0o755)
    fs.chmodSync(path.join(bin, "opencode1"), 0o755)
    const child = spawn("bash", ["scripts/live-test.sh"], {
      cwd: root,
      env: {
        ...process.env,
        HOME: directory,
        PATH: `${bin}:${SYSTEM_PATH}`,
        CURSOR_API_KEY: secret,
        OPENCODE_CONFIG_ROOT: directory,
        OPENCODE_REVIEW_HOME: reviewHome,
        LIVE_TEST_TIMEOUT: path.join(bin, "review-timeout"),
        LIVE_TEST_PYTHON: python,
      },
    })
    const started = Date.now()
    const pause = () => new Promise((resolve) => setTimeout(resolve, 50))
    try {
      while (!fs.existsSync(pidFile)) {
        if (Date.now() - started > START_LIMIT_MS) throw new Error("OpenCode did not start")
        await pause()
      }
      child.kill(signal)
      const killed = Date.now()
      while (child.exitCode === null && child.signalCode === null) {
        if (Date.now() - killed > EXIT_LIMIT_MS) throw new Error(`live test did not exit after ${signal}`)
        await pause()
      }
      const sleeperAlive = spawnSync("kill", ["-0", fs.readFileSync(pidFile, "utf8").trim()])
      expect(sleeperAlive.status).not.toBe(0)
      expect(child.exitCode).toBe(code)
      const temps = fs.readdirSync(path.join(reviewHome, "tmp"))
      expect(temps).toEqual([])
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      if (fs.existsSync(pidFile)) spawnSync("kill", ["-KILL", fs.readFileSync(pidFile, "utf8").trim()])
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("prints redacted diagnostics when discovery, the model, or the deadline fails", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-diagnose-"))
    const bin = path.join(directory, "bin")
    const reviewHome = path.join(directory, "review-home")
    const python = selectedPython()
    fs.mkdirSync(bin)
    fs.mkdirSync(path.join(directory, "dist"), { recursive: true })
    fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ version: "9.9.9" }) + "\n")
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    writeTimeoutAdapter(path.join(bin, "review-timeout"), python)
    fs.symlinkSync(python, path.join(bin, "python3"))
    const env = {
      HOME: directory,
      PATH: `${bin}:${SYSTEM_PATH}`,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      CURSOR_API_KEY: secret,
      OPENCODE_CONFIG_ROOT: directory,
      OPENCODE_REVIEW_HOME: reviewHome,
      LIVE_TEST_TIMEOUT: path.join(bin, "review-timeout"),
      LIVE_TEST_PYTHON: python,
    }
    try {
      fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\necho deliberate-failure >&2\nexit 23\n")
      fs.writeFileSync(path.join(bin, "opencode1"), "#!/bin/sh\nexit 0\n")
      fs.chmodSync(path.join(bin, "opencode"), 0o755)
      fs.chmodSync(path.join(bin, "opencode1"), 0o755)
      const discovery = bash(["scripts/live-test.sh"], { env })
      expect(discovery.status, `${discovery.stdout}\n${discovery.stderr}`).toBe(1)
      expect(discovery.stdout).toContain("LIVE_TEST=failed")
      expect(discovery.stdout).toContain("opencode_exit=23")
      expect(discovery.stdout).toContain("deliberate-failure")
      expect(fs.readdirSync(path.join(reviewHome, "tmp")).filter((name) => name.startsWith("tmp."))).toEqual([])

      fs.writeFileSync(
        path.join(bin, "opencode"),
        `#!/bin/sh
if [ "$1" = plugin ]; then
  echo "CURSOR_REVIEW_PLUGIN=$CURSOR_REVIEW_PLUGIN_PATH version=$CURSOR_REVIEW_PLUGIN_VERSION" >&2
  exit 0
fi
echo "CURSOR_REVIEW_PLUGIN_INIT count=1 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
echo deliberate-failure >&2
exit 23
`,
      )
      const model = bash(["scripts/live-test.sh"], { env })
      expect(model.status, `${model.stdout}\n${model.stderr}`).toBe(1)
      expect(model.stdout).toContain("LIVE_TEST=failed")
      expect(model.stdout).toContain("opencode_exit=23")
      expect(model.stdout).toContain("deliberate-failure")

      fs.writeFileSync(path.join(bin, "review-timeout"), "#!/bin/sh\necho deadline-fired >&2\nexit 124\n")
      fs.chmodSync(path.join(bin, "review-timeout"), 0o755)
      const expired = bash(["scripts/live-test.sh"], { env })
      expect(expired.status, `${expired.stdout}\n${expired.stderr}`).toBe(1)
      expect(expired.stdout).toContain("LIVE_TEST=failed")
      expect(expired.stdout).toContain("opencode_exit=124")
      expect(expired.stdout).toContain("deadline-fired")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("kills a descendant that ignores TERM and one hidden from ps", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-kill-"))
    const bin = path.join(directory, "bin")
    const reviewHome = path.join(directory, "review-home")
    const parentPid = path.join(directory, "parent.pid")
    const childPid = path.join(directory, "child.pid")
    const python = selectedPython()
    fs.mkdirSync(bin)
    fs.mkdirSync(path.join(directory, "dist"), { recursive: true })
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    writeTimeoutAdapter(path.join(bin, "review-timeout"), python)
    fs.symlinkSync(python, path.join(bin, "python3"))
    fs.writeFileSync(
      path.join(bin, "opencode"),
      `#!/bin/sh
echo $$ > ${JSON.stringify(parentPid)}
${JSON.stringify(python)} -c 'import os,signal,time,sys
signal.signal(signal.SIGTERM, signal.SIG_IGN)
open(sys.argv[1],"w").write(str(os.getpid()))
while True:
    time.sleep(30)
' ${JSON.stringify(childPid)} &
wait
`,
    )
    fs.writeFileSync(path.join(bin, "opencode1"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(bin, "opencode"), 0o755)
    fs.chmodSync(path.join(bin, "opencode1"), 0o755)
    const child = spawn("bash", ["scripts/live-test.sh"], {
      cwd: root,
      env: {
        ...process.env,
        HOME: directory,
        PATH: `${bin}:${SYSTEM_PATH}`,
        CURSOR_API_KEY: secret,
        OPENCODE_CONFIG_ROOT: directory,
        OPENCODE_REVIEW_HOME: reviewHome,
        LIVE_TEST_TIMEOUT: path.join(bin, "review-timeout"),
        LIVE_TEST_PYTHON: python,
      },
    })
    const pause = () => new Promise((resolve) => setTimeout(resolve, 50))
    const started = Date.now()
    try {
      while (!fs.existsSync(childPid)) {
        if (Date.now() - started > START_LIMIT_MS) throw new Error("resistant descendant did not start")
        await pause()
      }
      child.kill("SIGTERM")
      const killed = Date.now()
      while (child.exitCode === null && child.signalCode === null) {
        if (Date.now() - killed > EXIT_LIMIT_MS) throw new Error("live test did not exit after SIGTERM")
        await pause()
      }
      expect(spawnSync("kill", ["-0", fs.readFileSync(childPid, "utf8").trim()]).status).not.toBe(0)
      expect(spawnSync("kill", ["-0", fs.readFileSync(parentPid, "utf8").trim()]).status).not.toBe(0)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      for (const file of [parentPid, childPid]) {
        if (fs.existsSync(file)) spawnSync("kill", ["-KILL", fs.readFileSync(file, "utf8").trim()])
      }
      fs.rmSync(directory, { recursive: true, force: true })
    }

    const hidden = fs.mkdtempSync(path.join(os.tmpdir(), "live-ps-"))
    const hiddenBin = path.join(hidden, "bin")
    const hiddenHome = path.join(hidden, "review-home")
    const hiddenPid = path.join(hidden, "sleep.pid")
    fs.mkdirSync(hiddenBin)
    fs.mkdirSync(path.join(hidden, "dist"), { recursive: true })
    fs.writeFileSync(path.join(hidden, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(hidden, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(hidden, "dist/plugin-opencode2.js"), "export default {}\n")
    writeTimeoutAdapter(path.join(hiddenBin, "review-timeout"), python)
    fs.symlinkSync(python, path.join(hiddenBin, "python3"))
    fs.writeFileSync(path.join(hiddenBin, "ps"), "#!/bin/sh\nexit 1\n")
    fs.chmodSync(path.join(hiddenBin, "ps"), 0o755)
    fs.writeFileSync(path.join(hiddenBin, "opencode"), `#!/bin/sh\necho $$ > ${JSON.stringify(hiddenPid)}\nsleep 60\n`)
    fs.writeFileSync(path.join(hiddenBin, "opencode1"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(hiddenBin, "opencode"), 0o755)
    fs.chmodSync(path.join(hiddenBin, "opencode1"), 0o755)
    const listed = spawn("bash", ["scripts/live-test.sh"], {
      cwd: root,
      env: {
        ...process.env,
        HOME: hidden,
        PATH: `${hiddenBin}:${SYSTEM_PATH}`,
        CURSOR_API_KEY: secret,
        OPENCODE_CONFIG_ROOT: hidden,
        OPENCODE_REVIEW_HOME: hiddenHome,
        LIVE_TEST_TIMEOUT: path.join(hiddenBin, "review-timeout"),
        LIVE_TEST_PYTHON: python,
      },
    })
    let stderr = ""
    listed.stderr?.on("data", (chunk) => { stderr += chunk })
    const hiddenStarted = Date.now()
    try {
      while (!fs.existsSync(hiddenPid)) {
        if (Date.now() - hiddenStarted > START_LIMIT_MS) throw new Error("hidden sleeper did not start")
        await pause()
      }
      listed.kill("SIGTERM")
      const closed = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), EXIT_LIMIT_MS)
        listed.on("close", (status) => {
          clearTimeout(timer)
          resolve(status)
        })
      })
      if (closed === null) throw new Error("live test did not exit after a failed process listing")
      expect(stderr).toContain("Process listing failed")
      expect(spawnSync("kill", ["-0", fs.readFileSync(hiddenPid, "utf8").trim()]).status).not.toBe(0)
    } finally {
      if (listed.exitCode === null && listed.signalCode === null) listed.kill("SIGKILL")
      if (fs.existsSync(hiddenPid)) spawnSync("kill", ["-KILL", fs.readFileSync(hiddenPid, "utf8").trim()])
      fs.rmSync(hidden, { recursive: true, force: true })
    }
  })
})

// Cancellation that reaches only the script's own pid, as a tool runner's
// kill(pid) or subprocess.terminate() does. A process-group signal also
// reaches the boundary directly and does not show whether the script passes
// the cancellation on before its cleanup runs.
describe.skipIf(posixOnly)("pid-targeted cancellation", () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 50))

  // Visible to ps on the host for both the Linux namespace and macOS sandbox.
  function marked(marker: string): number[] {
    const listing = spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" })
    if (listing.status !== 0) throw new Error(`ps failed: ${listing.stderr}`)
    return listing.stdout.split("\n").filter((line) => line.includes(marker)).map((line) => Number.parseInt(line, 10))
  }

  function commandAlive(marker: string): boolean {
    return marked(marker).length > 0
  }

  // A failed assertion must not leave the command it found running.
  function killMarked(marker: string): void {
    for (const pid of marked(marker)) {
      try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
    }
  }

  type Exit = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; at: number }

  async function cancelAfterReady(
    args: string[],
    readyFile: string,
    signal: NodeJS.Signals,
    env: NodeJS.ProcessEnv,
  ): Promise<Exit & { unavailable: boolean; signalledAt: number }> {
    const child = spawn("bash", args, { cwd: root, env: { ...env, PYTHONDONTWRITEBYTECODE: "1" } })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    const exited = new Promise<Exit>((resolve) =>
      child.on("exit", (code, exitSignal) => {
        const at = Date.now()
        // Its last lines can still be in the pipe. A descendant that wrongly
        // survived holds the pipe open, and the caller has to see that one.
        const read = () => resolve({ code, signal: exitSignal, stdout, stderr, at })
        child.once("close", read)
        setTimeout(read, 1000).unref()
      }),
    )
    const started = Date.now()
    try {
      while (!fs.existsSync(readyFile)) {
        if (child.exitCode !== null || child.signalCode !== null) {
          const early = await exited
          return { ...early, unavailable: /ISOLATION=unavailable/.test(early.stderr), signalledAt: early.at }
        }
        if (Date.now() - started > START_LIMIT_MS) throw new Error(`command did not start\n${stdout}\n${stderr}`)
        await pause()
      }
      const signalledAt = Date.now()
      child.kill(signal)
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`no exit after ${signal}\n${stdout}\n${stderr}`)), EXIT_LIMIT_MS),
      )
      const result = await Promise.race([exited, timeout])
      return { ...result, unavailable: false, signalledAt }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }
  }

  // The temp root is left as the host reports it; on macOS that is a symlink.
  function fixture(prefix: string) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    const src = path.join(base, "src")
    const tmp = path.join(base, "tmp")
    fs.mkdirSync(src)
    fs.mkdirSync(tmp)
    const marker = `${prefix}${process.pid}-${Math.random().toString(36).slice(2)}`
    return { base, src, tmp, marker }
  }

  it("isolate-run.sh kills a command that ignores TERM before removing its stage", async () => {
    const { base, src, tmp, marker } = fixture("isolate-ignore-term-")
    try {
      const result = await cancelAfterReady(
        [
          "scripts/isolate-run.sh", "--src", src, "--",
          "/bin/sh", "-c", 'trap "" TERM; echo ready > ready; while :; do sleep 0.1; done', marker,
        ],
        path.join(src, "ready"),
        "SIGTERM",
        { ...process.env, TMPDIR: tmp, ISOLATE_TERM_GRACE: "1" },
      )
      expect(result.unavailable, `${result.stdout}\n${result.stderr}`).toBe(false)
      // The command outlived TERM, so this exit must follow the grace-period kill.
      expect(commandAlive(marker), `${result.stdout}\n${result.stderr}`).toBe(false)
      expect(result.code, result.stderr).toBe(143)
      expect(result.at - result.signalledAt).toBeGreaterThanOrEqual(900)
      expect(fs.readdirSync(tmp)).toEqual([])
    } finally {
      killMarked(marker)
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("isolate-run.sh forwards TERM so the command can stop itself", async () => {
    const { base, src, tmp, marker } = fixture("isolate-forward-term-")
    try {
      const result = await cancelAfterReady(
        [
          "scripts/isolate-run.sh", "--src", src, "--",
          "/bin/sh", "-c", 'trap "echo stopped > stopped; exit 0" TERM; echo ready > ready; while :; do sleep 0.1; done', marker,
        ],
        path.join(src, "ready"),
        "SIGTERM",
        { ...process.env, TMPDIR: tmp, ISOLATE_TERM_GRACE: "30" },
      )
      expect(result.unavailable, `${result.stdout}\n${result.stderr}`).toBe(false)
      expect(commandAlive(marker)).toBe(false)
      expect(result.code, result.stderr).toBe(143)
      expect(fs.readFileSync(path.join(src, "stopped"), "utf8")).toBe("stopped\n")
      // Far below the grace period: the command stopped on the forwarded TERM.
      expect(result.at - result.signalledAt).toBeLessThan(10000)
      expect(fs.readdirSync(tmp)).toEqual([])
    } finally {
      killMarked(marker)
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  // bash takes a trap between two commands, and a `wait` that starts after
  // the trap does not end early for it. The hook, read through BASH_ENV,
  // sends TERM to the script just before the named command, so the trap is
  // taken at exactly that boundary rather than while the script waits.
  for (const [boundary, when] of [
    ["isolate_sup_leader=$!", "before the session leader is known"],
    ['wait "$isolate_sup_leader"', "just before the wait starts"],
  ] as const) {
    it(`isolate-run.sh stops a command when TERM is trapped ${when}`, async () => {
      const { base, src, tmp, marker } = fixture("isolate-trap-boundary-")
      const hook = path.join(base, "hook.sh")
      const sent = path.join(base, "sent")
      fs.writeFileSync(
        hook,
        [
          "unset BASH_ENV",
          "set -o functrace",
          `trap 'if [[ ! -e "$BOUNDARY_SENT" && "$BASH_COMMAND" == "$BOUNDARY_COMMAND" ]]; then echo sent > "$BOUNDARY_SENT"; kill -s TERM $$; fi' DEBUG`,
          "",
        ].join("\n"),
      )
      const child = spawn(
        "bash",
        ["scripts/isolate-run.sh", "--src", src, "--", "/bin/sh", "-c", 'trap "" TERM; while :; do sleep 0.1; done', marker],
        {
          cwd: root,
          env: {
            ...process.env,
            TMPDIR: tmp,
            ISOLATE_TERM_GRACE: "1",
            PYTHONDONTWRITEBYTECODE: "1",
            BASH_ENV: hook,
            BOUNDARY_COMMAND: boundary,
            BOUNDARY_SENT: sent,
          },
        },
      )
      let stderr = ""
      child.stdout.resume()
      child.stderr.on("data", (chunk) => (stderr += chunk))
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`no exit; TERM sent: ${fs.existsSync(sent)}\n${stderr}`)),
            START_LIMIT_MS,
          )
          child.on("exit", (exitCode) => {
            clearTimeout(timer)
            resolve(exitCode)
          })
        })
        expect(/ISOLATION=unavailable/.test(stderr), stderr).toBe(false)
        expect(fs.existsSync(sent), stderr).toBe(true)
        expect(commandAlive(marker), stderr).toBe(false)
        expect(code, stderr).toBe(143)
        expect(fs.readdirSync(tmp)).toEqual([])
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
        killMarked(marker)
        fs.rmSync(base, { recursive: true, force: true })
      }
    })
  }

  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129], ["SIGQUIT", 131]] as const) {
    it(`isolated-check.sh waits for the boundary before removing the archive on ${signal}`, async () => {
      const { base, src, tmp, marker } = fixture(`isolated-check-${signal.toLowerCase()}-`)
      try {
        const result = await cancelAfterReady(
          [
            "-c",
            `
            set -euo pipefail
            source scripts/isolated-check.sh
            worktree="$WT"
            trap check_cleanup EXIT
            cd "$WT"
            pr=7
            compare_dir="$(mktemp -d "$TMPDIR/compare.XXXXXX")"
            check_open_logs 1234567890abcdef
            check_step UNIT_TESTS /bin/sh -c 'trap "" TERM INT; echo in-step; echo ready > ready; while :; do sleep 0.1; done' "$MARKER" || true
            echo after-step
            `,
          ],
          path.join(src, "ready"),
          signal,
          { ...process.env, TMPDIR: tmp, ISOLATE_TERM_GRACE: "1", WT: src, MARKER: marker, CURSOR_TEST_RESULTS: path.join(base, "results") },
        )
        expect(result.unavailable, `${result.stdout}\n${result.stderr}`).toBe(false)
        expect(commandAlive(marker), `${result.stdout}\n${result.stderr}`).toBe(false)
        expect(result.code, result.stderr).toBe(code)
        // Both messages go to the caller, not into the step's log.
        expect(result.stderr).toContain(`Check cancelled by ${signal}.`)
        const logs = result.stdout.match(/^CHECK_LOGS=(.+)$/m)?.[1]
        expect(path.basename(logs!)).toStartWith("check-7-1234567890ab-")
        const log = fs.readFileSync(path.join(logs!, "UNIT_TESTS.log"), "utf8")
        expect(log).toStartWith("in-step\n")
        expect(log).not.toMatch(/Check cancelled|CHECK_LOGS/)
        // The cancelled check neither reports the step nor runs the next one.
        expect(result.stdout).not.toContain("UNIT_TESTS=")
        expect(result.stdout).not.toContain("after-step")
        expect(fs.existsSync(src)).toBe(false)
        expect(fs.readdirSync(tmp)).toEqual([])
      } finally {
        killMarked(marker)
        fs.rmSync(base, { recursive: true, force: true })
      }
    })
  }

  // check_run_live is the call that passes CURSOR_API_KEY into the boundary.
  // The harness here is a stand-in checkout: the real isolate-run.sh, and a
  // live-test.sh that reports whether it was given a key and ignores TERM.
  it("isolated-check.sh waits for the live boundary, which holds the key, before removing the archive", async () => {
    const { base, src, tmp, marker } = fixture("isolated-check-live-")
    const harness = path.join(base, "harness")
    fs.mkdirSync(path.join(harness, "scripts"), { recursive: true })
    fs.copyFileSync(path.join(root, "scripts/isolate-run.sh"), path.join(harness, "scripts/isolate-run.sh"))
    fs.chmodSync(path.join(harness, "scripts/isolate-run.sh"), 0o755)
    fs.writeFileSync(
      path.join(harness, "scripts/live-test.sh"),
      [
        'echo "LIVE_STUB key=${CURSOR_API_KEY:+present}"',
        `exec /bin/sh -c 'trap "" TERM INT; echo ready > ready; while :; do sleep 0.1; done' ${marker}`,
        "",
      ].join("\n"),
    )
    try {
      const result = await cancelAfterReady(
        [
          "-c",
          `
          set -euo pipefail
          source scripts/isolated-check.sh
          ROOT="$HARNESS"
          worktree="$WT"
          trap check_cleanup EXIT
          cd "$WT"
          set +e
          check_run_live "$WT"
          echo "live_exit=$?"
          `,
        ],
        path.join(src, "ready"),
        "SIGTERM",
        { ...process.env, TMPDIR: tmp, ISOLATE_TERM_GRACE: "1", WT: src, HARNESS: harness, CURSOR_API_KEY: secret },
      )
      expect(result.unavailable, `${result.stdout}\n${result.stderr}`).toBe(false)
      expect(commandAlive(marker), `${result.stdout}\n${result.stderr}`).toBe(false)
      expect(result.code, result.stderr).toBe(143)
      expect(result.stderr).toContain("Check cancelled by SIGTERM.")
      expect(result.stdout).toContain("LIVE_STUB key=present")
      expect(result.stdout).not.toContain(secret)
      // The cancelled live run does not return to the caller's summary.
      expect(result.stdout).not.toContain("live_exit=")
      expect(fs.existsSync(src)).toBe(false)
      expect(fs.readdirSync(tmp)).toEqual([])
    } finally {
      killMarked(marker)
      fs.rmSync(base, { recursive: true, force: true })
    }
  })
})
