import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { text } from "node:stream/consumers"
import { listProcesses, stopProcesses, withDescendants } from "../scripts/lib/processes.js"
import { lineRedactor, redactor } from "../scripts/lib/redact.js"
import { cleanLines, clearAbandoned, OUTPUT_LIMIT, outputOf, printedResults, readFileLogs, readJunit, readOutput, report, testArguments } from "../scripts/run-tests.js"
import { projectPath } from "./diagnostics.js"
import { directoryLinkType, posixOnly } from "./platform.js"

setDefaultTimeout(60_000)

const root = path.resolve(import.meta.dir, "..")
// The setting has marks that JSON and XML write in another way.
const secrets = { env: `value&of"a'secret<setting`, token: "ghp_" + "a1B2c3D4e5F6", key: "crsr_" + "0123456789abcdef" }

/** A small project under this repository's own preload, with the given test files. */
function project(files: Record<string, string>): { directory: string; results: string; env: NodeJS.ProcessEnv } {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-")))
  for (const file of ["preload.ts", "diagnostics.ts", "network-guard.ts", "system-path.ts", "test-end.ts"]) {
    fs.mkdirSync(path.join(directory, "test"), { recursive: true })
    fs.copyFileSync(path.join(root, "test", file), path.join(directory, "test", file))
  }
  fs.cpSync(path.join(root, "scripts/lib"), path.join(directory, "scripts/lib"), { recursive: true })
  fs.copyFileSync(path.join(root, "bunfig.toml"), path.join(directory, "bunfig.toml"))
  fs.symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), directoryLinkType)
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(directory, "test", name), text)
  const results = path.join(directory, "kept")
  const env: NodeJS.ProcessEnv = { ...process.env, CURSOR_TEST_RESULTS: results, SOME_API_KEY: secrets.env }
  delete env.GITHUB_STEP_SUMMARY
  delete env.CURSOR_TEST_KEEP
  return { directory, results, env }
}

/** Stops what a run should have stopped, so a failing test leaves nothing either, and removes its project. */
function clear(directory: string): void {
  for (const file of ["writers.pid", "children.pid"].map((name) => path.join(directory, name)).filter((name) => fs.existsSync(name))) {
    for (const pid of fs.readFileSync(file, "utf8").trim().split(" ").map(Number)) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // Gone, as it should be.
      }
    }
  }
  fs.rmSync(directory, { recursive: true, force: true })
}

/** What a run left in TMPDIR. A killed test process cannot remove its own directory; the runner does. */
const runLeftovers = () => fs.readdirSync(os.tmpdir()).filter((entry) => /^(?:cursor-test|test-junit)-/.test(entry))

function kept(results: string): { report: string; all: string; read: (name: string) => string; names: string[] } {
  const [run, ...others] = fs.readdirSync(results)
  expect(others).toEqual([])
  const base = path.join(results, run!)
  const names = (fs.readdirSync(base, { recursive: true }) as string[]).map((name) => name.replaceAll("\\", "/"))
  const read = (name: string) => fs.readFileSync(path.join(base, name), "utf8")
  const all = names.filter((name) => fs.statSync(path.join(base, name)).isFile()).map(read).join("\n")
  return { report: read("report.txt"), all, read, names }
}

/**
 * What a killed test process can leave running: Bun asks its process group to
 * end, so one that is detached stays, and so does one that ignores the request.
 * The first is known only by the TMPDIR it writes to. macOS does not show its
 * environment, so there its command names that too. The second is known only by
 * its group.
 */
const writers = `
  const loop = (file: string) => 'while :; do : > "' + file + '"; sleep 0.01; done'
  const names = process.platform === "linux" ? [] : [os.tmpdir()]
  const pids = [
    spawn("/bin/sh", ["-c", loop("$TMPDIR/detached"), "sh", ...names], { stdio: "ignore", detached: true }).pid,
    spawn("/bin/sh", ["-c", "trap '' TERM; " + loop("refuses")], { stdio: "ignore", env: { PATH: process.env.PATH } }).pid,
  ]
  fs.writeFileSync("writers.pid", pids.join(" "))
  while (![path.join(os.tmpdir(), "detached"), "refuses"].every((file) => fs.existsSync(file))) await Bun.sleep(5)
`

const failing = `
import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noteProcess } from "./diagnostics.js"
describe("group (one)", () => {
  test("passes first", () => {})
  test("sees a child fail", () => {
    console.log("printed", process.env.SOME_API_KEY, "${secrets.token}")
    console.log("as JSON", JSON.stringify({ key: process.env.SOME_API_KEY }))
    noteProcess("x".repeat(392) + process.env.SOME_API_KEY, { status: 0 })
    const child = noteProcess("child", spawnSync(process.execPath, ["-e", "console.error('child said ${secrets.key}'); process.exit(3)"], { encoding: "utf8" }))
    expect(child.status).toBe(0)
  })
  test("hangs", async () => {
    fs.writeFileSync(path.join(os.tmpdir(), "stray.txt"), "written by ${secrets.token} late")
    await new Promise(() => {})
  })
})
`

