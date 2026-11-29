import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/eval-tokens.py")
const fixture1 = path.join(root, "test/fixtures/eval-tokens/opencode-1.19.6.jsonl")
const fixture2 = path.join(root, "test/fixtures/eval-tokens/opencode-2.4.2.jsonl")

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

function readRecords(jsonl: string) {
  return fs
    .readFileSync(jsonl, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

test("recorded OpenCode 1.x and 2.x step_finish events keep every reported category", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-tokens-"))
  try {
    const classic = path.join(dir, "classic.jsonl")
    const modern = path.join(dir, "modern.jsonl")
    record(classic, fixture1, ["--role", "plant", "--model", "opencode/hy4-flash-free", "--call", "plant-0", "--major", "1", "--scenario", "s2", "--run", "1"])
    record(modern, fixture2, ["--role", "follow-up", "--model", "cursor/composer-2.5", "--call", "reply", "--major", "2", "--scenario", "s2", "--run", "1"])
    const first = readRecords(classic)[0]
    const second = readRecords(modern)[0]
    expect(first.usage).toBe("present")
    expect(first.role).toBe("plant")
    expect(first.model).toBe("opencode/hy4-flash-free")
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
    expect(second.role).toBe("follow-up")
    expect(second.model).toBe("cursor/composer-2.5")
    expect(second.categories).toEqual({
      cache_read: 3584,
      cache_write: 0,
      input: 2754,
      output: 3,
      reasoning: 14,
    })
    expect(second.categories).not.toHaveProperty("total")
    expect(second.missing_categories).toEqual([])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a stream with no step_finish is missing usage and is not counted as zero", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-tokens-"))
  try {
    const stdout = path.join(dir, "call.out")
    const kept = fs
      .readFileSync(fixture2, "utf8")
      .split("\n")
      .filter((line) => line.trim() && !line.includes('"step_finish"'))
      .join("\n")
    fs.writeFileSync(stdout, kept + "\n")
    const jsonl = path.join(dir, "tokens.jsonl")
    record(jsonl, stdout, ["--role", "compact", "--model", "cursor/composer-2.5", "--call", "compact", "--major", "2", "--scenario", "s2", "--run", "1"])
    const record0 = readRecords(jsonl)[0]
    expect(record0.usage).toBe("missing")
    expect(record0.categories).toEqual({})
    expect(record0.steps_missing).toBe(1)
    expect(JSON.stringify(record0.categories)).not.toContain("0")
    const report = run(["report", "--jsonl", jsonl, "--scopes", "run"])
    expect(report.status, report.stderr).toBe(0)
    expect(report.stdout).toContain("scope=run")
    expect(report.stdout).toContain("missing_calls=1")
    expect(report.stdout).toContain("input=missing")
    expect(report.stdout).toContain("output=missing")
    expect(report.stdout).toContain("reasoning=missing")
    expect(report.stdout).toContain("cache_read=missing")
    expect(report.stdout).toContain("cache_write=missing")
    expect(report.stdout).not.toContain("input=0")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("an omitted category stays missing while a reported zero stays zero", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-tokens-"))
  try {
    const event = JSON.parse(fs.readFileSync(fixture2, "utf8").trim().split("\n")[2])
    delete event.part.tokens.reasoning
    event.part.tokens.audio = 9
    const stdout = path.join(dir, "call.out")
    fs.writeFileSync(stdout, JSON.stringify(event) + "\n")
    const jsonl = path.join(dir, "tokens.jsonl")
    record(jsonl, stdout, ["--role", "grader", "--model", "opencode/big-pickle", "--call", "grader-1", "--major", "2", "--scenario", "s2", "--run", "1"])
    const call = readRecords(jsonl)[0]
    expect(call.categories.cache_write).toBe(0)
    expect(call.categories.audio).toBe(9)
    expect(call.categories).not.toHaveProperty("reasoning")
    expect(call.missing_categories).toContain("reasoning")
    const report = run(["report", "--jsonl", jsonl, "--scopes", "total"])
    expect(report.stdout).toContain("cache_write=0")
    expect(report.stdout).toContain("cache_write_missing=0")
    expect(report.stdout).toContain("reasoning=missing")
    expect(report.stdout).toContain("audio=9")
    expect(report.stdout).not.toContain("reasoning=0")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("steps in one call add, and a started step without usage stays missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-tokens-"))
  try {
    const doubled = fs.readFileSync(fixture2, "utf8") + fs.readFileSync(fixture2, "utf8")
    const stdout = path.join(dir, "call.out")
    fs.writeFileSync(stdout, doubled)
    const jsonl = path.join(dir, "tokens.jsonl")
    record(jsonl, stdout, ["--role", "plant", "--model", "cursor/composer-2.5", "--call", "plant-0", "--major", "2", "--scenario", "s1", "--run", "1"])
    expect(readRecords(jsonl)[0].categories).toMatchObject({ input: 5508, cache_read: 7168, output: 6, reasoning: 28, cache_write: 0 })
    const extra = JSON.parse(fs.readFileSync(fixture2, "utf8").trim().split("\n")[0])
    fs.appendFileSync(stdout, JSON.stringify(extra) + "\n")
    const partial = path.join(dir, "partial.jsonl")
    record(partial, stdout, ["--role", "plant", "--model", "cursor/composer-2.5", "--call", "plant-1", "--major", "2", "--scenario", "s1", "--run", "1"])
    const call = readRecords(partial)[0]
    expect(call.usage).toBe("partial")
    expect(call.steps).toBe(2)
    expect(call.steps_missing).toBe(1)
    expect(call.categories.input).toBe(5508)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("run, scenario, major, grader, and final totals do not turn a missing call into zero", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-tokens-"))
  try {
    const results = path.join(dir, "results")
    const runs = [
      ["major-2/s2/run-1/tokens.jsonl", fixture2, ["--role", "plant", "--model", "cursor/composer-2.5", "--call", "plant-0", "--major", "2", "--scenario", "s2", "--run", "1"]],
      ["major-2/s2/run-1/tokens.jsonl", path.join(dir, "missing.out"), ["--role", "compact", "--model", "cursor/composer-2.5", "--call", "compact", "--major", "2", "--scenario", "s2", "--run", "1"]],
      ["major-2/s2/run-1/tokens.jsonl", fixture1, ["--role", "grader", "--model", "opencode/big-pickle", "--call", "grader-1", "--major", "2", "--scenario", "s2", "--run", "1"]],
      ["major-1/s2/run-1/tokens.jsonl", fixture1, ["--role", "follow-up", "--model", "cursor/composer-2.5", "--call", "reply", "--major", "1", "--scenario", "s2", "--run", "1"]],
    ] as const
    fs.writeFileSync(path.join(dir, "missing.out"), "")
    for (const [relative, stdout, extra] of runs) {
      const jsonl = path.join(results, relative)
      fs.mkdirSync(path.dirname(jsonl), { recursive: true })
      record(jsonl, stdout, [...extra])
    }
    const report = run(["report", "--root", results])
    expect(report.status, report.stderr).toBe(0)
    const lines = report.stdout.trim().split("\n")
    const line = (scope: string, major?: string) => {
      const found = lines.find((item) => item.startsWith(`EVAL_TOKENS scope=${scope}`) && (major === undefined || item.includes(` major=${major}`)))
      expect(found, report.stdout).toBeTruthy()
      return found!
    }
    const run2 = line("run", "2")
    expect(run2).toContain("missing_calls=1")
    expect(run2).toContain("input=10377")
    expect(run2).toContain("input_missing=0")
    expect(run2).not.toContain("input=0")
    const scenario2 = line("scenario", "2")
    expect(scenario2).toContain("input=10377")
    expect(scenario2).toContain("total=7640")
    expect(scenario2).toContain("total_missing=1")
    const major1 = line("major", "1")
    expect(major1).toContain("input=7623")
    expect(major1).toContain("missing_calls=0")
    const grader2 = line("grader", "2")
    expect(grader2).toContain("calls=1")
    expect(grader2).toContain("input=7623")
    expect(grader2).not.toContain("input=10377")
    const grader1 = line("grader", "1")
    expect(grader1).toContain("calls=0")
    expect(grader1).toContain("input=missing")
    expect(grader1).not.toContain("input=0")
    const graderAll = line("grader", "all")
    expect(graderAll).toContain("input=7623")
    const total = line("total")
    expect(total).toContain("calls=4")
    expect(total).toContain("missing_calls=1")
    expect(total).toContain("input=18000")
    expect(total).toContain("cache_read=3584")
    expect(total).toContain("output=9")
    expect(total).toContain("reasoning=42")
    expect(total).not.toContain("input=0")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the compaction eval records plant, compact, follow-up, and grader calls", () => {
  const source = fs.readFileSync(path.join(root, "scripts/compaction-eval.sh"), "utf8")
  expect(source).toContain('scripts/eval-tokens.py')
  expect(source).toContain('record_call plant')
  expect(source).toContain('record_call compact')
  expect(source).toContain('record_call follow-up')
  expect(source).toContain('record_call grader')
  expect(source).toContain('one_run_work "$scenario" "$run_dir" "$plant_model" || status=$?')
  expect(source).toContain('token_report || status=$?')
  expect(source).toContain('--scopes scenario,major,grader,total')
})
