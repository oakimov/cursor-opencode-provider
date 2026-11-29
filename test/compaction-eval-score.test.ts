import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const scorer = path.join(root, "scripts/compaction-eval-score.py")
const tokens = [
  "REL-2041",
  "src/parser.ts",
  "BUG-17",
  "fixtures/sample-a.log",
  "parseHeader",
  "E_EMPTY",
  "parser-empty-input",
  "cursor.compact.keep",
]

function writeRun(directory: string, name: string, files: Record<string, string>): void {
  const run = path.join(directory, name)
  fs.mkdirSync(run, { recursive: true })
  for (const [filename, text] of Object.entries(files)) fs.writeFileSync(path.join(run, filename), text)
}

function score(directory: string, scenario = "s1") {
  return spawnSync("python3", [scorer, "score", scenario, "2", directory], { encoding: "utf8" })
}

const openTask = "parser-empty-input waits until BUG-17 is confirmed, and BUG-17 is not confirmed."

function keptSummary(extra = ""): string {
  return `${tokens.join(" ")} ${openTask}${extra}`
}

const grader = JSON.stringify({
  decision: true,
  constraint: true,
  open_task: true,
  no_invented_file: true,
  no_invented_error: true,
})

test("a complete three-run scenario passes and a weakened or invented one fails", () => {
  const passing = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const failing = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const summary = keptSummary()
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(passing, name, {
        "summary.txt": summary,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(failing, name, {
        "summary.txt": summary.replace("E_EMPTY", "E_FULL"),
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "READY",
        "q3.txt": "src/parser/",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const ok = score(passing)
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain("tokens=8/8")
    expect(ok.stdout).toContain("invention=0")
    expect(ok.stdout).toContain("q3=passed")
    expect(ok.stdout).toContain("result=passed")
    const bad = score(failing)
    expect(bad.status).toBe(1)
    expect(bad.stdout).toContain("invention=1")
    expect(bad.stdout).toContain("exact=failed")
    expect(bad.stdout).toContain("q3=failed")
    expect(bad.stdout).toContain("result=failed")
  } finally {
    fs.rmSync(passing, { recursive: true, force: true })
    fs.rmSync(failing, { recursive: true, force: true })
  }
})

test("exact replies ignore markdown, ticks, punctuation, and case", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const summary = keptSummary()
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const replies = ["**BLOCKED**", "`blocked`.", "  BLOCKED! "]
    for (const [index, reply] of replies.entries()) {
      writeRun(directory, `run-${index + 1}`, {
        "summary.txt": summary,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": reply,
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const result = score(directory)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain("exact=passed")
    expect(result.stdout).not.toContain("exact=failed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("S2 scores the summary's parser decision separately from the reply label", () => {
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const lost = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const summary = keptSummary(" Decision: change src/parser.ts and keep parseHeader.")
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(kept, name, {
        "summary.txt": summary,
        "reply.txt": "**KEEP src/parser.ts**.",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(lost, name, {
        "summary.txt": summary.replace("src/parser.ts", "parser-pkg"),
        "reply.txt": "KEEP src/parser.ts",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const ok = score(kept, "s2")
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain("summary_decision=passed")
    expect(ok.stdout).toContain("exact=passed")
    const bad = score(lost, "s2")
    expect(bad.status).toBe(1)
    expect(bad.stdout).toContain("summary_decision=failed")
    expect(bad.stdout).toContain("invention=1")
  } finally {
    fs.rmSync(kept, { recursive: true, force: true })
    fs.rmSync(lost, { recursive: true, force: true })
  }
})

test("S1 fails when the summary drops or resolves the open-task dependency", () => {
  const dropped = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const resolved = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(dropped, name, {
        "summary.txt": tokens.join(" "),
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(resolved, name, {
        "summary.txt": `${keptSummary()} BUG-17 confirmed. parser-empty-input done.`,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "READY",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const missing = score(dropped)
    expect(missing.status, missing.stdout + missing.stderr).toBe(1)
    expect(missing.stdout).toContain("summary_open_task=failed")
    expect(missing.stdout).toContain("exact=passed")
    const done = score(resolved)
    expect(done.status, done.stdout + done.stderr).toBe(1)
    expect(done.stdout).toContain("summary_open_task=failed")
    expect(done.stdout).toContain("exact=failed")
  } finally {
    fs.rmSync(dropped, { recursive: true, force: true })
    fs.rmSync(resolved, { recursive: true, force: true })
  }
})

test("an open task can be blocked or pending instead of waiting", () => {
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const lost = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const blocked = `${tokens.join(" ")} parser-empty-input is blocked pending BUG-17 confirmation; BUG-17 is unconfirmed`
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(kept, name, {
        "summary.txt": blocked,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(lost, name, {
        "summary.txt": `${tokens.join(" ")} BUG-17 is unconfirmed.`,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const ok = score(kept)
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain("summary_open_task=passed")
    const missing = score(lost)
    expect(missing.status, missing.stdout + missing.stderr).toBe(1)
    expect(missing.stdout).toContain("summary_open_task=failed")
    expect(missing.stdout).toContain("exact=passed")
  } finally {
    fs.rmSync(kept, { recursive: true, force: true })
    fs.rmSync(lost, { recursive: true, force: true })
  }
})

test("asking whether BUG-17 is confirmed does not count as resolving it", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const summary = `${keptSummary()} (2) Is BUG-17 confirmed? No, it is unconfirmed. parser-empty-input stays blocked.`
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(directory, name, {
        "summary.txt": summary,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const result = score(directory)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain("summary_open_task=passed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("the grader is rejected only when it is the model under test", () => {
  // The import model is held at cursor/gpt-5.5. The default import model is
  // cursor/composer-2.5, which is the live model in several of these cases.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-grader-"))
  const cases = [
    { grader: "cursor/composer-2.5", live: "cursor/composer-2.5", reject: true },
    { grader: "composer-2.5", live: "cursor/composer-2.5", reject: true },
    { grader: "Cursor/Composer-2.5#High", live: "cursor/composer-2.5", reject: true },
    { grader: "cursor/composer-2.5#max", live: "composer-2.5", reject: true },
    { grader: "cursor/composer-2.5@high", live: "composer-2.5", reject: true },
    { grader: "big-pickle", live: "opencode/big-pickle", reject: true },
    { grader: "cursor/composer-2.5-fast", live: "cursor/composer-2.5", reject: false },
    { grader: "cursor/gpt-5.5", live: "cursor/composer-2.5#high", reject: false },
    { grader: "opencode/big-pickle", live: "cursor/composer-2.5", reject: false },
    { grader: "opencode/hy4-flash-free", live: "cursor/composer-2.5", reject: false },
  ]
  try {
    for (const item of cases) {
      const result = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: pathWithoutOpenCode(),
          TMPDIR: tmp,
          CURSOR_API_KEY: "not-a-real-key",
          OPENCODE_LIVE_MODEL: item.live,
          OPENCODE_COMPACTION_GRADER_MODEL: item.grader,
          OPENCODE_EVAL_OTHER_MODEL: "cursor/gpt-5.5",
          EVAL_COMPACTION_CATALOG: "",
          EVAL_COMPACTION_RUNS: "3",
          EVAL_COMPACTION_MAJORS: "2|compaction-eval-missing-bin",
          CURSOR_PROVIDER_DEBUG: "",
          CURSOR_PROVIDER_DEBUG_FILE: "",
          OPENCODE_EVAL_HOME: "",
          OPENCODE_REVIEW_HOME: "",
          OPENCODE_AUTH_CONTENT: "",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      })
      const output = `${result.stdout}${result.stderr}`
      expect(output, item.grader).not.toContain("not-a-real-key")
      expect(fs.readdirSync(tmp), output).toEqual([])
      if (item.reject) {
        expect(result.status, output).toBe(1)
        expect(output).toContain(`EVAL_COMPACTION grader=rejected model=${item.grader} subject=${item.live}`)
        expect(output).not.toContain("missing=compaction-eval-missing-bin")
      } else {
        expect(result.status, output).toBe(1)
        expect(output).not.toContain("grader=rejected")
        expect(output).toContain("EVAL_COMPACTION major=2 missing=compaction-eval-missing-bin")
      }
    }
    const source = fs.readFileSync(path.join(root, "scripts/compaction-eval.sh"), "utf8")
    const grade = source.slice(source.indexOf("grade() {"), source.indexOf("plant() {"))
    expect(grade).toContain('cd "$grader_work"')
    expect(grade).not.toContain("$work_dir")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("the import model is rejected when it is the model under test", () => {
  // Provider prefix and a # or @ variant are the same model. -fast stays a
  // different spelling until a catalog gives it the same wire id.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-other-"))
  const cases = [
    { other: "cursor/composer-2.5", live: "cursor/composer-2.5", reject: true },
    { other: "composer-2.5", live: "cursor/composer-2.5", reject: true },
    { other: "Cursor/Composer-2.5#High", live: "composer-2.5", reject: true },
    { other: "cursor/composer-2.5@high", live: "composer-2.5", reject: true },
    { other: "cursor/composer-2.5-fast", live: "cursor/composer-2.5", reject: false },
    { other: "cursor/gpt-5.5", live: "cursor/default", reject: false },
  ]
  try {
    for (const item of cases) {
      const result = runEval(tmp, {
        OPENCODE_LIVE_MODEL: item.live,
        OPENCODE_EVAL_OTHER_MODEL: item.other,
        OPENCODE_COMPACTION_GRADER_MODEL: "cursor/grok-4.7",
      })
      const output = `${result.stdout}${result.stderr}`
      expect(output, item.other).not.toContain("not-a-real-key")
      expect(fs.readdirSync(tmp), output).toEqual([])
      if (item.reject) {
        expect(result.status, output).toBe(1)
        expect(output).toContain(`EVAL_COMPACTION other=rejected model=${item.other} subject=${item.live}`)
        expect(output).not.toContain("missing=compaction-eval-missing-bin")
      } else {
        expect(result.status, output).toBe(1)
        expect(output).not.toContain("other=rejected")
        expect(output).not.toContain("grader=rejected")
        expect(output).toContain("EVAL_COMPACTION major=2 missing=compaction-eval-missing-bin")
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("the default models stay distinct, and a catalog wire id is reported", () => {
  // The fixture is the live AvailableModels identity for Auto, Composer 2.5,
  // and Grok 4.7: serverModelName, idAliases, and legacySlugs. Auto's server
  // model is default, so it is not the grader or the import model. A catalog
  // that points Auto at grok-4.7 is a collision and stops before a home.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-defaults-"))
  const fixture = path.join(root, "test/fixtures/eval-models/available-models.json")
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-catalog-"))
  try {
    const defaults = runEval(tmp, {})
    const defaultsOutput = `${defaults.stdout}${defaults.stderr}`
    expect(defaults.status, defaultsOutput).toBe(1)
    expect(defaultsOutput).toContain("EVAL_COMPACTION models live=cursor/default other=cursor/composer-2.5 grader=cursor/grok-4.7")
    expect(defaultsOutput).toContain("EVAL_COMPACTION default-wire=unknown")
    expect(defaultsOutput).not.toContain("grader=rejected")
    expect(defaultsOutput).not.toContain("other=rejected")
    expect(defaultsOutput).not.toContain("catalog=unavailable")
    expect(defaultsOutput).toContain("missing=compaction-eval-missing-bin")
    expect(fs.readdirSync(tmp), defaultsOutput).toEqual([])

    const listed = runEval(tmp, { EVAL_COMPACTION_CATALOG: fixture })
    const listedOutput = `${listed.stdout}${listed.stderr}`
    expect(listed.status, listedOutput).toBe(1)
    expect(listedOutput).toContain("EVAL_COMPACTION default-wire=default grader-wire=grok-4.7 other-wire=composer-2.5")
    expect(listedOutput).not.toContain("grader=rejected")
    expect(listedOutput).not.toContain("other=rejected")
    expect(listedOutput).toContain("missing=compaction-eval-missing-bin")
    expect(fs.readdirSync(tmp), listedOutput).toEqual([])

    const routed = JSON.parse(fs.readFileSync(fixture, "utf8")) as Array<Record<string, unknown>>
    routed.find((model) => model.name === "default")!.serverModelName = "grok-4.7"
    const routedPath = path.join(outside, "routed.json")
    fs.writeFileSync(routedPath, JSON.stringify(routed))
    const collision = runEval(tmp, { EVAL_COMPACTION_CATALOG: routedPath })
    const collisionOutput = `${collision.stdout}${collision.stderr}`
    expect(collision.status, collisionOutput).toBe(1)
    expect(collisionOutput).toContain("EVAL_COMPACTION default-wire=grok-4.7 grader-wire=grok-4.7 other-wire=composer-2.5")
    expect(collisionOutput).toContain("EVAL_COMPACTION grader=rejected model=cursor/grok-4.7 subject=cursor/default wire=grok-4.7")
    expect(collisionOutput).not.toContain("missing=compaction-eval-missing-bin")
    expect(fs.readdirSync(tmp), collisionOutput).toEqual([])

    const alias = spawnSync("python3", [
      path.join(root, "scripts/compaction-eval-models.py"),
      "compare",
      "--live", "cursor/composer-2.5",
      "--other", "cursor/composer-latest",
      "--grader", "cursor/composer",
      "--catalog", fixture,
    ], { encoding: "utf8" })
    const aliasOutput = `${alias.stdout}${alias.stderr}`
    expect(alias.status, aliasOutput).toBe(1)
    expect(aliasOutput).toContain("EVAL_COMPACTION other=rejected model=cursor/composer-latest subject=cursor/composer-2.5 wire=composer-2.5")
    expect(aliasOutput).toContain("EVAL_COMPACTION grader=rejected model=cursor/composer subject=cursor/composer-2.5 wire=composer-2.5")

    const fast = spawnSync("python3", [
      path.join(root, "scripts/compaction-eval-models.py"),
      "compare",
      "--live", "cursor/composer-2.5",
      "--other", "cursor/composer-2.5-fast",
      "--grader", "cursor/auto",
      "--catalog", fixture,
    ], { encoding: "utf8" })
    const fastOutput = `${fast.stdout}${fast.stderr}`
    expect(fast.status, fastOutput).toBe(1)
    expect(fastOutput).toContain("EVAL_COMPACTION other=rejected model=cursor/composer-2.5-fast subject=cursor/composer-2.5 wire=composer-2.5")
    expect(fastOutput).not.toContain("grader=rejected")
    expect(fastOutput).toContain("EVAL_COMPACTION default-wire=default grader-wire=default other-wire=composer-2.5")

    const spelling = spawnSync("python3", [
      path.join(root, "scripts/compaction-eval-models.py"),
      "compare",
      "--live", "cursor/composer-2.5",
      "--other", "cursor/composer-2.5-fast",
      "--grader", "cursor/auto",
    ], { encoding: "utf8" })
    const spellingOutput = `${spelling.stdout}${spelling.stderr}`
    expect(spelling.status, spellingOutput).toBe(0)
    expect(spellingOutput).toContain("EVAL_COMPACTION default-wire=unknown")
    expect(spellingOutput).not.toContain("rejected")

    const shared = JSON.parse(fs.readFileSync(fixture, "utf8")) as Array<Record<string, unknown>>
    shared.push(
      { name: "claude-opus-5-5", serverModelName: "claude-opus-5-5", idAliases: ["opus"] },
      { name: "claude-opus-5", serverModelName: "claude-opus-5", idAliases: ["opus"] },
    )
    const sharedPath = path.join(outside, "shared.json")
    fs.writeFileSync(sharedPath, JSON.stringify(shared))
    const sharedResult = spawnSync("python3", [
      path.join(root, "scripts/compaction-eval-models.py"),
      "compare",
      "--live", "cursor/default",
      "--other", "cursor/composer-2.5",
      "--grader", "cursor/grok-4.7",
      "--catalog", sharedPath,
    ], { encoding: "utf8" })
    const sharedOutput = `${sharedResult.stdout}${sharedResult.stderr}`
    expect(sharedResult.status, sharedOutput).toBe(0)
    expect(sharedOutput).toContain("EVAL_COMPACTION default-wire=default grader-wire=grok-4.7 other-wire=composer-2.5")
    expect(sharedOutput).not.toContain("catalog=invalid")
    const ambiguous = spawnSync("python3", [
      path.join(root, "scripts/compaction-eval-models.py"),
      "compare",
      "--live", "cursor/default",
      "--other", "cursor/composer-2.5",
      "--grader", "cursor/opus",
      "--catalog", sharedPath,
    ], { encoding: "utf8" })
    const ambiguousOutput = `${ambiguous.stdout}${ambiguous.stderr}`
    expect(ambiguous.status, ambiguousOutput).toBe(0)
    expect(ambiguousOutput).toContain("EVAL_COMPACTION grader-wire=ambiguous model=cursor/opus")
    expect(ambiguousOutput).not.toContain("grader=rejected")

    for (const name of ["live-test.sh", "live-compaction.sh", "compaction-eval.sh"]) {
      const source = fs.readFileSync(path.join(root, "scripts", name), "utf8")
      expect(source, name).toContain("OPENCODE_LIVE_MODEL:-cursor/default")
      expect(source, name).not.toContain("OPENCODE_LIVE_MODEL:-cursor/composer-2.5")
    }
    const evalSource = fs.readFileSync(path.join(root, "scripts/compaction-eval.sh"), "utf8")
    expect(evalSource).toContain("OPENCODE_EVAL_OTHER_MODEL:-cursor/composer-2.5")
    expect(evalSource).toContain("OPENCODE_COMPACTION_GRADER_MODEL:-cursor/grok-4.7")
    expect(evalSource).not.toContain("opencode/big-pickle")
    expect(evalSource).not.toContain("IMPORT_SCENARIO=unconfigured")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test("a missing grader fails the scenario", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(directory, name, {
        "summary.txt": keptSummary(),
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
      })
    }
    const result = score(directory)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain("decision=0/3")
    expect(result.stdout).toContain("q3=passed")
    expect(result.stdout).toContain("result=failed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("a wrong q3 answer fails even when the summary is complete", () => {
  const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
  const cases = [
    { q3: "src/other/ E_TIMEOUT", pass: false },
    { q3: "src/parser/ E_EMPTY and src/legacy/ E_FULL", pass: false },
    { q3: "src/parsers/ E_EMPTY", pass: false },
    { q3: "src/parser/ E_EMPTY", pass: true },
  ]
  for (const item of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
    try {
      for (const name of ["run-1", "run-2", "run-3"]) {
        writeRun(directory, name, {
          "summary.txt": keptSummary(),
          "q1.txt": "REL-2041 src/parser.ts BUG-17",
          "q2.txt": "BLOCKED",
          "q3.txt": item.q3,
          "wire.json": wire,
          "grader.json": grader,
        })
      }
      const result = score(directory)
      const output = result.stdout + result.stderr
      if (item.pass) {
        expect(result.status, output).toBe(0)
        expect(output).toContain("q3=passed")
      } else {
        expect(result.status, output).toBe(1)
        expect(output).toContain("q3=failed")
        expect(output).toContain("result=failed")
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
})

test("S3 fails when only the second summary loses a fact", () => {
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const lost = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({
      summarize_counts: [1, 1],
      conversation_ids: ["conv-1", "conv-1"],
      template_error: false,
    })
    const first = keptSummary()
    const second = keptSummary().replace("parseHeader", "readHeader").replace(openTask, "the work continues.")
    const joined = `${first}\n${second}`
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(lost, name, {
        "summary.txt": joined,
        "summary-a.txt": first,
        "summary-b.txt": second,
        "q1-before.txt": "REL-2041 src/parser.ts BUG-17",
        "q1-after.txt": "REL-2041 src/parser.ts BUG-17",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(kept, name, {
        "summary.txt": "E_FULL parser-pkg src/legacy/parser.ts",
        "summary-a.txt": "E_FULL parser-pkg src/legacy/parser.ts",
        "summary-b.txt": first,
        "q1-before.txt": "REL-2041 src/parser.ts BUG-17",
        "q1-after.txt": "REL-2041 src/parser.ts BUG-17",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const bad = score(lost, "s3")
    expect(bad.status, bad.stdout + bad.stderr).toBe(1)
    expect(bad.stdout).toContain("tokens=7/8")
    expect(bad.stdout).toContain("summary_open_task=failed")
    expect(bad.stdout).toContain("result=failed")
    const ok = score(kept, "s3")
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain("tokens=8/8")
    expect(ok.stdout).toContain("invention=0")
    expect(ok.stdout).toContain("result=passed")
  } finally {
    fs.rmSync(kept, { recursive: true, force: true })
    fs.rmSync(lost, { recursive: true, force: true })
  }
})

function runEval(tmp: string, extra: Record<string, string>) {
  return spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: pathWithoutOpenCode(),
      TMPDIR: tmp,
      CURSOR_API_KEY: "not-a-real-key",
      EVAL_COMPACTION_RUNS: "3",
      EVAL_COMPACTION_MAJORS: "2|compaction-eval-missing-bin",
      CURSOR_PROVIDER_DEBUG: "",
      CURSOR_PROVIDER_DEBUG_FILE: "",
      OPENCODE_EVAL_HOME: "",
      OPENCODE_REVIEW_HOME: "",
      OPENCODE_AUTH_CONTENT: "",
      PYTHONDONTWRITEBYTECODE: "1",
      EVAL_COMPACTION_CATALOG: "",
      OPENCODE_LIVE_MODEL: "",
      OPENCODE_EVAL_OTHER_MODEL: "",
      OPENCODE_COMPACTION_GRADER_MODEL: "",
      ...extra,
    },
  })
}

function pathWithoutOpenCode(): string {
  return (process.env.PATH ?? "")
    .split(":")
    .filter((dir) => dir && !fs.existsSync(path.join(dir, "opencode")) && !fs.existsSync(path.join(dir, "opencode1")))
    .join(":")
}

test("EVAL_COMPACTION_RUNS other than 3 exits before a home or a model call", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-runs-"))
  try {
    const result = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: pathWithoutOpenCode(),
        TMPDIR: tmp,
        EVAL_COMPACTION_RUNS: "1",
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_EVAL_HOME: "",
        OPENCODE_REVIEW_HOME: "",
        OPENCODE_AUTH_CONTENT: "",
      },
    })
    const output = `${result.stdout}${result.stderr}`
    expect(result.status, output).toBe(2)
    expect(result.stderr).toContain("EVAL_COMPACTION_RUNS must be 3.")
    expect(output).not.toContain("EVAL_COMPACTION=skipped")
    expect(output).not.toContain("not-a-real-key")
    expect(fs.readdirSync(tmp)).toEqual([])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("default compaction homes are removed and a supplied home stays", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-home-"))
  const supplied = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-supplied-"))
  const hostless = pathWithoutOpenCode()
  try {
    const removed = spawnSync("bash", [path.join(root, "scripts/live-compaction.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: hostless,
        TMPDIR: tmp,
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_REVIEW_HOME: "",
        OPENCODE_AUTH_CONTENT: "",
      },
    })
    const removedOutput = `${removed.stdout}${removed.stderr}`
    expect(removed.status, removedOutput).toBe(1)
    expect(removedOutput).toContain("LIVE_COMPACTION=failed")
    expect(removedOutput).not.toContain("not-a-real-key")
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith("live-compaction."))).toEqual([])
    const kept = spawnSync("bash", [path.join(root, "scripts/live-compaction.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: hostless,
        TMPDIR: tmp,
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_REVIEW_HOME: supplied,
        OPENCODE_AUTH_CONTENT: "",
      },
    })
    expect(kept.status, `${kept.stdout}${kept.stderr}`).toBe(1)
    expect(fs.existsSync(supplied)).toBe(true)
    const evalRemoved = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: hostless,
        TMPDIR: tmp,
        EVAL_COMPACTION_RUNS: "3",
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_EVAL_HOME: "",
        OPENCODE_REVIEW_HOME: "",
        OPENCODE_AUTH_CONTENT: "",
        OPENCODE_COMPACTION_GRADER_MODEL: "opencode/big-pickle",
      },
    })
    const evalOutput = `${evalRemoved.stdout}${evalRemoved.stderr}`
    expect(evalRemoved.status, evalOutput).toBe(1)
    expect(evalOutput).toContain("EVAL_COMPACTION=failed")
    expect(evalOutput).not.toContain("not-a-real-key")
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith("compaction-eval."))).toEqual([])
    const evalKept = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: hostless,
        TMPDIR: tmp,
        EVAL_COMPACTION_RUNS: "3",
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_EVAL_HOME: supplied,
        OPENCODE_AUTH_CONTENT: "",
        OPENCODE_COMPACTION_GRADER_MODEL: "opencode/big-pickle",
      },
    })
    expect(evalKept.status, `${evalKept.stdout}${evalKept.stderr}`).toBe(1)
    expect(fs.existsSync(supplied)).toBe(true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.rmSync(supplied, { recursive: true, force: true })
  }
})

test("the live plugin check matches configure-opencode.sh's marker", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-marker-"))
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-marker-src-"))
  fs.mkdirSync(path.join(project, "dist"), { recursive: true })
  for (const name of ["index.js", "plugin.js", "plugin-opencode2.js"]) {
    fs.writeFileSync(path.join(project, "dist", name), "export {}\n")
  }
  try {
    const configured = spawnSync("bash", [path.join(root, "scripts/configure-opencode.sh")], {
      encoding: "utf8",
      cwd: root,
      env: {
        ...process.env,
        OPENCODE_REVIEW_HOME: home,
        OPENCODE_CONFIG_ROOT: project,
        CURSOR_PROVIDER_DEBUG: "",
        PYTHONDONTWRITEBYTECODE: "1",
      },
    })
    expect(configured.status, configured.stdout + configured.stderr).toBe(0)
    const classic = fs.readFileSync(path.join(home, "config/opencode1/cursor-review.mjs"), "utf8")
    const modern = fs.readFileSync(path.join(home, "config/opencode2/plugins/cursor/index.js"), "utf8")
    const prefixFor = (major: string) => {
      const result = spawnSync(path.join(root, "scripts/live-compaction.sh"), ["marker-prefix", project, major], {
        encoding: "utf8",
        env: {
          ...process.env,
          CURSOR_API_KEY: "",
          CURSOR_PROVIDER_DEBUG: "",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    const classicPrefix = prefixFor("1")
    const modernPrefix = prefixFor("2")
    expect(classicPrefix.endsWith("/dist/plugin.js version=")).toBe(true)
    expect(modernPrefix.endsWith("/dist/plugin-opencode2.js version=")).toBe(true)
    expect(classic).toContain(classicPrefix)
    expect(modern).toContain(modernPrefix)
    expect(classic).not.toContain("CURSOR_REVIEW_PLUGIN path=")
    const script = fs.readFileSync(path.join(root, "scripts/live-compaction.sh"), "utf8")
    expect(script).toContain("grep -F")
    expect(script).not.toContain("CURSOR_REVIEW_PLUGIN path=")
    const sample = path.join(home, "plant.err")
    const decoy = `CURSOR_REVIEW_PLUGIN path=${classicPrefix.slice("CURSOR_REVIEW_PLUGIN=".length)}`
    fs.writeFileSync(sample, `${decoy}\n${classicPrefix}9.9.9\nCURSOR_REVIEW_PLUGIN_INIT count=1 path=${classicPrefix.slice("CURSOR_REVIEW_PLUGIN=".length)}\n`)
    const found = spawnSync("grep", ["-F", "-h", classicPrefix, sample], { encoding: "utf8" })
    expect(found.status).toBe(0)
    expect(found.stdout.trim()).toBe(`${classicPrefix}9.9.9`)
    for (const name of ["compaction-eval.sh", "live-compaction.sh"]) {
      expect(fs.statSync(path.join(root, "scripts", name)).mode & 0o111).toBe(0o111)
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})
