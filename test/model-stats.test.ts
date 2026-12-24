import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { posixOnly } from "./platform.js"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/lib/model-stats.py")
// Sanitized sample events for each supported OpenCode major.
const fixture1 = path.join(root, "test/fixtures/model-stats/opencode-1.x.jsonl")
const fixture2 = path.join(root, "test/fixtures/model-stats/opencode-2.x.jsonl")
// The row OpenCode 2.6.6 stored for a summary Cursor wrote (session_message.data), sanitized.
const compactionRow = path.join(root, "test/fixtures/model-stats/opencode-2.x-compaction.json")

type ModelStatsRecord = {
  call: string
  categories: Record<string, number>
  labels: Record<string, string>
  missing_categories: string[]
  model: string
  role: string
  run: string
  scenario: string
  script: string
  source: string
  steps: number
  steps_missing: number
  usage: string
  session_usage?: string
  reported_total?: number
}

function run(args: string[], cwd = root) {
  return spawnSync("python3", [script, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  })
}

function record(jsonl: string, stdout: string, extra: string[]) {
  const result = run(["record", "--jsonl", jsonl, "--stdout", stdout, ...extra])
  expect(result.status, result.stdout + result.stderr).toBe(0)
}

function readRecords(jsonl: string): ModelStatsRecord[] {
  return fs
    .readFileSync(jsonl, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ModelStatsRecord)
}

function categorySum(statsLine: string): number {
  const value = (name: string) => {
    const match = statsLine.match(new RegExp(`(?:^| )${name}=(-?\\d+(?:\\.\\d+)?)`))
    return match ? Number(match[1]) : 0
  }
  return value("input") + value("output") + value("reasoning") + value("cache_read") + value("cache_write")
}

function line(stdout: string, scope: string, field?: string) {
  const found = stdout
    .trim()
    .split("\n")
    .find((item) => item.startsWith(`MODEL_STATS scope=${scope}`) && (field === undefined || item.includes(field)))
  expect(found, stdout).toBeTruthy()
  return found!
}