describe("a failed run", () => {
  test("does not copy credentials in leftover file or directory names", () => {
    const { directory, results, env } = project({ "names.test.ts": `
      import { test } from "bun:test"
      import fs from "node:fs"
      import os from "node:os"
      import path from "node:path"
      test("leaves files", () => {
        fs.mkdirSync(path.join(os.tmpdir(), "${secrets.token}"))
        fs.writeFileSync(path.join(os.tmpdir(), "${secrets.token}", "normal"), "one")
        fs.writeFileSync(path.join(os.tmpdir(), "${secrets.key}"), "two")
      })
    ` })
    try {
      const child = spawnSync(process.execPath, [path.join(root, "scripts/run-tests.ts")], { cwd: directory, env, encoding: "utf8" })
      expect(child.status).toBe(1)
      const { names, report } = kept(results)
      expect(report).toContain("Tests left 2 entries")
      for (const secret of [secrets.key, secrets.token]) expect(names.join("\n")).not.toContain(secret)
    } finally {
      clear(directory)
    }
  })

  // Bun prints groups and annotations in GitHub Actions, except to an agent.
  test("explains each failure after its processes and TMPDIR are gone, without credentials", async () => {
    const projects: string[] = []
    try {
      const modes = await Promise.allSettled([explains({ GITHUB_ACTIONS: "" }), explains({ GITHUB_ACTIONS: "true", AGENT: "0" }, ["--preload", "./test/clock.ts"])])
      for (const mode of modes) if (mode.status === "rejected") throw mode.reason
      expect(runLeftovers()).toEqual([])
    } finally {
      projects.forEach(clear)
    }

    async function explains(mode: NodeJS.ProcessEnv, options: string[] = []) {
      const { directory, results, env } = project({
        "failing.test.ts": `${failing}
import { afterAll } from "bun:test"
afterAll(() => fs.writeFileSync("hang-ended", ""))
for (const from = Date.now(); !fs.existsSync("beside-started"); await Bun.sleep(5)) {
  if (Date.now() - from > 30_000) throw new Error("beside.test.ts did not start")
}
`,
        // On some machines the clock that dates files is well behind this one.
        "clock.ts": "const now = performance.now.bind(performance)\nperformance.now = () => now() + 40\n",
        "crash.test.ts": `import { test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { note } from "./diagnostics.js"
test("kills its own process", async () => {
  note("state", "about to stop")
  fs.writeFileSync(os.tmpdir() + "/tmp-of-the-crash.txt", "")
  ${process.platform === "win32" ? "" : writers}
  process.kill(process.pid, "SIGKILL")
})
`,
        "broken.test.ts": `import { missing } from "./not-there.js"\nmissing()\n`,
        // Runs from before the hang until after it, so the report has to name it.
        "beside.test.ts": `import { test } from "bun:test"
import fs from "node:fs"
test("stays running", async () => {
  fs.writeFileSync("beside-started", "")
  while (!fs.existsSync("hang-ended")) await Bun.sleep(5)
}, 40_000)
`,
      })
      projects.push(directory)
      const summary = path.join(directory, "summary.md")
      const runner = spawn(process.execPath, [path.join(root, "scripts/run-tests.ts"), "--parallel=3", "--timeout=5000", ...options], {
        cwd: directory, env: { ...env, ...mode, GITHUB_STEP_SUMMARY: summary }, stdio: ["ignore", "pipe", "pipe"],
      })
      const [stdout, stderr, status] = await Promise.all([
        text(runner.stdout), text(runner.stderr), new Promise((resolve) => runner.once("close", resolve)),
      ])
      const output = stdout + stderr
      expect(status, output).toBe(1)
      expect(output.includes("::group::test")).toBe(mode.GITHUB_ACTIONS === "true")
      const { report, all, read, names } = kept(results)
      if (process.platform !== "win32") {
        const stopped = /^Stopped, because a killed test process had left them running:\n((?: {4}.*\n)+)/m.exec(report)?.[1]
        for (const pid of fs.readFileSync(path.join(directory, "writers.pid"), "utf8").split(" ")) {
          expect(stopped).toMatch(new RegExp(`^    ${pid} `, "m"))
          expect(() => process.kill(Number(pid), 0)).toThrow()
        }
      }

      const child = report.slice(report.indexOf("group (one) sees a child fail"), report.indexOf("group (one) hangs"))
      expect(child).toContain("Rerun: bun test ./test/failing.test.ts -t '^group \\(one\\) sees a child fail$'")
      expect(child).toContain("Expected: 0")
      expect(child).toContain("Received: 3")
      expect(child).toContain("Printed by the test:\n    printed [redacted] [redacted]\n    as JSON {\"key\":\"[redacted]\"}\n")
      expect(child).toMatch(/Output of the run at that point:\n[\s\S]*\(fail\) group \(one\) > sees a child fail/)
      expect(report.match(/Printed by the test:/g)).toHaveLength(1)
      expect(child).toMatch(/Note, process: child:\n\s+status=3 signal=none[\s\S]*child said \[redacted\]/)
      expect(child).toContain("Tests just before it in the file: group (one) passes first")

      const hangStart = report.indexOf("group (one) hangs")
      const hangNext = report.slice(hangStart).search(/\n\d+\. /)
      const hang = report.slice(hangStart, hangNext === -1 ? undefined : hangStart + hangNext)
      expect(hang).toContain("TimeoutError after 5.")
      expect(hang).toContain("In TMPDIR: stray.txt")
      expect(hang).toMatch(/Machine meanwhile: CPU \d+% at most, \d+ MB free at least\./)
      expect(hang).toMatch(/Running beside it: .*test\/beside\.test\.ts \(stays running\)/)

      expect(report).toMatch(/Left in TMPDIR:\n.* file \d+ stray\.txt/)
      expect(report).toMatch(/stray\.txt last changed during: (?:group \(one\) sees a child fail or )?group \(one\) hangs\n/)
      const copy = names.find((name) => name.endsWith("-left/stray.txt"))!
      expect(read(copy)).toBe("written by [redacted] late")

      expect(report).toContain("Test it was running: kills its own process")
      expect(report).toMatch(/test\/crash\.test\.ts - kills its own process[\s\S]*Note, state:\n\s+about to stop/)
      expect(report).toContain("Removed from the TMPDIR of test/crash.test.ts, whose process was killed:\n")
      expect(report).toMatch(/^    tmp-of-the-crash\.txt$/m)
      expect(report).not.toContain("Could not be stopped")
      expect(report).toContain("Cannot find module './not-there.js'")

      // The report reaches whoever has only the log or the job summary.
      expect(output).toContain(`TEST_REPORT_BEGIN\n${report.slice(0, 200)}`)
      expect(output).toContain("TEST_REPORT_END")
      // Parallel bun test writes the case output to stderr, after the runner may
      // already have started the report on the other stream.
      expect(output).toContain(secrets.env)
      expect(output).toContain(secrets.token)
      expect(output).toContain(secrets.key)
      expect(fs.readFileSync(summary, "utf8")).toContain("group (one) sees a child fail")
      for (const secret of Object.values(secrets)) {
        expect(fs.readFileSync(summary, "utf8")).not.toContain(secret)
      }
      expect(names).toEqual(expect.arrayContaining(["report.txt", "output.log", "junit.xml", "run.json"]))
      const about = JSON.parse(read("run.json")) as { settingsPresent: string[]; versions: { bun: string }; fileTimes: Record<string, unknown> }
      expect(all).not.toContain("value&of")
      expect(about.versions.bun).toBe(Bun.version)
      expect(Object.keys(about.fileTimes)).toContain("test/failing.test.ts")
      for (const secret of Object.values(secrets)) {
        expect(names.join("\n")).not.toContain(secret)
        expect(all).not.toContain(secret)
        expect(output.slice(output.indexOf("TEST_REPORT_BEGIN"), output.indexOf("TEST_REPORT_END"))).not.toContain(secret)
      }
    }
  })

  test.skipIf(posixOnly)("is explained, and leaves nothing running, when it was cancelled or stuck", async () => {
    const modes = await Promise.allSettled([
      explains({}, "was cancelled by SIGTERM"),
      explains({}, "was cancelled by SIGTERM", ["--preload", "./test/held.ts"]),
      explains({ CURSOR_TEST_LIMIT_MINUTES: "0.1" }, "was stopped at its 0.1-minute limit"),
    ])
    for (const mode of modes) if (mode.status === "rejected") throw mode.reason
    expect(runLeftovers()).toEqual([])

    async function explains(extra: NodeJS.ProcessEnv, reason: string, options: string[] = []) {
      const { directory, results, env } = project({
        "waits.test.ts": `import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import { note } from "./diagnostics.js"
test("fails before", () => { expect("one").toBe("another") })
test("waits for a peer", async () => {
  const child = spawn("sleep", ["300"])
  const detached = spawn("sleep", ["301"], { detached: true })
  note("peer", "never answered")
  fs.writeFileSync("children.pid", child.pid + " " + detached.pid + " ")
  await new Promise(() => {})
}, 300_000)
`,
        "other.test.ts": `import { afterAll, test } from "bun:test"
import fs from "node:fs"
test("ends", () => {})
afterAll(() => fs.writeFileSync("other.ended", ""))
`,
        // A machine so busy that the runner gets no further than having started
        // the tests: it reads the load right after that.
        "held.ts": `import fs from "node:fs"
import os from "node:os"
const cpus = os.cpus
os.cpus = () => {
  os.cpus = cpus
  for (let waited = 0; waited < 30_000 && !fs.existsSync("cancelled"); waited += 5) Bun.sleepSync(5)
  return cpus()
}
`,
      })
      const runner = spawn(process.execPath, [...options, path.join(root, "scripts/run-tests.ts"), "--parallel=2"], {
        cwd: directory, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"],
      })
      const cancel = () => {
        runner.kill("SIGTERM")
        fs.writeFileSync(path.join(directory, "cancelled"), "")
      }
      const ended = new Promise<number | null>((resolve) => runner.once("close", resolve))
      const started = new Set<number>()
      try {
        let output = ""
        runner.stdout.on("data", (text) => { output += text })
        runner.stderr.on("data", (text) => { output += text })
        const pids = path.join(directory, "children.pid")
        const other = path.join(directory, "other.ended")
        const waiting = () => !fs.existsSync(other) || !fs.existsSync(pids) || !fs.readFileSync(pids, "utf8").endsWith(" ")
        while (runner.exitCode === null && waiting()) await Bun.sleep(10)
        const all = listProcesses()
        for (const { pid } of withDescendants(all.filter(({ pid }) => pid === runner.pid), all)) started.add(pid)
        expect(runner.exitCode, output).toBeNull()
        // Nothing CI would upload holds what Bun writes, not even when the runner is killed too.
        expect(fs.readdirSync(path.join(results, fs.readdirSync(results)[0]!)).sort()).toEqual(["files", "output.log"])
        if (!extra.CURSOR_TEST_LIMIT_MINUTES) cancel()
        expect(await ended, output).toBe(1)
        const { report } = kept(results)
        expect(report).toContain(`the run ${reason} after`)
        // Bun writes no JUnit report then, but the test had failed already.
        expect(report).toMatch(/^1 failure\(s\) in 2 tests/)
        expect(report).toMatch(/1\. test\/waits\.test\.ts - fails before\n[\s\S]*Expected: "another"/)
        expect(report).toMatch(/Running when the run was cut:\n  test\/waits\.test\.ts - waits for a peer[\s\S]*never answered/)
        expect(report).toMatch(/Processes when it was cut:[\s\S]*sleep 300[\s\S]*sleep 301/)
        for (const child of fs.readFileSync(pids, "utf8").trim().split(" ").map(Number)) expect(() => process.kill(child, 0)).toThrow()
      } finally {
        // Its own handler stops everything it started, unless that is what failed.
        cancel()
        await Promise.race([ended, Bun.sleep(5_000)])
        await stopProcesses(() => listProcesses().filter(({ pid }) => started.has(pid)), 5_000)
        clear(directory)
      }
    }
  })
})