test("recorded OpenCode 1.x and 2.x step_finish events keep every reported category", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const classic = path.join(dir, "classic.jsonl")
    const modern = path.join(dir, "modern.jsonl")
    record(classic, fixture1, ["--script", "compaction-eval", "--role", "plant", "--model", "opencode/hy4-flash-free", "--call", "plant-0", "--label", "major=1", "--scenario", "s2", "--run", "1"])
    record(modern, fixture2, ["--script", "live-test", "--role", "reply", "--model", "cursor/composer-2.5", "--call", "reply", "--label", "major=2", "--scenario", "pong", "--run", "1"])
    const first = readRecords(classic)[0]
    const second = readRecords(modern)[0]
    expect(first.usage).toBe("present")
    expect(first.source).toBe("stdout")
    expect(first.script).toBe("compaction-eval")
    expect(first.role).toBe("plant")
    expect(first.model).toBe("opencode/hy4-flash-free")
    expect(first.labels).toEqual({ major: "1" })
    expect(first.categories).toEqual({
      cache_read: 0,
      cache_write: 0,
      input: 7623,
      output: 3,
      reasoning: 14,
      total: 7640,
    })
    expect(first.missing_categories).toEqual([])
    expect(second.usage).toBe("present")
    expect(second.role).toBe("reply")
    expect(second.model).toBe("cursor/composer-2.5")
    expect(second.categories).toEqual({
      cache_read: 3584,
      cache_write: 0,
      input: 2754,
      output: 3,
      reasoning: 14,
      total: 6355,
    })
    expect(second).not.toHaveProperty("reported_total")
    expect(first).toMatchObject({ reported_total: 7640 })
    expect(second.missing_categories).toEqual([])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a provider-reported total stays beside the category sum", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const stdout = path.join(dir, "call.out")
    fs.writeFileSync(
      stdout,
      JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          tokens: { total: 1, input: 10, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
        },
      }) + "\n",
    )
    const jsonl = path.join(dir, "model-stats.jsonl")
    record(jsonl, stdout, ["--script", "live-test", "--role", "reply", "--model", "cursor/default", "--call", "reply", "--scenario", "pong", "--run", "1"])
    const call = readRecords(jsonl)[0]
    expect(call.categories.total).toBe(24)
    expect(call).toMatchObject({ reported_total: 1 })
    const report = run(["report", "--jsonl", jsonl])
    expect(report.status, report.stderr).toBe(0)
    const total = line(report.stdout, "total")
    expect(total).toContain("total=24")
    expect(categorySum(total)).toBe(24)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a stream with no step_finish is missing usage and is not counted as zero", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const stdout = path.join(dir, "call.out")
    const kept = fs
      .readFileSync(fixture2, "utf8")
      .split("\n")
      .filter((line) => line.trim() && !line.includes('"step_finish"'))
      .join("\n")
    fs.writeFileSync(stdout, kept + "\n")
    const jsonl = path.join(dir, "model-stats.jsonl")
    record(jsonl, stdout, ["--script", "compaction-eval", "--role", "compact", "--model", "cursor/composer-2.5", "--call", "compact", "--label", "major=2", "--scenario", "s2", "--run", "1"])
    const record0 = readRecords(jsonl)[0]
    expect(record0.usage).toBe("missing")
    expect(record0.categories).toEqual({})
    expect(record0.steps_missing).toBe(1)
    expect(JSON.stringify(record0.categories)).not.toContain("0")
    const report = run(["report", "--jsonl", jsonl])
    expect(report.status, report.stderr).toBe(0)
    expect(report.stdout).toContain("MODEL_STATS record=")
    expect(report.stdout).toContain("scope=role")
    expect(report.stdout).toContain("missing_calls=1")
    expect(report.stdout).toContain("input=missing")
    expect(report.stdout).toContain("output=missing")
    expect(report.stdout).toContain("reasoning=missing")
    expect(report.stdout).toContain("cache_read=missing")
    expect(report.stdout).toContain("cache_write=missing")
    expect(report.stdout).toContain("total=missing")
    expect(report.stdout).not.toContain("input=0")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("an omitted category stays missing while a reported zero stays zero", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const event = JSON.parse(fs.readFileSync(fixture2, "utf8").trim().split("\n")[2]) as {
      part: { tokens: Record<string, unknown> }
    }
    delete event.part.tokens.reasoning
    event.part.tokens.audio = 9
    const stdout = path.join(dir, "call.out")
    fs.writeFileSync(stdout, JSON.stringify(event) + "\n")
    const jsonl = path.join(dir, "model-stats.jsonl")
    record(jsonl, stdout, ["--script", "compaction-eval", "--role", "grader", "--model", "opencode/big-pickle", "--call", "grader-1", "--label", "major=2", "--scenario", "s2", "--run", "1"])
    const call = readRecords(jsonl)[0]
    expect(call.categories.cache_write).toBe(0)
    expect(call.categories.audio).toBe(9)
    expect(call.categories).not.toHaveProperty("reasoning")
    expect(call.categories.total).toBe(
      call.categories.input + call.categories.output + call.categories.cache_read + call.categories.cache_write,
    )
    expect(call.missing_categories).toContain("reasoning")
    const report = run(["report", "--jsonl", jsonl])
    expect(report.stdout).toContain("cache_write=0")
    expect(report.stdout).toContain("cache_write_missing=0")
    expect(report.stdout).toContain("reasoning=missing")
    expect(report.stdout).toContain("audio=9")
    expect(report.stdout).not.toContain("reasoning=0")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("read and write name input and output, and cache read and write stay separate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const stdout = path.join(dir, "call.out")
    fs.writeFileSync(
      stdout,
      JSON.stringify({
        type: "step_finish",
        part: { type: "step-finish", tokens: { read: 5, write: 6, cache: { read: 7, write: 8 } } },
      }) + "\n",
    )
    const jsonl = path.join(dir, "model-stats.jsonl")
    record(jsonl, stdout, ["--script", "live-test", "--role", "reply", "--model", "cursor/default", "--call", "reply", "--scenario", "pong", "--run", "1"])
    expect(readRecords(jsonl)[0].categories).toEqual({
      cache_read: 7,
      cache_write: 8,
      input: 5,
      output: 6,
      total: 26,
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("steps in one call add, and a started step without usage stays missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const doubled = fs.readFileSync(fixture2, "utf8") + fs.readFileSync(fixture2, "utf8")
    const stdout = path.join(dir, "call.out")
    fs.writeFileSync(stdout, doubled)
    const jsonl = path.join(dir, "model-stats.jsonl")
    record(jsonl, stdout, ["--script", "compaction-eval", "--role", "plant", "--model", "cursor/composer-2.5", "--call", "plant-0", "--label", "major=2", "--scenario", "s1", "--run", "1"])
    expect(readRecords(jsonl)[0].categories).toMatchObject({ input: 5508, cache_read: 7168, output: 6, reasoning: 28, cache_write: 0 })
    const extra = JSON.parse(fs.readFileSync(fixture2, "utf8").trim().split("\n")[0]) as object
    fs.appendFileSync(stdout, JSON.stringify(extra) + "\n")
    const partial = path.join(dir, "partial.jsonl")
    record(partial, stdout, ["--script", "compaction-eval", "--role", "plant", "--model", "cursor/composer-2.5", "--call", "plant-1", "--label", "major=2", "--scenario", "s1", "--run", "1"])
    const call = readRecords(partial)[0]
    expect(call.usage).toBe("partial")
    expect(call.steps).toBe(2)
    expect(call.steps_missing).toBe(1)
    expect(call.categories.input).toBe(5508)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("label subtotals and the final total do not turn a missing call into zero", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const results = path.join(dir, "results")
    const runs = [
      ["major-2/s2/run-1/model-stats.jsonl", fixture2, ["--script", "compaction-eval", "--role", "plant", "--model", "cursor/composer-2.5", "--call", "plant-0", "--label", "major=2", "--scenario", "s2", "--run", "1"]],
      ["major-2/s2/run-1/model-stats.jsonl", path.join(dir, "missing.out"), ["--script", "compaction-eval", "--role", "compact", "--model", "cursor/composer-2.5", "--call", "compact", "--label", "major=2", "--scenario", "s2", "--run", "1"]],
      ["major-2/s2/run-1/model-stats.jsonl", fixture1, ["--script", "compaction-eval", "--role", "grader", "--model", "opencode/big-pickle", "--call", "grader-1", "--label", "major=2", "--scenario", "s2", "--run", "1"]],
      ["major-1/s2/run-1/model-stats.jsonl", fixture1, ["--script", "compaction-eval", "--role", "follow-up", "--model", "cursor/composer-2.5", "--call", "reply", "--label", "major=1", "--scenario", "s2", "--run", "1"]],
    ] as const
    fs.writeFileSync(path.join(dir, "missing.out"), "")
    for (const [relative, stdout, extra] of runs) {
      const jsonl = path.join(results, relative)
      fs.mkdirSync(path.dirname(jsonl), { recursive: true })
      record(jsonl, stdout, [...extra])
    }
    const report = run(["report", "--root", results])
    expect(report.status, report.stderr).toBe(0)
    const text = report.stdout
    expect(text.match(/MODEL_STATS record=/g)?.length).toBe(4)
    const roleCompact = line(text, "role", "role=compact")
    expect(roleCompact).toContain("missing_calls=1")
    expect(roleCompact).toContain("input=missing")
    expect(roleCompact).not.toContain("input=0")
    const roleGrader = line(text, "role", "role=grader")
    expect(roleGrader).toContain("calls=1")
    expect(roleGrader).toContain("input=7623")
    const major2 = line(text, "major", "major=2")
    expect(major2).toContain("calls=3")
    expect(major2).toContain("missing_calls=1")
    expect(major2).toContain("input=10377")
    expect(major2).toContain("total=13995")
    expect(major2).toContain("total_missing=0")
    const major1 = line(text, "major", "major=1")
    expect(major1).toContain("input=7623")
    expect(major1).toContain("missing_calls=0")
    const total = line(text, "total")
    expect(total).toContain("calls=4")
    expect(total).toContain("missing_calls=1")
    expect(total).toContain("input=18000")
    expect(total).toContain("cache_read=3584")
    expect(total).toContain("output=9")
    expect(total).toContain("reasoning=42")
    expect(total).toContain("cache_write=0")
    expect(total).toContain("total=21635")
    expect(total).toContain("total_missing=0")
    expect(total).not.toContain("input=0")
    expect(categorySum(total)).toBe(21635)
    expect(categorySum(major2)).toBe(13995)
    expect(categorySum(line(text, "major", "major=1"))).toBe(7640)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a 2.x compaction row supplies usage only when stdout has none", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const db = path.join(dir, "opencode.db")
    const created = spawnSync(
      "python3",
      [
        "-c",
        `import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("create table session_message (session_id text, type text, data text, seq integer)")
con.execute("insert into session_message values ('s','assistant',?,1)", (sys.argv[2],))
con.execute("insert into session_message values ('s','compaction',?,2)", (sys.argv[3],))
con.execute("insert into session_message values ('other','compaction',?,3)", (sys.argv[2],))
con.commit()`,
        db,
        JSON.stringify({ tokens: { input: 99, output: 9, reasoning: 9, cache: { read: 9, write: 9 } } }),
        JSON.stringify({ tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 4, write: 0 } } }),
      ],
      { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
    )
    expect(created.status, created.stderr).toBe(0)
    const empty = path.join(dir, "empty.out")
    fs.writeFileSync(empty, "")
    const recovered = path.join(dir, "recovered.jsonl")
    const labels = ["--script", "compaction-eval", "--role", "compact", "--model", "cursor/default", "--call", "compact", "--label", "major=2", "--scenario", "s1", "--run", "1"]
    const sessionUsage = (database: string, before: number | null = null) => [
      ...labels, "--session-db", database, "--host-major", "2", "--session-marker", JSON.stringify(["s", before]),
    ]
    record(recovered, empty, sessionUsage(db, 1))
    const call = readRecords(recovered)[0]
    expect(call.usage).toBe("present")
    expect(call.source).toBe("session")
    expect(call.session_usage).toBe("used")
    expect(call.categories).toEqual({ cache_read: 4, cache_write: 0, input: 10, output: 2, reasoning: 1, total: 17 })
    expect(call.categories.input).not.toBe(99)

    const stale = path.join(dir, "stale.jsonl")
    record(stale, empty, sessionUsage(db, 2))
    expect(readRecords(stale)[0]).toMatchObject({ usage: "missing", session_usage: "no-compaction-row" })

    const bare = path.join(dir, "bare.db")
    const bareCreated = spawnSync(
      "python3",
      [
        "-c",
        `import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("create table session_message (session_id text, type text, data text, seq integer)")
con.execute("insert into session_message values ('s','assistant',?,1)", (sys.argv[2],))
con.execute("insert into session_message values ('s','compaction','{}',2)")
con.commit()`,
        bare,
        JSON.stringify({ tokens: { input: 99, output: 1, reasoning: 1, cache: { read: 1, write: 1 } } }),
      ],
      { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
    )
    expect(bareCreated.status, bareCreated.stderr).toBe(0)
    const untouched = path.join(dir, "untouched.jsonl")
    record(untouched, empty, sessionUsage(bare))
    const missed = readRecords(untouched)[0]
    expect(missed.usage).toBe("missing")
    expect(missed.categories).toEqual({})
    expect(missed.session_usage).toBe("no-tokens")

    const zeros = path.join(dir, "zeros.db")
    const zerosCreated = spawnSync(
      "python3",
      [
        "-c",
        `import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("create table session_message (session_id text, type text, data text, seq integer)")
con.execute("insert into session_message values ('s','compaction',?,1)", (sys.argv[2],))
con.commit()`,
        zeros,
        JSON.stringify({ tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
      ],
      { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
    )
    expect(zerosCreated.status, zerosCreated.stderr).toBe(0)
    const zeroJsonl = path.join(dir, "zeros.jsonl")
    record(zeroJsonl, empty, sessionUsage(zeros))
    const zeroCall = readRecords(zeroJsonl)[0]
    expect(zeroCall.usage).toBe("present")
    expect(zeroCall.categories.input).toBe(0)
    expect(zeroCall.categories.cache_read).toBe(0)
    expect(zeroCall.categories.total).toBe(0)

    const kept = path.join(dir, "kept.jsonl")
    record(kept, fixture2, sessionUsage(db))
    expect(readRecords(kept)[0].source).toBe("stdout")
    expect(readRecords(kept)[0].categories.input).toBe(2754)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a completed 2.x summary stored without tokens is unreported, neither missing nor zero", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const stored = JSON.parse(fs.readFileSync(compactionRow, "utf8")) as Record<string, unknown>
    expect(stored).not.toHaveProperty("tokens")
    const empty = path.join(dir, "empty.out")
    fs.writeFileSync(empty, "")
    const jsonl = path.join(dir, "calls.jsonl")
    const compact = (row: Record<string, unknown>, call: string, into = jsonl) => {
      const db = path.join(dir, `${call}.db`)
      const created = spawnSync("python3", ["-c", `import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("create table session_message (session_id text, type text, data text, seq integer)")
con.execute("insert into session_message values ('s','compaction',?,1)", (sys.argv[2],))
con.commit()`, db, JSON.stringify(row)], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } })
      expect(created.status, created.stderr).toBe(0)
      record(into, empty, ["--script", "live-compaction", "--role", "compact", "--call", call, "--label", "major=2",
        "--session-db", db, "--host-major", "2", "--session-marker", JSON.stringify(["s", null])])
      return readRecords(into).at(-1)!
    }
    expect(compact(stored, "filler")).toMatchObject({
      usage: "unreported", session_usage: "unreported", source: "session", steps: 0, steps_missing: 0, categories: {},
    })
    record(jsonl, fixture2, ["--script", "live-compaction", "--role", "recall", "--call", "recall", "--label", "major=2"])
    const total = line(run(["report", "--jsonl", jsonl]).stdout, "total")
    expect(total).toContain("calls=2 missing_calls=0 partial_calls=0 unreported_calls=1 steps_missing=0")
    // Only the counted call is in the sums, and it lacks no category.
    expect(total).toContain("input=2754 input_missing=0")
    expect(categorySum(total)).toBe(2754 + 3 + 14 + 3584)

    // Anything less than a completed row without a token object is still a missing call.
    const others = path.join(dir, "others.jsonl")
    for (const [call, row] of Object.entries({
      running: { ...stored, status: "running" },
      failed: { ...stored, status: "failed" },
      unreadable: { ...stored, tokens: {} },
    })) expect(compact(row, call, others)).toMatchObject({ usage: "missing", session_usage: "no-tokens" })
    expect(line(run(["report", "--jsonl", others]).stdout, "total")).toContain("missing_calls=3 partial_calls=0 unreported_calls=0")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test.skipIf(posixOnly)("the bounded wait returns when a later step_finish is written", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-stats-"))
  try {
    const stdout = path.join(dir, "call.out")
    fs.writeFileSync(stdout, fs.readFileSync(fixture2, "utf8").split("\n")[0] + "\n")
    const waited = spawnSync(
      "bash",
      [
        "test/fixtures/model-stats-wait.sh",
        stdout,
        "3",
        fixture2,
      ],
      { cwd: root, encoding: "utf8" },
    )
    expect(waited.status, waited.stderr).toBe(0)
    const textOnly = path.join(dir, "text-only.out")
    fs.writeFileSync(textOnly, JSON.stringify({ type: "text", part: { type: "text", text: "step_finish" } }) + "\n")
    const timed = spawnSync(
      "bash",
      ["test/fixtures/model-stats-wait.sh", textOnly, "0.4"],
      { cwd: root, encoding: "utf8" },
    )
    expect(timed.status).toBe(1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("every OpenCode harness script records through the generic module", () => {
  const evalSource = fs.readFileSync(path.join(root, "scripts/compaction-eval.sh"), "utf8")
  expect(evalSource).toContain("record_call plant")
  expect(evalSource).toContain("record_call compact")
  expect(evalSource).toContain("record_call follow-up")
  expect(evalSource).toContain("record_call grader")
  expect(evalSource).toContain('one_run_work "$scenario" "$run_dir" "$plant_model" || status=$?')
  expect(evalSource).toContain("token_report || status=$?")
  expect(evalSource).toContain('model_stats_report --root "$out"')
  expect(evalSource).toContain("run_until_compaction")
  expect(evalSource).toContain("--script compaction-eval")
  expect(evalSource).not.toContain("eval-tokens.py")
  expect(evalSource).not.toContain("--scopes scenario,major,grader,total")
  const live = fs.readFileSync(path.join(root, "scripts/live-test.sh"), "utf8")
  expect(live).toContain("--script live-test")
  expect(live).toContain("print_live_stats")
  const compaction = fs.readFileSync(path.join(root, "scripts/live-compaction.sh"), "utf8")
  expect(compaction).toContain("--script live-compaction")
  expect(compaction).toContain("model_stats_wait_finish")
  expect(compaction).toContain('model_stats_report --jsonl "$run_home/model-stats.jsonl"')
  expect(fs.existsSync(path.join(root, "scripts/eval-tokens.py"))).toBe(false)
})