test("a passing run leaves nothing, and a kept one is on request", () => {
  const { directory, results, env } = project({ "fine.test.ts": `import { test } from "bun:test"\ntest("fine", () => {})\n` })
  try {
    const run = (extra: NodeJS.ProcessEnv) => spawnSync(process.execPath, [path.join(root, "scripts/run-tests.ts")], {
      cwd: directory, env: { ...env, ...extra }, encoding: "utf8",
    })
    const passed = run({})
    expect(passed.status, passed.stderr).toBe(0)
    expect(passed.stdout).not.toContain("TEST_REPORT_BEGIN")
    expect(fs.existsSync(results)).toBe(false)
    expect(runLeftovers()).toEqual([])
    expect(run({ CURSOR_TEST_KEEP: "1" }).status).toBe(0)
    expect(JSON.parse(kept(results).read("run.json")).result).toBe("passed")

    // The newest ten stay, with whatever else the caller has there.
    const [newest] = fs.readdirSync(results)
    const earlier = Array.from({ length: 11 }, (_, day) => `run-2020-01-${10 + day}T00-00-00-000Z-1`)
    const active = "run-2018-01-01T00-00-00-000Z-2"
    for (const name of [...earlier, "run-2019-notes", active]) fs.mkdirSync(path.join(results, name))
    for (const name of earlier) fs.writeFileSync(path.join(results, name, ".completed"), "")
    expect(run({ CURSOR_TEST_KEEP: "1" }).status).toBe(0)
    const left = fs.readdirSync(results).sort()
    expect(left).toHaveLength(12)
    expect(left.slice(0, 10)).toEqual([active, "run-2019-notes", ...earlier.slice(3)])
    expect(left).toContain(newest!)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("runs in parallel by recorded time unless the caller says otherwise", () => {
  const limits = (cores: number) => testArguments([], "j.xml", cores).slice(1, 3)
  expect(testArguments([], "j.xml", 4)).toEqual([
    "test", "--parallel=6", "--timeout=20000", "--timings=test/timings.json", "--reporter=junit", "--reporter-outfile=j.xml",
  ])
  expect(limits(3)).toEqual(["--parallel=5", "--timeout=20000"])
  expect(limits(1)).toEqual(["--parallel=2", "--timeout=20000"])
  expect(testArguments(["--parallel=2", "--timeout=5000", "./test/a.test.ts"], "j.xml")).toEqual([
    "test", "--timings=test/timings.json", "--reporter=junit", "--reporter-outfile=j.xml", "--parallel=2", "--timeout=5000", "./test/a.test.ts",
  ])
  const scripts = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts
  expect(scripts.test).toBe("bun scripts/run-tests.ts")
  expect(scripts["test:coverage"]).toStartWith("bun scripts/run-tests.ts --coverage ")
  // Bun refuses to start on a malformed file.
  const timings = JSON.parse(fs.readFileSync(path.join(root, "test/timings.json"), "utf8")) as { files: Record<string, number> }
  expect(Object.values(timings.files).every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true)
})

test("every automated run uses the runner and keeps its diagnostics", () => {
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8")
  for (const file of [".github/workflows/ci.yml", ".github/workflows/publish.yml"]) {
    const jobs = read(file).split(/^  (?=[\w-]+:\n)/m).slice(1)
    const testing = jobs.filter((job) => /^ +- name: Test$/m.test(job))
    expect(testing.length).toBeGreaterThan(0)
    for (const job of testing) {
      const step = /- name: Test\n([\s\S]*?)(?=\n +- |$)/.exec(job)![1]!
      expect(step).toContain("bun run ")
      // Tests check the built output wherever a job builds one.
      if (job.includes("- name: Build")) expect(job.indexOf("- name: Build")).toBeLessThan(job.indexOf("- name: Test\n"))
      expect(job).toMatch(/- name: Keep test diagnostics\n +if: \$\{\{ failure\(\) \|\| cancelled\(\) \}\}\n +uses: actions\/upload-artifact@[0-9a-f]{40} /)
      expect(job).toContain("path: test-results/")
      // A step after the upload would lose its report, and so would one whose
      // report stays in the tree that it removes.
      const [before, after] = job.split("- name: Keep test diagnostics\n") as [string, string]
      expect(after).not.toMatch(/bun run test\n|check_unit_tests|test_harness_test/)
      if (before.includes("check_unit_tests")) expect(before).toMatch(/trap check_cleanup EXIT\n[\s\S]*check_open_logs [\s\S]*check_unit_tests/)
    }
    // Only a head without the runner starts `bun test` itself.
    const direct = read(file).split("\n").filter((line) => /^\s*(run: )?bun test\b/.test(line)).map((line) => line.trim())
    expect(direct).toEqual(file.endsWith("ci.yml") ? [
      "bun test --parallel --timings=test/timings.json --coverage --coverage-reporter=lcov",
    ] : [])
  }
  const ci = read(".github/workflows/ci.yml")
  const job = (name: string) => {
    const body = ci.split(/^  (?=[\w-]+:\n)/m).find((entry) => entry.startsWith(`${name}:\n`))
    expect(body, name).toBeDefined()
    return body!
  }
  // Dropping either job would leave Linux as the only full-suite platform.
  expect(job("windows")).toContain("runs-on: windows-latest")
  expect(job("windows")).toContain("bun run test")
  expect(job("macos")).toContain("runs-on: macos-latest")
  expect(job("macos")).toContain("Test the review scripts in the macOS sandbox")
  expect(job("macos")).toContain("check_unit_tests isolated-check check-cancellation review-scripts run-tests")
  expect(read(".gitignore").split("\n")).toContain("test-results/")
})

describe("reading a run", () => {
  test("takes nested names, escapes and file times from the JUnit report", () => {
    const { failures, fileTimes, tests } = readJunit(`<?xml version="1.0"?><testsuites tests="3">
<testsuite name="t/a.test.ts" file="t/a.test.ts" time="1.5"><testsuite name="outer" file="t/a.test.ts"><testsuite name="in &gt; ner" file="t/a.test.ts">
<testcase name="says &quot;no&quot;" file="t/a.test.ts" line="7" time="0.25"><failure type="AssertionError" message="x &lt; y">AssertionError: x &lt; y&#10;  at t/a.test.ts:8:1</failure></testcase>
</testsuite></testsuite><testcase name="fine" file="t/a.test.ts" time="0.1" /></testsuite>
<testsuite name="t/b.test.ts" file="t/b.test.ts" time="0"><testcase name="(worker crashed)" time="0" file="t/b.test.ts"><failure type="Error" message="crashed" /></testcase></testsuite></testsuites>`)
    expect(tests).toBe(3)
    expect([...fileTimes]).toEqual([["t/a.test.ts", 1500], ["t/b.test.ts", 0]])
    expect(failures).toEqual([
      { file: "t/a.test.ts", line: "7", name: `outer in > ner says "no"`, type: "AssertionError", detail: "AssertionError: x < y\n  at t/a.test.ts:8:1", ms: 250 },
      { file: "t/b.test.ts", line: undefined, name: "(worker crashed)", type: "Error", detail: "crashed", ms: 0 },
    ])
  })

  test("finds a test's own output when files are interleaved", () => {
    const log = "t/a.test.ts:\nfirst\n(pass) one [1.00ms]\nmine\n(fail) group > two [2.00ms]\n\nt/b.test.ts:\nother\n(fail) group > two [1.00ms]\n"
    expect(outputOf(printedResults(log), "t/a.test.ts", "group two")).toBe("mine\n(fail) group > two [2.00ms]")
    expect(outputOf(printedResults(log), "t/b.test.ts", "group two")).toBe("other\n(fail) group > two [1.00ms]")
    expect(outputOf(printedResults(log), "t/a.test.ts", "one")).toBe("")
    // Another file finished a test after this one had printed something.
    const split = "t/a.test.ts:\nprinted\nt/b.test.ts:\nother\n(fail) two [1.00ms]\nt/a.test.ts:\nerror\n(fail) two [2.00ms]\n"
    expect(outputOf(printedResults(split), "t/a.test.ts", "two")).toBe("printed\nerror\n(fail) two [2.00ms]")
    expect(outputOf(printedResults(split), "t/b.test.ts", "two")).toBe("other\n(fail) two [1.00ms]")
    const actions = "::group::t\\a.test.ts:\nprinted\n::error file=t/a.test.ts,line=1::two\n(fail) two [2.00ms]\n\n::endgroup::\n"
    expect(outputOf(printedResults(actions), "t/a.test.ts", "two")).toBe("printed\n(fail) two [2.00ms]")
  })

  test("finds the failures of a run that ended before its JUnit report", () => {
    const printed = printedResults("t/a.test.ts:\nwhy\n(fail) outer > one > two [1.50s]\n(pass) three [2.00ms]\nt/b.test.ts:\n(fail) alone\n")
    const logs = [{ file: "t/a.test.ts", pid: 1, events: [{ at: 1, event: "start", test: "outer one > two" }] }]
    const { failures, tests } = readOutput(printed, logs)
    expect(tests).toBe(3)
    // The name as the file's log has it, which is what `-t` matches.
    expect(failures.map(({ file, name, ms }) => [file, name, ms])).toEqual([["t/a.test.ts", "outer one > two", 1500], ["t/b.test.ts", "alone", 0]])
    expect(outputOf(printed, "t/a.test.ts", "outer one > two")).toBe("why\n(fail) outer > one > two [1.50s]")
  })

  test("keeps the events before a line cut short by a killed process", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "file-logs-"))
    try {
      fs.writeFileSync(path.join(directory, "7-1.jsonl"), `{"at":1,"event":"file","file":"t/a.test.ts","pid":7}\n{"at":2,"event":"start","test":"x"}\n{"at":3,"ev`)
      expect(readFileLogs(directory)).toEqual([{ file: "t/a.test.ts", pid: 7, events: [
        { at: 1, event: "file", file: "t/a.test.ts", pid: 7 }, { at: 2, event: "start", test: "x" },
      ] }])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

test("a file keeps its project name when only one of the two paths goes through another name", () => {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-")))
  try {
    const [real, other] = [path.join(directory, "real"), path.join(directory, "other")]
    fs.mkdirSync(path.join(real, "test"), { recursive: true })
    fs.writeFileSync(path.join(real, "test/a.test.ts"), "")
    fs.symlinkSync(real, other, directoryLinkType)
    expect(projectPath(other, path.join(real, "test/a.test.ts"))).toBe("test/a.test.ts")
    expect(projectPath(real, path.join(other, "test", "a.test.ts"))).toBe("test/a.test.ts")
    expect(projectPath(other, path.join(real, "test/gone.test.ts"))).toContain("gone.test.ts")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("only the TMPDIR of a test process is removed", () => {
  const made = (prefix: string, parent = os.tmpdir()) => {
    const directory = fs.mkdtempSync(path.join(parent, prefix))
    fs.mkdirSync(path.join(directory, "real"))
    fs.writeFileSync(path.join(directory, "real", "left.txt"), "")
    return directory
  }
  const [killed, other] = [made("cursor-test-"), made("another-")]
  const nested = made("cursor-test-", other)
  try {
    const log = (file: string, tmp?: unknown) => ({ file, pid: 1, events: [{ at: 1, event: "file", tmp }] })
    const removed = clearAbandoned([log("killed", killed), log("other", other), log("nested", nested), log("none"),
      log("gone", path.join(os.tmpdir(), "cursor-test-gone")), log("up", path.join(os.tmpdir(), "cursor-test-x", "..", ".."))], true)
    expect([...removed]).toEqual([["killed", ["left.txt"]]])
    expect([killed, other, nested].map((directory) => fs.existsSync(directory))).toEqual([false, true, true])
  } finally {
    for (const directory of [killed, other]) fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("nothing is removed that a process may still use", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-test-"))
  try {
    fs.mkdirSync(path.join(directory, "real"))
    fs.writeFileSync(path.join(directory, "real", "in-use.txt"), "")
    const log = { file: "t/a.test.ts", pid: 1, events: [{ at: 1, event: "file", tmp: directory }] }
    const abandoned = clearAbandoned([log], false)
    expect(fs.existsSync(path.join(directory, "real", "in-use.txt"))).toBe(true)
    const text = report({
      command: "bun test", exitCode: 1, signal: null, startedAt: 0, ms: 1, failures: [], fileTimes: new Map(), tests: 0,
      logs: [log], output: "", printed: [], samples: [], recorded: {}, stopped: [], unstopped: ["7 1 7 D 9s writer"], abandoned,
    })
    expect(text).toContain("Could not be stopped, so the files below were kept:\n    7 1 7 D 9s writer\n")
    expect(text).toContain("Still in the TMPDIR of t/a.test.ts, whose process was killed:\n    in-use.txt\n")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("the review harness copies everything the runner imports", () => {
  const imports = (file: string): string[] => [file, ...[...fs.readFileSync(path.join(root, file), "utf8").matchAll(/from "(\.[^"]+)"/g)]
    .flatMap(([, name]) => imports(path.posix.join(path.posix.dirname(file), name!.replace(/\.js$/, ".ts"))))]
  const harness = fs.readFileSync(path.join(root, "scripts/isolated-check.sh"), "utf8")
  const copied = harness.split("\n").filter((line) => /^ +cp .*"\$isolate_contracts\//.test(line)).join("\n")
  const needed = [...new Set(imports("scripts/run-tests.ts"))]
  expect(needed.length).toBeGreaterThan(2)
  expect(needed.filter((file) => !copied.includes(`"$ROOT/${file}"`))).toEqual([])
})

describe("credentials in kept output", () => {
  const pem = ["-----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEAx3", "abcd+/==", "-----END RSA PRIVATE KEY-----"]
  const environment = { SOME_API_KEY: secrets.env, REVIEW_APP_PRIVATE_KEY: "first-line-of-value\nsecond-line-of-value", PLAIN: "an-ordinary-value", SHORT_KEY: "abc", GIT_AUTHOR_NAME: "an-ordinary-value", PROXY_AUTHORIZATION: "a-proxy-login" }
  const text = [
    `a ${secrets.token} b ${secrets.key} c ${secrets.env}`,
    `header Authorization: Bearer ${"x".repeat(40)}`,
    `jwt eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`,
    "before second-line-of-value after",
    `cookie WorkosCursorSessionToken=user_1%3A%3AeyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}; name_${secrets.token}`,
    "through http://someone:pass-word@proxy.example:8080/path and http://proxy.example:8080/a@b",
    "to redis://:pass-word@cache:1 ftp://a:p@ss:word@host https://0123456789abcdef0123@errors.example/1",
    'not ssh://git@host.example/x https://host.example?mail=a@b {"at":"http://host.example:80","by":"a@b"}',
    `basic Authorization: Basic ${"d".repeat(20)}== and basic words stay`,
    `escaped ${JSON.stringify(secrets.env)} and value&amp;of&quot;a&apos;secret&lt;setting`,
    `one line ${pem.join("\\n")} end`,
    ...pem,
    "an-ordinary-value abc stays, and so does crsr_ alone, not a-proxy-login",
    "-----BEGIN PRIVATE KEY----- without a body",
    "the line after it",
  ].join("\n")
  const clean = [
    "a [redacted] b [redacted] c [redacted]",
    "header Authorization: [redacted]",
    "jwt [redacted]",
    "before [redacted] after",
    "cookie WorkosCursorSessionToken=user_1%3A%3A[redacted]; name_[redacted]",
    "through http[redacted]proxy.example:8080/path and http://proxy.example:8080/a@b",
    "to redis[redacted]cache:1 ftp[redacted]host https[redacted]errors.example/1",
    'not ssh://git@host.example/x https://host.example?mail=a@b {"at":"http://host.example:80","by":"a@b"}',
    "basic Authorization: [redacted] and basic words stay",
    'escaped "[redacted]" and [redacted]',
    "one line [redacted] end",
    "[redacted]", "[redacted]", "[redacted]", "[redacted]",
    "an-ordinary-value abc stays, and so does crsr_ alone, not [redacted]",
    "[redacted]",
    "the line after it",
  ].join("\n")

  test("keeps the saved-output limit at 64 Mi characters", () => {
    expect(OUTPUT_LIMIT).toBe(64 * 1024 * 1024)
  })

  test("a long unfinished line cannot fill the saved output or expose part of a credential", () => {
    let saved = ""
    const stream = cleanLines((text) => { saved += text }, environment, 24)
    stream.write("start\n" + "x".repeat(10))
    stream.write(secrets.env)
    stream.write("y".repeat(100) + "\n")
    stream.end()
    expect(saved).toBe("start\n[output limit reached]\n")
  })

  test("are stripped from text and from a stream of lines", () => {
    expect(redactor(environment)(text)).toBe(clean)
    const line = lineRedactor(environment)
    expect(text.split("\n").map(line).join("\n")).toBe(clean)
  })

  test("are stripped when the other stream's text arrives in the middle of one", () => {
    let saved = ""
    const [out, err] = [1, 2].map(() => cleanLines((text) => { saved += text }, environment)) as [ReturnType<typeof cleanLines>, ReturnType<typeof cleanLines>]
    out.write(`a ${secrets.token.slice(0, 8)}`)
    err.write("a warning\n-----BEGIN PRIVATE KEY-----\n")
    out.write(`${secrets.token.slice(8)} b\nplain\n`)
    err.write("MIIEowIBAAKCAQEAx3\nan unfinished line")
    for (const stream of [out, err]) stream.end()
    expect(saved).toBe("a warning\n[redacted]\na [redacted] b\nplain\n[redacted]\nan unfinished line\n")
  })

  test.skipIf(posixOnly)("are stripped wherever a long line is divided", () => {
    const checked = spawnSync("python3", ["-B", "-c", String.raw`
import io, json, os, sys; sys.path.insert(0, sys.argv[1])
import keep_output
# Small parts, so every position is quick to try. One credential is longer than the usual limit.
line, usual = keep_output.LINE_LIMIT, keep_output.CREDENTIAL_LIMIT = 4096, 1024
log, environment = sys.argv[2], {"SOME_API_KEY": "value of a secret setting", "BIG_TOKEN": "Z9" * 750}
def kept(text):
    keep_output.copy(io.BytesIO(text.encode()), None, keep_output.Keeper(log, environment))
    with open(log, encoding="utf-8") as saved: return saved.read()
key = "-----BEGIN RSA PRIVATE KEY-----" + "\\n" + "Ab1+" * 200 + "-----END RSA PRIVATE KEY-----"
wrong = []
url = "https://someone:" + "p4" * 300 + "@proxy.example/x"
for secret in (*environment.values(), "ghp_" + "a1B2c3D4e5F6", key, "Bearer " + "q" * 900, url):
    for edge in (line, 2 * line - 1500, 2 * line - usual, 2 * line, 3 * line - 1500, 3 * line):
        for before in (len(secret), len(secret) - 1, len(secret) // 2, len(secret) // 4, 1, 0):
            text = ("x " * edge)[:edge - before - 1] + " " + secret + " " + "tail " * 2000 + "\nnext\n"
            if kept(text) != keep_output.Redactor(environment).text(text): wrong.append([secret[:12], edge, before])
endless = "Bearer " + "q" * 40000
print(json.dumps([wrong, kept(endless + "\nafter\n"), kept("x" * 30000) == "x" * 30000 + "\n", kept("é" * 20001) == "é" * 20001 + "\n"]))
os.unlink(log)
`, path.join(root, "scripts/lib"), path.join(os.tmpdir(), "divided.log")], { encoding: "utf8" })
    expect(checked.status, checked.stderr).toBe(0)
    expect(JSON.parse(checked.stdout)).toEqual([[], "[redacted]\nafter\n", true, true])
  })

  test.skipIf(posixOnly)("are stripped the same way by the shell harness, which keeps both ends of a long output", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "keep-output-"))
    try {
      const log = path.join(directory, "step.log")
      const run = spawnSync("python3", ["-B", path.join(root, "scripts/lib/keep_output.py"), log], {
        input: `${text}\n`, encoding: "utf8", env: { PATH: process.env.PATH, ...environment },
      })
      expect(run.status, run.stderr).toBe(0)
      // The caller still sees the output as it was.
      expect(run.stdout).toBe(`${text}\n`)
      expect(fs.readFileSync(log, "utf8")).toBe(`${clean}\n`)
      const bounded = spawnSync("python3", ["-B", "-c", `
import sys; sys.path.insert(0, sys.argv[1])
import keep_output
keeper = keep_output.Keeper(sys.argv[2], {}, head=20, tail=20)
for number in range(1000): keeper.write(b"line %d\\n" % number)
keeper.close()
`, path.join(root, "scripts/lib"), log], { encoding: "utf8" })
      expect(bounded.status, bounded.stderr).toBe(0)
      expect(fs.readFileSync(log, "utf8")).toMatch(/^line 0\nline 1\nline 2\n\n\[\d+ characters left out here\]\n\nline 998\nline 999\n$/)
      // A terminal that is gone does not end the saved copy.
      const unseen = spawnSync("python3", ["-B", "-c", `
import io, sys; sys.path.insert(0, sys.argv[1])
import keep_output
class Gone:
    def write(self, data): raise OSError(5, "Input/output error")
keep_output.copy(io.BytesIO(b"one\\ntwo\\n"), Gone(), keep_output.Keeper(sys.argv[2], {}))
`, path.join(root, "scripts/lib"), log], { encoding: "utf8" })
      expect(unseen.status, unseen.stderr).toBe(0)
      expect(fs.readFileSync(log, "utf8")).toBe("one\ntwo\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
