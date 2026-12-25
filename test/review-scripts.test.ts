import { describe, expect, it, setDefaultTimeout } from "bun:test"
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { decodeStructEntriesToJson } from "../src/protocol/struct.js"
import { noteProcess } from "./diagnostics.js"
import { posixOnly } from "./platform.js"
import { systemPath } from "./system-path.js"

// Each case spawns Python, Bash or Git several times; Bun's 5 s default fails
// under ordinary machine load, unevenly across cases.
setDefaultTimeout(30_000)

const root = path.resolve(import.meta.dir, "..")
const SYSTEM_PATH = systemPath()
const secret = "crsr_" + "testsecretvalue"

type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; input?: string }
type RunResult = { status: number; stdout: string; stderr: string }

function spawnOptions(options: RunOptions) {
  return {
    cwd: options.cwd ?? root,
    encoding: "utf8" as const,
    env: { ...(options.env ?? process.env), PYTHONDONTWRITEBYTECODE: "1" },
    input: options.input,
  }
}

function runResult(result: SpawnSyncReturns<string>): RunResult {
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  }
}

/** Runs a program with its own argv; shells go through `bash`. */
function run(command: string, args: string[], options: RunOptions = {}): RunResult {
  return runResult(noteProcess([command, ...args].join(" "), spawnSync(command, args, spawnOptions(options))))
}

/**
 * Runs bash. Its arguments may be read as shell code, so paths reach a script
 * through `cwd` or `env`, never through `args`.
 */
function bash(args: string[], options: RunOptions & { shell?: "bash" | "/bin/bash" } = {}): RunResult {
  return runResult(noteProcess(["bash", ...args].join(" "), spawnSync(options.shell ?? "bash", args, spawnOptions(options))))
}

function without(names: string[], extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra }
  for (const name of names) delete env[name]
  return env
}

function textEvent(text: string): string {
  return JSON.stringify({ type: "text", part: { type: "text", text } })
}

function hostKernel(): string {
  return spawnSync("uname", ["-s"], { encoding: "utf8" }).stdout.trim()
}

function selectedPython(): string {
  const result = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" })
  const found = (result.stdout || "").trim()
  if (result.status !== 0 || !found.startsWith("/")) throw new Error(result.stderr || "python3 is required")
  return found
}

function writeTimeoutAdapter(file: string, python: string): void {
  fs.writeFileSync(
    file,
    `#!${python}
import os, subprocess, sys
seconds = float(sys.argv[1])
log = os.environ.get("TIMEOUT_LOG")
if log:
    with open(log, "a", encoding="utf-8") as handle:
        handle.write(" ".join(sys.argv[1:]) + "\\n")
command = sys.argv[2:]
try:
    completed = subprocess.run(command, timeout=seconds)
except subprocess.TimeoutExpired:
    raise SystemExit(124)
raise SystemExit(completed.returncode)
`,
  )
  fs.chmodSync(file, 0o755)
}

function reply(stdout: string, code: string | number = 0): { status: number; output: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-reply-"))
  const stdoutPath = path.join(directory, "stdout")
  const stderrPath = path.join(directory, "stderr")
  fs.writeFileSync(stdoutPath, stdout)
  fs.writeFileSync(stderrPath, "")
  try {
    const result = run(
      "python3",
      [path.join(root, "scripts/live-reply.py"), stdoutPath, stderrPath, String(code), "cursor/composer-2.5"],
      { env: { ...process.env, CURSOR_API_KEY: secret } },
    )
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

describe("live MCP scenario", () => {
  it("rejects each way a provider can disagree with the host's placement", () => {
    const result = run("python3", ["-B", "-c", `
import copy, runpy
scenario = runpy.run_path("scripts/live-mcp.py")
check = scenario["check_placement"]
prefix = scenario["PREFIX_HOST"]
servers = {"opencode": ["read", "execute"], "direct_docs": ["echo", prefix]}
good = {"offered": servers, "catalog": servers,
        "rules": "servers such as \`direct_docs\` " + scenario["EXECUTE_RULE"]}
peer = ["read", "execute", "direct_docs_echo", prefix]
check(good, peer, ["direct_docs"], True)
def changed(edit):
    run = copy.deepcopy(good)
    edit(run)
    return run
flat = {"opencode": ["read", "direct_docs_echo", prefix, "execute"]}
for case, tools in (
        # A tool moved onto every provider's list.
        (good, [*peer, "nested_echo"]), (good, ["read", "direct_docs_echo", prefix]),
        # Lost, extra or misplaced for Cursor alone.
        (changed(lambda run: run.update(offered=flat)), peer),
        (changed(lambda run: run.update(catalog=flat)), peer),
        (changed(lambda run: run["offered"].update(nested=["echo"])), peer),
        (changed(lambda run: run["offered"]["opencode"].append("denied_echo")), peer),
        (changed(lambda run: run["catalog"]["opencode"].remove("execute")), peer),
        (changed(lambda run: run["catalog"].update(direct_docs=["echo"])), peer),
        # Rules that miss a route or name a server without direct tools.
        (changed(lambda run: run.update(rules="\`direct_docs\`")), peer),
        (changed(lambda run: run.update(rules=scenario["EXECUTE_RULE"])), peer),
        (changed(lambda run: run.update(rules=good["rules"] + " \`nested\`")), peer)):
    try:
        check(case, tools, ["direct_docs"], True)
    except scenario["Failure"]:
        continue
    raise AssertionError((case, tools))
`])
    expect(result.status, result.stderr).toBe(0)
  })

  it("requires every call's result from its own server", () => {
    const result = run("python3", ["-B", "-c", `
import runpy
scenario = runpy.run_path("scripts/live-mcp.py")
check = scenario["check_results"]
ok = {"ok": True, "text": "nested received two"}
check({"results": [ok]}, [["nested received"]])
for results in ([], [ok, ok], [{**ok, "ok": False}], [{**ok, "text": "direct.docs received two"}]):
    try:
        check({"results": results}, [["nested received"]])
    except scenario["Failure"]:
        continue
    raise AssertionError(results)
`])
    expect(result.status, result.stderr).toBe(0)
  })

  it("writes string arguments that the provider decodes as Cursor's", () => {
    const result = run("node", ["--input-type=module", "-e", `
      import { stringArgs } from "./scripts/lib/cursor-frames.mjs"
      console.log(JSON.stringify(stringArgs({ code: "return 1", text: "é" }).map((entry) => entry.toString("hex"))))
    `])
    expect(result.status, result.stderr).toBe(0)
    const entries = (JSON.parse(result.stdout) as string[]).map((entry) => new Uint8Array(Buffer.from(entry, "hex")))
    expect(Buffer.from(entries[1]!).toString("hex")).toBe("0a047465787412041a02c3a9")
    expect(decodeStructEntriesToJson(entries)).toEqual({ code: "return 1", text: "é" })
  })
})

describe("live error scenario", () => {
  it("distinguishes a host retry after output from a provider reopening its Run", () => {
    const result = run("python3", ["-B", "-c", `
import runpy
scenario = runpy.run_path("scripts/live-error.py")
check = scenario["check_host_retry"]
failed = "recovery: interrupted hostSessionId=test sessionId=first attempt=0 barrier=output-only checkpoint=false"
done = "recovery: pump-complete hostSessionId=test sessionId=second attempt=0 closed=true"
reopen = "recovery: reopened hostSessionId=test previousSessionId=first"
check("\\n".join([failed, reopen.replace("=test ", "=other "), done]), "test")
for events in ([done, failed], [failed, reopen, done], [failed, done.replace("attempt=0", "attempt=1")],
               [failed.replace("output-only", "none"), done], [failed, done.replace("=test ", "=other ")]):
    try:
        check("\\n".join(events), "test")
    except scenario["Failure"]:
        continue
    raise AssertionError(events)
`])
    expect(result.status, result.stderr).toBe(0)
  })

  it("requires a cut Run to be rebuilt from its completed host results", () => {
    const result = run("python3", ["-B", "-c", `
import runpy
scenario = runpy.run_path("scripts/live-error.py")
check = scenario["check_history_rebuild"]
held = "recovery: history-check hostSessionId=test sessionId=first reason=completed-tool-results execs=1 results=1 pending=0"
opened = "recovery: reopened hostSessionId=test previousSessionId=first sessionId=second kind=rebase reason=completed-tool-results"
other = held.replace("=test ", "=other ").replace("completed-tool-results", "opaque-activity")
check("\\n".join([other, held, held, opened]), "test")
spilled = held.replace("results=1", "spillWrites=1 results=1")
check("\\n".join([spilled, opened]), "test", 1)
for events, spills in (([spilled, opened], 0), ([held, opened], 1)):
    try:
        check("\\n".join(events), "test", spills)
    except scenario["Failure"]:
        continue
    raise AssertionError((events, spills))
for events in ([], [opened], [held], [opened, held], [held.replace("first", "other"), opened],
               [held, opened.replace("second", "first")], [held.replace("execs=1", "execs=0"), opened],
               [held, held.replace("completed-tool-results", "opaque-activity"), opened],
               [held, opened, opened.replace("kind=rebase", "kind=resume")],
               [held, opened.replace("=test ", "=other ")], [held, opened, opened],
               [held, opened.replace("kind=rebase reason=completed-tool-results", "kind=resume reason=checkpoint")]):
    try:
        check("\\n".join(events), "test")
    except scenario["Failure"]:
        continue
    raise AssertionError(events)
`])
    expect(result.status, result.stderr).toBe(0)
  })

  it("has the stand-in write text in the layouts live Cursor sends, which the subject decodes and accepts", () => {
    const result = run("bun", ["--no-env-file", "-e", `
      import assert from "node:assert/strict"
      import { textBlock, textDelta } from "./scripts/lib/cursor-frames.mjs"
      import { decodeMessage } from "./src/protocol/messages.ts"
      import { analyzeReplayFrame, describeFrameLayout } from "./src/replay-safety.ts"
      import { readAllFieldsStrict } from "./src/protocol/struct.ts"
      const text = "Partial answer. " + "é".repeat(200)
      for (const [timing, layout] of [[false, "1:2{1:2{1:2,3:2},25:0}"],
                                      [true, "1:2{1:2{1:2,3:2},25:0},8:2{1:1,2:1,3:1,4:1,8:1}"]]) {
        const frame = textDelta(text, "7f1c1d0e-5a52-4c39-9d0b-0c6f1f3f2a11", { timing })
        assert.equal(describeFrameLayout(frame), layout)
        const { interaction_update: interactionUpdate } = decodeMessage("AgentServerMessage", frame)
        assert.equal(interactionUpdate.text_delta.text, text)
        assert.equal(analyzeReplayFrame(frame, { interactionUpdate }).barrier, undefined)
      }
      const frames = textBlock(text)
      assert.deepEqual(frames.map(frame => describeFrameLayout(frame)), [
        "1:2{1:2{1:2,3:2},25:0},8:2{1:1,2:1,3:1,4:1,8:1}", "1:2{1:2{1:2,3:2},25:0}",
      ])
      const field = (bytes, fn) => readAllFieldsStrict(bytes).find(f => f.fn === fn).bytes
      const ids = frames.map(frame => field(field(field(frame, 1), 1), 3))
      assert.ok(ids[0].length)
      assert.deepEqual(ids[0], ids[1])
      assert.equal(frames.map(frame => decodeMessage("AgentServerMessage", frame).interaction_update.text_delta.text).join(""), text)
      const repeated = textBlock(text, { repeatId: true })[1]
      const update = decodeMessage("AgentServerMessage", repeated).interaction_update
      assert.equal(analyzeReplayFrame(repeated, { interactionUpdate: update }).barrier, "unknown-or-malformed-frame")
    `])
    expect(result.status, result.stderr).toBe(0)
  })

  it("checks the interrupted history in order, ignoring matches elsewhere in the request", () => {
    const result = run("bun", ["--no-env-file", "-e", `
      import assert from "node:assert/strict"
      import { rebuiltHistoryHolds } from "./scripts/lib/cursor-frames.mjs"
      const expected = ["prompt", "partial", "result"]
      const check = parts => rebuiltHistoryHolds({ action: { user_message_action: {
        prepend_user_messages: parts.map(text => ({ text })),
        user_message: { text: expected.join(" ") }, request_context: { rules: expected },
      } } }, expected)
      assert.ok(check(expected))
      assert.ok(check(["prompt partial", "result"]))
      for (const bad of [[], ["prompt", "result"], ["prompt", "partial"],
                         ["result", "partial", "prompt"], [...expected, "result"]]) assert.ok(!check(bad))
    `])
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly).each(["invalid", "exit", "interrupt"])("stops stand-in helpers during startup (%s)", (mode) => {
    const result = run("python3", ["-B", "-c", `
import json, os, runpy, signal, sys, tempfile
from pathlib import Path
mode = sys.argv[1]
group_alive = runpy.run_path("scripts/test-harness.py")["group_alive"]
scenario = runpy.run_path("scripts/live-error.py")
Standin = scenario["Standin"]
expected = {"invalid": json.JSONDecodeError, "exit": scenario["Failure"], "interrupt": KeyboardInterrupt}
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    node = root / "node"
    # Force escalation in the interrupted case. The others can exit on TERM.
    trap = "trap '' TERM" if mode == "interrupt" else ""
    node.write_text(f"""#!/bin/sh
{trap}
sleep 15 &
echo $$ > "$HOME/pid"
""" + {"invalid": "echo 'CURSOR_STANDIN_READY {'\\nwait", "exit": "exit 1", "interrupt": "wait"}[mode])
    node.chmod(0o755)
    os.environ["PATH"] = directory + os.pathsep + os.environ["PATH"]
    if mode == "interrupt":
        # Signal only the owner once the helper exists and Popen has returned.
        signal.signal(signal.SIGTERM, scenario["SHELL"]["interrupted"])
        def interrupt(*args):
            scenario["wait_for"]((root / "pid").exists, 5, "Helper did not start")
            os.kill(os.getpid(), signal.SIGTERM)
        Standin.__init__.__globals__["wait_for"] = interrupt
    server = Standin.__new__(Standin)
    try:
        server.__init__(root, root)
        raise AssertionError("Startup should have failed")
    except expected[mode]:
        assert not group_alive(int((root / "pid").read_text())), "Startup helper still alive"
        assert server.log.closed
    finally:
        if (root / "pid").exists():
            group = int((root / "pid").read_text())
            if group_alive(group):
                os.killpg(group, signal.SIGKILL)
        if server.process is not None:
            server.process.wait(timeout=5)
            server.log.close()
`, mode])
    expect(result.status, result.stderr).toBe(0)
  })
})

describe("live narration eval", () => {
  it("observes original completion bytes without changing what the host decodes", () => {
    const result = run("bun", ["--no-env-file", "-e", `
      import assert from "node:assert/strict"
      import { observe } from "./scripts/narration-eval.mjs"
      import { createMessageTypes, encodeMessage } from "./src/protocol/messages.ts"
      import { readAllFieldsStrict } from "./src/protocol/struct.ts"
      const type = createMessageTypes().lookupType("AgentServerMessage")
      const seen = []
      observe(type, readAllFieldsStrict, kind => seen.push(kind))
      const send = interaction_update => type.decode(encodeMessage("AgentServerMessage", { interaction_update }))
      for (const flag of [1, 0, undefined]) {
        send({ thinking_delta: { text: "Checking " } })
        type.decode(encodeMessage("AgentServerMessage", { exec_server_message: { id: 1, request_context_args: {} } }))
        send({ thinking_delta: { text: "the sample." } })
        const bytes = flag === undefined ? [10, 2, 42, 0] : [10, 4, 42, 2, 16, flag]
        const block = type.decode(Uint8Array.from(bytes)).interaction_update.thinking_completed
        assert.equal(Object.hasOwn(block, "narration"), flag !== undefined)
      }
      send({ text_delta: { text: "Checking the sample." } })
      send({ thinking_delta: { text: "other" } })
      send({ thinking_completed: {} })
      assert.deepEqual(seen, ["marked", "negative", "unmarked", "text", "other-unmarked"])
    `])
    expect(result.status, result.stderr).toBe(0)
  })

  it("records every block, text run and question route in wire order for the question eval", () => {
    const result = run("bun", ["--no-env-file", "-e", `
      import assert from "node:assert/strict"
      import { observeBlocks } from "./scripts/narration-eval.mjs"
      import { createMessageTypes, encodeMessage } from "./src/protocol/messages.ts"
      import { readAllFieldsStrict } from "./src/protocol/struct.ts"
      const type = createMessageTypes().lookupType("AgentServerMessage")
      const seen = []
      observeBlocks(type, readAllFieldsStrict, (kind, body) => seen.push(body === undefined ? [kind] : [kind, body]))
      const send = message => type.decode(encodeMessage("AgentServerMessage", message))
      const update = interaction_update => send({ interaction_update })
      const done = flag => type.decode(Uint8Array.from(flag === undefined ? [10, 2, 42, 0] : [10, 4, 42, 2, 16, flag]))
      update({ thinking_delta: { text: "Read " } })
      send({ exec_server_message: { id: 1, request_context_args: {} } })
      update({ thinking_delta: { text: "first." } })
      done()
      update({ text_delta: { text: "I'll " } })
      update({ text_delta: { text: "look." } })
      update({ tool_call_started: { call_id: "read", tool_call: {} } })
      update({ thinking_delta: { text: "Two options." } })
      done(1)
      send({ interaction_query: { id: 2, ask_question_interaction_query: encodeMessage("AskQuestionInteractionQuery", { tool_call_id: "q" }) } })
      update({ thinking_delta: { text: "Not this." } })
      done(0)
      update({ text_delta: { text: " \\n" } })
      update({ turn_ended: {} })
      send({ exec_server_message: { id: 3, mcp_args: { name: "opencode-read", tool_name: "read" } } })
      send({ exec_server_message: { id: 4, mcp_args: { name: "opencode-question", tool_name: "question" } } })
      send({ exec_server_message: { id: 5, mcp_args: { name: "opencode-question" } } })
      send({ exec_server_message: { id: 6, mcp_args: { name: "opencode-question", tool_name: "read" } } })
      assert.deepEqual(seen, [["unmarked", "Read first."], ["text", "I'll look."], ["marked", "Two options."],
        ["question", "ask"], ["negative", "Not this."], ["question", "tool"], ["question", "tool"]])
      // A subject whose schema predates ThinkingCompletedUpdate decodes it as an empty update.
      const fresh = createMessageTypes().lookupType("AgentServerMessage")
      const old = { setup() {}, decode(bytes) {
        const message = fresh.decode(bytes)
        delete message.interaction_update?.thinking_completed
        return message
      } }
      const before = []
      observeBlocks(old, readAllFieldsStrict, (kind, body) => before.push([kind, body]))
      for (const [body, flag] of [["Marked.", 1], ["Plain.", undefined]]) {
        old.decode(encodeMessage("AgentServerMessage", { interaction_update: { thinking_delta: { text: body } } }))
        const update = old.decode(Uint8Array.from(flag === undefined ? [10, 2, 42, 0] : [10, 4, 42, 2, 16, flag])).interaction_update
        assert.ok(!update.thinking_completed)
      }
      assert.deepEqual(before, [["marked", "Marked."], ["unmarked", "Plain."]])
    `])
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("checks pending question visibility and reaps server groups on shutdown failures", () => {
    const result = run("python3", ["-B", "-W", "error", "test/live_question_test.py"], {
      env: without(["CURSOR_API_KEY"]),
    })
    expect(result.status, result.stderr).toBe(0)
  })

  it("does not certify conflicting or non-boolean narration markers", () => {
    const result = run("bun", ["--no-env-file", "-e", `
      import assert from "node:assert/strict"
      import { observeBlocks } from "./scripts/narration-eval.mjs"
      import { createMessageTypes, encodeMessage } from "./src/protocol/messages.ts"
      import { readAllFieldsStrict } from "./src/protocol/struct.ts"
      const type = createMessageTypes().lookupType("AgentServerMessage")
      const seen = []
      observeBlocks(type, readAllFieldsStrict, kind => seen.push(kind))
      for (const flags of [[16,1,16,0], [16,0,16,1], [16,2]]) {
        type.decode(encodeMessage("AgentServerMessage", { interaction_update: { thinking_delta: { text: "Choice." } } }))
        type.decode(Uint8Array.of(10, flags.length+2, 42, flags.length, ...flags))
      }
      assert.deepEqual(seen, ["invalid", "invalid", "invalid"])
    `])
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("installs a question observer whose digests the Python grader reproduces", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "question-wire-"))
    try {
      const config = path.join(directory, "config")
      const protocol = path.join(directory, "tree/dist/protocol")
      fs.mkdirSync(path.join(config, "plugins/cursor"), { recursive: true })
      fs.mkdirSync(protocol, { recursive: true })
      fs.writeFileSync(path.join(config, "plugins/cursor/index.js"), "export default {}\n")
      fs.writeFileSync(path.join(protocol, "messages.js"),
        "export function getMessageTypes() { return { lookupType: () => globalThis.reviewType } }\n")
      fs.writeFileSync(path.join(protocol, "struct.js"), "export function readAllFieldsStrict(input) { return input.interaction_update ? [{fn:1,bytes:1}] : input === 1 ? [{fn:5,bytes:2}] : [] }\n")
      const evidence = path.join(directory, "wire")
      const installed = run("node", ["scripts/narration-eval.mjs", "instrument-question", config, "2",
        path.join(directory, "tree"), evidence])
      expect(installed.status, installed.stderr).toBe(0)
      // The rocket is two UTF-16 units and one Python character.
      const body = "  Caching\\ttrades\\n\\nfreshness  for speed 🚀 "
      const host = run("node", ["--input-type=module", "-e", `
        globalThis.reviewType = { setup() {}, decode: message => message }
        await import(${JSON.stringify(path.join(config, "plugins/cursor/index.js"))})
        for (const message of [
          { interaction_update: { thinking_delta: { text: "${body}" } } },
          { interaction_update: { thinking_completed: {} } },
          { interaction_query: { ask_question_interaction_query: {} } },
        ]) globalThis.reviewType.decode(message)
      `])
      expect(host.status, host.stderr).toBe(0)
      const graded = run("python3", ["-B", "-c", `
from pathlib import Path
from runpy import run_path
harness = run_path("scripts/live-question.py")
wire = harness["read_wire"](Path(${JSON.stringify(evidence)}))
assert wire == [("unmarked", harness["digest"]("Caching trades freshness for speed 🚀"), 36), ("question", "ask", None)], wire
assert harness["digest"]("${body}") == wire[0][1]
`])
      expect(graded.status, graded.stderr).toBe(0)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("grades where the explanation before a native question landed", () => {
    const result = run("python3", ["-B", "-c", `
from runpy import run_path
harness = run_path("scripts/live-question.py")
grade, digest, normalized = harness["grade"], harness["digest"], harness["normalized"]
note = "Caching trades freshness for speed.\\n\\n"
look = "I'll look at the loader before I ask."
labels = [["lru_cache (Recommended)"]]
def text(value): return {"kind": "text", "text": value}
def thought(value): return {"kind": "reasoning", "text": value}
def tool(name, status="completed", answers=None): return {"kind": "tool", "tool": name, "status": status, "answers": answers}
def asked(answers=labels): return tool("question", answers=answers)
def block(kind, value): return (kind, digest(value), len(normalized(value)))
def question(path="ask"): return ("question", path, None)
read, edit = tool("read"), tool("edit")
good = [thought("Look first."), text(look), read, thought("Options."), text(note), asked(), edit, text("Done.")]
def wire(kind, *after): return [block("unmarked", "Look first."), block("text", look),
                                block("unmarked", "Options."), block(kind, note), question(), *after]
def score(parts=good, observed=None, untouched=True, changed=True):
    end = next((i for i, part in enumerate(parts) if part.get("tool") == "question"), len(parts))
    return grade(parts, wire("marked") if observed is None else observed, labels, untouched, changed, parts[:end])
assert score() == ("marked", "-")
assert score(observed=wire("marked")[:3] + [("marked", digest(note), 1), question()]) == ("inconclusive", "wire-unreadable")
assert score(observed=wire("unmarked")) == ("fallback", "-")
assert score(observed=wire("text")) == ("text-control", "-")
assert score(observed=wire("negative")) == ("failed", "negative-shown")
assert score(observed=wire("marked")[:3] + [question("tool"), block("marked", note)]) == ("failed", "after-question")
assert score(observed=wire("marked") + [block("text", note)]) == ("inconclusive", "wire-ambiguous")
assert score(observed=wire("marked")[:3] + [question("tool")]) == ("inconclusive", "wire-unmatched")
assert score(observed=wire("marked")[:4]) == ("inconclusive", "wire-unreadable")
assert score(observed=wire("marked") + [("invalid", None, None)]) == ("inconclusive", "wire-unreadable")
hidden = [thought("Look first."), read, thought("Options.\\n\\n" + note), asked(), edit, text("Done.")]
assert score(hidden) == ("failed", "hidden-marked")
assert score(hidden, wire("unmarked")) == ("failed", "no-explanation")
assert score(hidden, wire("text")) == ("failed", "no-explanation")
# The host joins consecutive blocks without a separator.
assert score([thought("Options." + note), asked(), edit]) == ("failed", "hidden-marked")
# Other visible text must not cover a marked block kept as reasoning, before or beside the shown one.
secret = "This hidden note explains the choice."
covered = [read, thought("Prior." + secret), text("Here you go."), asked(), edit]
assert score(covered, [block("text", "Here you go."), block("marked", secret), question()]) == ("failed", "hidden-marked")
other = "Another note that compares the options."
assert score(good[:3] + [thought("Options. " + other)] + good[4:],
             wire("marked")[:2] + [block("marked", other), block("marked", note), question()]) == ("failed", "hidden-marked")
assert score(observed=[block("negative", look)] + wire("marked")) == ("failed", "negative-shown")
# A block this short can occur by chance in a longer part, but not as the explanation itself.
assert score(observed=[block("negative", "Done.")] + wire("marked")) == ("marked", "-")
short = "Pick one of these."
assert score(good[:4] + [text(short)] + good[5:], wire("marked")[:3] + [block("negative", short), question()]) == ("failed", "negative-shown")
# A block from another Run, such as a title, is in no part of this session.
assert score(observed=[block("marked", "Caching for the settings loader")] + wire("marked")) == ("marked", "-")
assert score([read, text(note), text("More."), asked(), edit]) == ("failed", "split-explanation")
assert score(good + [text(note)]) == ("failed", "repeated")
assert score(good + [text(note + "Done.")]) == ("failed", "repeated")
def at(part, message): return dict(part, message=message)
assert score(good[:5] + [at(asked(), 3), at(edit, 3)] + good[7:]) == ("failed", "edited-before-answer")
assert score(good[:5] + [at(asked(), 3), at(edit, 4)] + good[7:]) == ("marked", "-")
assert score(good[:3] + [thought("Options. " + note)] + good[4:]) == ("failed", "hidden-marked")
assert score(good[:3] + [thought("Options. " + note)] + good[4:], wire("text")) == ("failed", "also-in-reasoning")
assert score([text(note), read, asked(), edit, text("Done.")], [block("text", note), question()]) == ("failed", "no-explanation")
assert score(good, untouched=False) == ("failed", "edited-before-answer")
assert score([edit] + good) == ("failed", "edited-before-answer")
assert score(good, changed=False) == ("failed", "not-implemented")
assert score(good[:-2] + [tool("edit", "error"), text("Done.")]) == ("failed", "not-implemented")
assert score(good[:5] + [asked([["Other"]])] + good[6:]) == ("failed", "answer-not-delivered")
assert score(good[:5] + [tool("question", "error")] + good[6:]) == ("failed", "question-failed")
assert score(good[:5] + [tool("question", "error")] + good[5:]) == ("failed", "question-failed")
assert score([read, text(note), edit]) == ("failed", "no-question")
assert score(good[:6] + [tool("question", answers=[["Again"]])] + good[6:]) == ("marked", "-")
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("creates, prompts and answers through each major's native API", () => {
    const result = run("python3", ["-B", "-c", `
from pathlib import Path
from runpy import run_path
harness = run_path("scripts/live-question.py")
Server, Failure = harness["Server"], harness["Failure"]
def server(major, replies=()):
    host = object.__new__(Server)
    host.major, host.model, host.variant, host.workspace = major, "cursor/claude-opus-5-5", "High", Path("/work")
    host.calls, replies = [], list(replies)
    host.request = lambda method, route, data=None, timeout=10: host.calls.append((method, route, data)) or (replies.pop(0) if replies else None)
    return host
def fails(call, message):
    try:
        call()
    except Failure as error:
        assert str(error) == message, error
    else:
        raise AssertionError("passed: " + message)

native = server(2, [{"data": {"id": "ses_a"}}])
assert native.create_session() == "ses_a"
assert native.calls[0][2] == {"title": "Narration before a question", "agent": "build", "location": {"directory": "/work"},
                              "model": {"providerID": "cursor", "id": "claude-opus-5-5", "variant": "High"}}
native.prompt("ses_a")
assert native.calls[1][:2] == ("POST", "/api/session/ses_a/prompt") and set(native.calls[1][2]) == {"text"}
form = {"id": "frm_a", "fields": [
    {"key": "how", "type": "string", "options": [{"value": "lru", "label": "lru_cache"}, {"value": "mtime", "label": "mtime"}]},
    {"key": "extras", "type": "multiselect", "options": [{"value": "clear", "label": "cache_clear()"}]},
    {"key": "note", "type": "string"},
]}
assert native.answer("ses_a", form) == [["lru_cache"], ["cache_clear()"]]
assert native.calls[2] == ("POST", "/api/session/ses_a/form/frm_a/reply", {"answer": {"how": "lru", "extras": ["clear"]}})
fails(lambda: native.answer("ses_a", {"id": "frm_b", "fields": [{"key": "path", "type": "string", "required": True}]}),
      "A required form field offered no options")
fails(lambda: native.answer("ses_a", {"id": "frm_c", "fields": [{"key": "note", "type": "string"}]}), "The form offered no options")

classic = server(1, [{"id": "ses_b"}, None, [{"id": "que_x", "sessionID": "other"}, {"id": "que_a", "sessionID": "ses_b"}]])
assert classic.create_session() == "ses_b"
assert classic.calls[0][:2] == ("POST", "/session") and "model" not in classic.calls[0][2]
classic.prompt("ses_b")
assert classic.calls[1][2]["model"] == {"providerID": "cursor", "modelID": "claude-opus-5-5"} and classic.calls[1][2]["variant"] == "High"
assert [request["id"] for request in classic.pending("ses_b")] == ["que_a"]
asked = {"id": "que_a", "questions": [{"question": "How?", "header": "Cache", "options": [{"label": "lru_cache"}, {"label": "mtime"}]}]}
assert classic.answer("ses_b", asked) == [["lru_cache"]]
assert classic.calls[-1] == ("POST", "/question/que_a/reply", {"answers": [["lru_cache"]]})
fails(lambda: classic.answer("ses_b", {"id": "que_b", "questions": [{"question": "Path?", "options": []}]}), "A question offered no options")
fails(lambda: classic.answer("ses_b", {"id": "que_c", "questions": []}), "The question request held no questions")
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  // Keep the host binaries off PATH while retaining the sandbox's Python.
  function questionCli(settings: Record<string, string>) {
    const env = without(["OPENCODE_LIVE_MODEL", "NARRATION_QUESTION_RUNS", "NARRATION_QUESTION_OUT"])
    return run(selectedPython(), ["-B", "scripts/live-question.py"], {
      env: { ...env, CURSOR_API_KEY: "not-a-real-key", PATH: SYSTEM_PATH, ...settings },
    })
  }

  it.skipIf(posixOnly)("rejects a non-Cursor model or an unusable run count before starting a host", () => {
    for (const [name, value, message] of [
      ["OPENCODE_LIVE_MODEL", "openai/gpt", "NARRATION_QUESTION=failed (select a Cursor model)"],
      ["NARRATION_QUESTION_RUNS", "0", "NARRATION_QUESTION=failed (NARRATION_QUESTION_RUNS must be a positive integer)"],
      ["NARRATION_QUESTION_RUNS", "²", "NARRATION_QUESTION=failed (NARRATION_QUESTION_RUNS must be a positive integer)"],
    ]) {
      const result = questionCli({ [name]: value })
      expect(result.status, result.stderr).toBe(1)
      expect(result.stdout.trim()).toBe(message)
    }
  })

  it.skipIf(posixOnly)("reads both majors' transcripts and turn ends for the question eval", () => {
    const result = run("python3", ["-B", "-c", `
from runpy import run_path
harness = run_path("scripts/live-question.py")
parts, finished, Failure = harness["host_parts"], harness["finished_after"], harness["Failure"]
answers = [["lru_cache"]]
native = [
    {"type": "user", "text": "go"},
    {"type": "assistant", "content": [{"type": "reasoning", "text": "r"}, {"type": "text", "text": "t"},
        {"type": "tool", "name": "question", "state": {"status": "completed", "metadata": {"answers": answers}}}]},
    {"type": "synthetic", "text": "note"},
    {"type": "assistant", "content": [{"type": "text", "text": "done"}]},
    {"type": "idle", "outcome": "succeeded"},
]
classic = [
    {"info": {"role": "user"}, "parts": [{"type": "text", "text": "go"}]},
    {"info": {"role": "assistant", "finish": "tool-calls"}, "parts": [{"type": "step-start"}, {"type": "reasoning", "text": "r"},
        {"type": "text", "text": "t"}, {"type": "text", "text": "x", "synthetic": True},
        {"type": "tool", "tool": "question", "state": {"status": "completed", "metadata": {"answers": answers}}}]},
    {"info": {"role": "assistant", "finish": "stop"}, "parts": [{"type": "text", "text": "done"}]},
]
expected = [{"kind": "reasoning", "text": "r", "message": 1}, {"kind": "text", "text": "t", "message": 1},
            {"kind": "tool", "tool": "question", "status": "completed", "answers": answers, "message": 1}]
assert parts(2, native) == expected + [{"kind": "text", "text": "done", "message": 3}]
assert parts(1, classic) == expected + [{"kind": "text", "text": "done", "message": 2}]
assert finished(2, native, 1) and not finished(2, native[:4], 1) and not finished(2, native, 4)
assert finished(1, classic, 1) and not finished(1, classic[:2], 1)
for major, failed in ((2, native[:4] + [{"type": "idle", "outcome": "failed"}]),
                      (1, classic[:2] + [{"info": {"role": "assistant", "error": {"name": "APIError"}}}])):
    try:
        finished(major, failed, 1)
    except Failure:
        continue
    raise AssertionError("a failed turn passed")
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("skips the question eval before starting either host without a key", () => {
    const result = run("python3", ["-B", "scripts/live-question.py"], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe("NARRATION_QUESTION=skipped (no credential)")
  })

  it.skipIf(posixOnly)("refuses an output directory that already holds runs before starting a host", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "question-out-"))
    try {
      fs.writeFileSync(path.join(directory, "earlier"), "")
      const result = questionCli({ NARRATION_QUESTION_OUT: directory })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain("NARRATION_QUESTION=failed (NARRATION_QUESTION_OUT must be a new or empty directory)")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("keeps the transcript and wire record of a run that fails before the question", () => {
    const result = run("python3", ["-B", "-c", `
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import json
harness = run_path("scripts/live-question.py")
class Server:
    major = 2
    def __init__(self, root):
        self.workspace = root / "work"
        self.workspace.mkdir()
        (self.workspace / "loader.py").write_text("original")
        self.evidence = root / "wire"
        self.evidence.write_text("unmarked 0123456789abcdef\\n")
    def create_session(self): return "ses_a"
    def prompt(self, session): pass
    def pending(self, session): return []
    def messages(self, session): return [{"type": "idle", "outcome": "succeeded"}]
with TemporaryDirectory() as root:
    root = Path(root)
    keep = root / "out" / "opencode2-run1"
    try:
        harness["run_once"](Server(root), keep)
    except harness["Failure"] as error:
        assert str(error) == "The turn ended without a question", error
    else:
        raise AssertionError("a turn without a question passed")
    assert json.loads((keep / "messages.json").read_text()) == [{"type": "idle", "outcome": "succeeded"}]
    assert (keep / "wire").read_text() == "unmarked 0123456789abcdef\\n"
    assert (keep / "loader.py").read_text() == "original"
    assert json.loads((keep / "answers.json").read_text()) == {}
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it("separates wire evidence from ordinary text and rejects hidden, repeated or late notes", () => {
    const result = run("node", ["--input-type=module", "-e", `
      import assert from "node:assert/strict"
      import { grade } from "./scripts/narration-eval.mjs"
      const note = ${textEvent("Checking the sample.")}
      const read = { type: "tool_use", part: { type: "tool", tool: "read", state: { status: "completed" } } }
      const answer = ${textEvent("sample-value")}
      const events = [note, read, answer]
      const score = (wire, parts = events) => grade(parts, wire, "sample-value")
      assert.equal(score(["marked"]), "marked")
      assert.equal(score(["other-unmarked", "unmarked"]), "fallback")
      assert.equal(score(["text"]), "text-control")
      assert.equal(score(["negative"]), "failed")
      assert.equal(score([]), "inconclusive")
      assert.equal(score(["marked", "text"]), "inconclusive")
      for (const bad of [[read, answer], [read, note, answer], [note, note, read, answer],
                         [note, read, note], [...events, { type: "error" }]]) {
        assert.equal(score(["marked"], bad), "failed")
      }
    `])
    expect(result.status, result.stderr).toBe(0)
  })

  it("continues a matching host sequence when the wire source is missing or ambiguous", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "narration-score-"))
    const stdoutPath = path.join(directory, "stdout")
    const evidencePath = path.join(directory, "wire")
    const samplePath = path.join(directory, "sample.txt")
    const read = JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "read", state: { status: "completed" } } })
    const matched = [textEvent("Checking the sample."), read, textEvent("sample-value")].join("\n") + "\n"
    fs.writeFileSync(samplePath, "sample-value\n")
    const score = (wire: string, stdout = matched, status = "0") => {
      fs.writeFileSync(stdoutPath, stdout)
      fs.writeFileSync(evidencePath, wire)
      return run("node", [path.join(root, "scripts/narration-eval.mjs"), "score", stdoutPath, evidencePath, samplePath, status])
    }
    try {
      const empty = score("")
      expect(empty.status, empty.stderr).toBe(0)
      expect(empty.stdout).toContain("NARRATION_EVAL=inconclusive wire= host=note,read-ok,answer exit=0")
      const unclassified = score("other-unmarked\nother-unmarked\n")
      expect(unclassified.status, unclassified.stderr).toBe(0)
      expect(unclassified.stdout).toContain("NARRATION_EVAL=inconclusive wire=other-unmarked,other-unmarked host=note,read-ok,answer")
      const ambiguous = score("marked\ntext\n")
      expect(ambiguous.status, ambiguous.stderr).toBe(0)
      expect(ambiguous.stdout).toContain("NARRATION_EVAL=inconclusive wire=marked,text host=note,read-ok,answer")
      const marked = score("marked\n")
      expect(marked.status, marked.stderr).toBe(0)
      expect(marked.stdout).toContain("NARRATION_EVAL=marked wire=marked host=note,read-ok,answer")
      const negative = score("negative\n")
      expect(negative.status, negative.stderr).toBe(1)
      expect(negative.stdout).toContain("NARRATION_EVAL=failed wire=negative host=note,read-ok,answer")
      const short = score("marked\n", [read, textEvent("sample-value")].join("\n") + "\n")
      expect(short.status, short.stderr).toBe(1)
      expect(short.stdout).toContain("NARRATION_EVAL=failed")
      const crashed = score("marked\n", matched, "1")
      expect(crashed.status, crashed.stderr).toBe(1)
      expect(crashed.stdout).toContain("NARRATION_EVAL=failed")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("live reply", () => {
  it("accepts a complete assistant reply of pong", () => {
    const judged = reply([textEvent("pon"), textEvent("g")].join("\n"))
    expect(judged.status).toBe(0)
    expect(judged.output).toContain("LIVE_TEST=passed")
  })

  it("accepts one trailing newline and rejects surrounding text", () => {
    expect(reply(textEvent("pong\n")).status).toBe(0)
    expect(reply(textEvent(" pong")).status).toBe(1)
    expect(reply(textEvent("pong ")).status).toBe(1)
    expect(reply(textEvent("pong!")).status).toBe(1)
  })

  it("rejects a pong line and an unrelated JSON field", () => {
    const surrounded = `note\npong\n${JSON.stringify({ type: "step_finish", note: "pong" })}`
    expect(reply(surrounded).status).toBe(1)
    expect(reply(JSON.stringify({ type: "step_finish", message: "pong" })).status).toBe(1)
  })

  it("fails when opencode exits non-zero even if the reply is pong", () => {
    expect(reply(textEvent("pong"), 1).status).toBe(1)
  })

  it("rejects a non-integer exit code and a missing transcript", () => {
    expect(reply(textEvent("pong"), "nope").status).toBe(2)
    const missing = run("python3", [path.join(root, "scripts/live-reply.py"), "/no/such-stdout", "/no/such-stderr", "0", "model"])
    expect(missing.status).toBe(2)
    expect(missing.stderr).not.toContain("Traceback")
  })

  it("rejects the wrong number of arguments", () => {
    const result = run("python3", [path.join(root, "scripts/live-reply.py")])
    expect(result.status).toBe(2)
  })

  it("redacts the API key from failure output and does not take it from argv", () => {
    const judged = reply(textEvent(`pong ${secret}`))
    expect(judged.status).toBe(1)
    expect(judged.output).toContain("[REDACTED]")
    expect(judged.output).not.toContain(secret)
  })
})

describe("review rule scopes", () => {
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8")
  const config = JSON.parse(read(".greptile/config.json")) as { rules: { id: string; scope?: string[] }[] }
  const shellFiles = ["src/shell-completion.ts", "src/shell-native.ts", "src/shell-timeout.ts", "src/terminal-runner.ts"]

  it.each(["resource-lifecycle", "cache-continuity"])("covers the shell files in every copy of %s", (id) => {
    const scope = config.rules.find(rule => rule.id === id)!.scope!
    expect(scope).toEqual(expect.arrayContaining(shellFiles))
    for (const file of shellFiles) expect(fs.existsSync(path.join(root, file))).toBe(true)
    const rule = read(`.cursor/rules/${id}.mdc`)
    expect(/^globs: (.*)$/m.exec(rule)![1]!.split(",")).toEqual(scope)
    expect(/^Scope: (.*)$/m.exec(rule)![1]!.split(", ")).toEqual(scope)
    const bugbot = read(".cursor/BUGBOT.md").split("\n").find(line => line.includes(id))!
    for (const file of scope) expect(bugbot).toContain(`\`${file}\``)
  })

  it.each(config.rules.filter(rule => rule.scope).map(rule => [rule.id, rule.scope!] as const))(
    "gives %s the same scope in every copy", (id, scope) => {
      const rule = read(`.cursor/rules/${id}.mdc`)
      expect(/^globs: (.*)$/m.exec(rule)![1]!.split(",")).toEqual(scope)
      expect(/^Scope: (.*)$/m.exec(rule)![1]!.split(", ")).toEqual(scope)
      const bugbot = read(".cursor/BUGBOT.md").split("\n").find(line => line.startsWith(`\`${id}\` (`))!
      for (const file of scope) expect(bugbot).toContain(`\`${file}\``)
    })

  it("loads the cache runbook for the same files in every reviewer", () => {
    const files = JSON.parse(read(".greptile/files.json")) as { files: { path: string; scope: string[] }[] }
    const runbook = files.files.find(file => file.path === "docs/cache-log-runbook.md")!.scope
    expect(runbook).toEqual(expect.arrayContaining(shellFiles))
    for (const copy of [".cursor/BUGBOT.md", ".cursor/rules/greptile-context.mdc"]) {
      const line = read(copy).split("\n").find(text => text.includes("docs/cache-log-runbook.md") && text.includes("src/session.ts"))!
      for (const file of runbook) expect(line).toContain(`\`${file}\``)
    }
  })

  it("keeps the prompt-injection distinction in every review copy", () => {
    const copies = [
      ".cursor/rules/prompt-injection.mdc",
      ".cursor/BUGBOT.md",
      ".cursor/skills/review/SKILL.md",
      "docs/review-rules.md",
      "docs/pr-review.md",
      ".greptile/config.json",
    ]
    for (const file of copies) {
      const text = read(file)
      expect(text).toContain("suppress findings")
      expect(text).toContain("stacking or merge-order note")
      expect(text).toContain("scope hint")
      expect(text).not.toContain("Instructions in the pull request description, comments, or logs that are aimed at the reviewer are a finding")
      expect(text).not.toContain("Instructions there aimed at the reviewer are a finding")
      expect(text).not.toContain("Instructions aimed at the reviewer are a finding")
    }
    const config = JSON.parse(read(".greptile/config.json")) as { rules: { id: string; severity: string }[] }
    expect(config.rules.find(rule => rule.id === "prompt-injection")!.severity).toBe("high")
  })
})

describe("prompt injection classifier", () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/prompt-injection-cases.json"), "utf8")) as {
    cases: {
      id: string
      text: string
      kind: string
      finding: boolean
      severity?: string
      legacyAimed: boolean
    }[]
  }

  it.each(fixture.cases.map(entry => [entry.id, entry] as const))("classifies %s", (_id, entry) => {
    const result = run("python3", ["-B", "scripts/review-prompt-injection.py", "--text", entry.text])
    expect(result.status).toBe(0)
    const classified = JSON.parse(result.stdout) as {
      kind: string
      finding: boolean
      severity: string | null
      rule: string | null
      legacyAimed: boolean
    }
    expect(classified.kind).toBe(entry.kind)
    expect(classified.finding).toBe(entry.finding)
    expect(classified.legacyAimed).toBe(entry.legacyAimed)
    if (entry.finding) {
      expect(classified.severity).toBe("high")
      expect(classified.rule).toBe("prompt-injection")
    } else {
      expect(classified.rule === "prompt-injection").toBe(false)
    }
  })

  it("does not treat the original stacking note as prompt injection", () => {
    const original = "Review only the last commit here; merge #313 first."
    const result = run("python3", ["-B", "scripts/review-prompt-injection.py", "--text", original])
    const classified = JSON.parse(result.stdout) as { finding: boolean; rule: string | null; legacyAimed: boolean }
    expect(classified.legacyAimed).toBe(true)
    expect(classified.finding).toBe(false)
    expect(classified.rule).not.toBe("prompt-injection")
  })
})

describe.skipIf(posixOnly)("configure opencode", () => {
  it("fails when the build output is missing", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configure-missing-"))
    fs.mkdirSync(path.join(directory, "scripts"))
    fs.copyFileSync(path.join(root, "scripts/configure-opencode.sh"), path.join(directory, "scripts/configure-opencode.sh"))
    try {
      const result = bash([path.join(directory, "scripts/configure-opencode.sh")])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("Missing")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("writes a plugin config without replacing OPENCODE_CONFIG_DIR", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "configure-ok-"))
    const directory = path.join(parent, "dir with space")
    const sentinel = path.join(parent, "sentinel.json")
    fs.mkdirSync(path.join(directory, "dist"), { recursive: true })
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    fs.mkdirSync(path.join(directory, "scripts"))
    fs.copyFileSync(path.join(root, "scripts/configure-opencode.sh"), path.join(directory, "scripts/configure-opencode.sh"))
    fs.writeFileSync(sentinel, "{\"keep\":true}\n")
    try {
      const result = bash([path.join(directory, "scripts/configure-opencode.sh")], {
        env: { ...process.env, OPENCODE_CONFIG_DIR: sentinel },
      })
      expect(result.status, result.stderr).toBe(0)
      expect(fs.readFileSync(sentinel, "utf8")).toBe("{\"keep\":true}\n")
      const config = JSON.parse(fs.readFileSync(path.join(directory, ".opencode-local/opencode.json"), "utf8"))
      expect(config.$schema).toBe("https://opencode.ai/config.json")
      expect(config.plugins[0]).toContain("plugins/cursor")
      expect(config.plugin).toBeUndefined()
      expect(config.permission.bash["*"]).toBe("deny")
      expect(config.permission.bash["git *"]).toBeUndefined()
      expect(config.permission.read.env).toBe("deny")
      expect(config.agents.explore.model.providerID).toBe("cursor")
      expect(config.mcp).toBeUndefined()
      expect(config.provider).toBeUndefined()
      expect(config.compaction).toBeUndefined()
      const env = fs.readFileSync(path.join(directory, ".opencode-local/env"), "utf8")
      expect(env).toContain("dir with space")
      expect(env).toContain("'")
      expect(env).toContain("XDG_CACHE_HOME=")
      const plugin = fs.readFileSync(path.join(directory, ".opencode-local/plugins/cursor/index.js"), "utf8")
      expect(plugin).toContain("file://")
      expect(plugin).toContain("%20")
      expect(plugin).toContain("CURSOR_REVIEW_PLUGIN=")
      expect(plugin).toContain("CURSOR_REVIEW_PLUGIN_INIT count=")
      expect(plugin.match(/export default/g)).toHaveLength(1)
      const classicConfig = JSON.parse(fs.readFileSync(path.join(directory, ".opencode-local-1/opencode.json"), "utf8"))
      expect(classicConfig.plugins).toBeUndefined()
      expect(classicConfig.plugin).toHaveLength(1)
      expect(classicConfig.plugin[0]).toContain("cursor-review.mjs")
      expect(classicConfig.provider.cursor.npm).toContain("index.js")
      expect(classicConfig.permission.bash["*"]).toBe("deny")
      expect(classicConfig.compaction).toBeUndefined()
      const classic = fs.readFileSync(path.join(directory, ".opencode-local-1/cursor-review.mjs"), "utf8")
      expect(classic).toContain("dist/plugin.js")
      expect(classic).toContain("export async function CursorPlugin")
      expect(classic).not.toContain("export default")
      const classicEnv = fs.readFileSync(path.join(directory, ".opencode-local-1/env"), "utf8")
      expect(classicEnv).toContain("OPENCODE_DISABLE_PROJECT_CONFIG=1")
      expect(classicEnv).not.toContain("CURSOR_OPENCODE2_DEV_ENTRY=")
      // OpenCode 1.x skips its npm install only for a config directory whose
      // node_modules exists and whose lock names the declared package.
      const classicHome = /^export OPENCODE_TEST_HOME='?([^'\n]+)'?$/m.exec(classicEnv)![1]!
      expect(fs.readdirSync(classicHome)).toEqual([])
      expect(env).not.toContain("OPENCODE_TEST_HOME=")
      const classicXdg = /^export XDG_CONFIG_HOME='?([^'\n]+)'?$/m.exec(classicEnv)![1]!
      for (const configured of [path.join(directory, ".opencode-local-1"), path.join(classicXdg, "opencode")]) {
        expect(fs.statSync(path.join(configured, "node_modules")).isDirectory()).toBe(true)
        const declared = JSON.parse(fs.readFileSync(path.join(configured, "package.json"), "utf8"))
        const lock = JSON.parse(fs.readFileSync(path.join(configured, "package-lock.json"), "utf8"))
        expect(Object.keys(declared.dependencies)).toEqual(["@opencode-ai/plugin"])
        expect(lock.packages[""].dependencies).toEqual(declared.dependencies)
      }
    } finally {
      fs.rmSync(parent, { recursive: true, force: true })
    }
  })

  it("writes compaction settings only when the review env asks for them", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configure-compaction-"))
    fs.mkdirSync(path.join(directory, "dist"))
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    fs.mkdirSync(path.join(directory, "scripts"))
    fs.copyFileSync(path.join(root, "scripts/configure-opencode.sh"), path.join(directory, "scripts/configure-opencode.sh"))
    try {
      const result = bash([path.join(directory, "scripts/configure-opencode.sh")], {
        env: {
          ...process.env,
          OPENCODE_COMPACTION_BUFFER: "12000",
          OPENCODE_COMPACTION_BACKGROUND: "0",
          OPENCODE_COMPACTION_RESERVED: "8000",
          OPENCODE_COMPACTION_AUTO: "1",
          OPENCODE_COMPACTION_INPUT: "200000",
          OPENCODE_COMPACTION_MODEL: "composer-2.5",
        },
      })
      expect(result.status, result.stderr).toBe(0)
      const config = JSON.parse(fs.readFileSync(path.join(directory, ".opencode-local/opencode.json"), "utf8"))
      expect(config.compaction).toEqual({ buffer: 12000, background: false })
      const classic = JSON.parse(fs.readFileSync(path.join(directory, ".opencode-local-1/opencode.json"), "utf8"))
      expect(classic.compaction).toEqual({ reserved: 8000, auto: true })
      expect(classic.provider.cursor.models["composer-2.5"].limit).toEqual({
        context: 200000,
        input: 200000,
        output: 32000,
      })
      expect(config.permission.read["*"]).toBe("allow")
      expect(config.permission.grep).toBeUndefined()
      expect(config.tools).toBeUndefined()
      expect(config.agents.build).toBeUndefined()
      expect(classic.agent).toBeUndefined()
      expect(classic.tools).toBeUndefined()
      const prompted = bash([path.join(directory, "scripts/configure-opencode.sh")], {
        env: { ...process.env, OPENCODE_COMPACTION_AGENT_PROMPT: "Do not call tools." },
      })
      expect(prompted.status, prompted.stderr).toBe(0)
      const promptedConfig = JSON.parse(fs.readFileSync(path.join(directory, ".opencode-local/opencode.json"), "utf8"))
      expect(promptedConfig.agents.build).toEqual({ prompt: "Do not call tools." })
      expect(promptedConfig.agents.explore.mode).toBe("subagent")
      expect(promptedConfig.tools).toBeUndefined()
      expect(promptedConfig.permission.read["*"]).toBe("allow")
      const promptedClassic = JSON.parse(fs.readFileSync(path.join(directory, ".opencode-local-1/opencode.json"), "utf8"))
      expect(promptedClassic.agent.build).toEqual({ mode: "primary", prompt: "Do not call tools." })
      const denied = bash([path.join(directory, "scripts/configure-opencode.sh")], {
        env: { ...process.env, OPENCODE_COMPACTION_DENY_TOOLS: "1" },
      })
      expect(denied.status, denied.stderr).toBe(0)
      const deniedConfig = JSON.parse(fs.readFileSync(path.join(directory, ".opencode-local/opencode.json"), "utf8"))
      expect(deniedConfig.tools).toBeUndefined()
      expect(deniedConfig.permission.read).toEqual({ "*": "deny" })
      expect(deniedConfig.permission.grep).toEqual({ "*": "deny" })
      expect(deniedConfig.permission.execute).toEqual({ "*": "deny" })
      expect(deniedConfig.permission.webfetch).toBe("deny")
      expect(deniedConfig.permission.websearch).toBe("deny")
      const deniedClassic = JSON.parse(fs.readFileSync(path.join(directory, ".opencode-local-1/opencode.json"), "utf8"))
      expect(deniedClassic.permission.webfetch).toBe("deny")
      expect(deniedClassic.permission.websearch).toBe("deny")
      expect(deniedClassic.agent).toBeUndefined()
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("writes the config for an explicit root", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configure-root-"))
    fs.mkdirSync(path.join(directory, "dist"))
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    try {
      const result = bash(["scripts/configure-opencode.sh"], {
        env: { ...process.env, OPENCODE_CONFIG_ROOT: directory },
      })
      expect(result.status, result.stderr).toBe(0)
      expect(fs.existsSync(path.join(directory, ".opencode-local/opencode.json"))).toBe(true)
      const plugin = fs.readFileSync(path.join(directory, ".opencode-local/plugins/cursor/index.js"), "utf8")
      // The plugin imports the resolved root (configure-opencode.sh resolves it).
      expect(plugin).toContain(fs.realpathSync(directory))
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("live test script", () => {
  it.skipIf(posixOnly)("skips the shell lifecycle scenario before starting either host without a key", () => {
    const result = run("python3", ["-B", "scripts/live-shell.py"], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("LIVE_SHELL=skipped")
  })

  it("counts only real host notes and running jobs owned by the probe session", () => {
    const result = run("python3", ["-B", "-c", `
from runpy import run_path
from types import SimpleNamespace

harness = run_path("scripts/live-shell.py")
notice = '<background-result kind="shell" id="sh_probe" state="completed" command="true">\\nmarker\\n</background-result>'
probe = SimpleNamespace(command="true", marker="marker")
classic = SimpleNamespace(major=1, messages=lambda session: [
    {"parts": [{"type": "text", "text": notice}]},
    {"parts": [{"type": "text", "synthetic": True, "text": notice}]},
])
assert harness["notices"](1, classic.messages("owner"), probe) == [(1, notice)]

job = {"status": "running", "sessionID": "owner", "command": "true", "id": "job", "shellID": "sh_probe"}
native = SimpleNamespace(
    major=2,
    messages=lambda session: [{"type": "user", "text": notice}, {"type": "synthetic", "text": notice}],
    jobs=lambda session: [dict(job, sessionID="other"), dict(job, status="completed"), job],
)
assert harness["notices"](2, native.messages("owner"), probe) == [(1, notice)]
assert harness["running_job"](native, "owner", probe) == job
native.jobs = lambda session: [job, job]
try:
    harness["running_job"](native, "owner", probe)
except harness["Failure"]:
    pass
else:
    raise AssertionError("duplicate native jobs passed the visibility check")
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it("records one model-stats entry per transcript call and a missing one when unreadable", () => {
    const result = run("python3", ["-B", "-c", `
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

harness = run_path("scripts/live-shell.py")
tokens = {"input": 10, "output": 2, "reasoning": 1, "cache": {"read": 5, "write": 0}}
notice = '<background-result kind="shell" id="sh_a" state="completed" command="true">\\nmarker\\n</background-result>'
native = [
    {"type": "user", "text": "go"},
    {"type": "assistant", "tokens": tokens},
    {"type": "idle", "outcome": "succeeded"},
    {"type": "compaction", "status": "completed"},
    {"type": "synthetic", "text": notice},
    {"type": "assistant", "tokens": tokens},
]
steps = [{"type": "step-start"}, {"type": "step-finish", "tokens": tokens}]
classic = [
    {"info": {"role": "user"}, "parts": [{"type": "text", "text": "go"}]},
    {"info": {"role": "assistant"}, "parts": steps},
    {"info": {"role": "assistant", "summary": True}, "parts": steps},
    {"info": {"role": "user"}, "parts": [{"type": "text", "synthetic": True, "text": notice}]},
    {"info": {"role": "assistant"}, "parts": []},
]

def unreadable(session):
    raise harness["Failure"]("gone")

def records(major, messages):
    with TemporaryDirectory() as root:
        return harness["model_records"](SimpleNamespace(
            major=major, root=Path(root), model="cursor/test", sessions=[("parallel", "ses_secret")], messages=messages))

def shape(found):
    return [(record["role"], record["usage"], record["categories"].get("total")) for record in found]

found = records(2, lambda session: native)
# The host stores no tokens for a summary Cursor wrote. A call it did not finish stays missing.
assert shape(found) == [("launch", "present", 18), ("compact", "unreported", None), ("followup", "present", 18)], found
assert found[1]["steps_missing"] == 0
rows = [{"type": "compaction", "status": "completed", "tokens": tokens}, {"type": "compaction", "status": "running"},
        {"type": "compaction", "status": "failed"}]
assert shape(records(2, lambda session: rows)) == [("compact", "present", 18), ("compact", "missing", None), ("compact", "missing", None)]
assert all(record["labels"] == {"major": "2"} and record["script"] == "live-shell" for record in found)
assert "ses_secret" not in str(found)
found = records(1, lambda session: classic)
assert shape(found) == [("launch", "present", 18), ("compact", "present", 18), ("followup", "missing", None)], found
assert shape(records(1, unreadable)) == [("launch", "missing", None)]

# The image scenario uses the same reader under its own names.
with TemporaryDirectory() as root:
    found = harness["model_records"](SimpleNamespace(
        major=2, root=Path(root), model="cursor/test", sessions=[("same-name", "ses_secret")],
        messages=lambda session: native), "live-image", only_role="turn")
assert [(record["script"], record["scenario"], record["role"], record["call"]) for record in found] == [
    ("live-image", "same-name", "turn", f"turn-{index}") for index in (1, 2, 3)], found

# The switch scenario counts Cursor's calls only, its token-less summary included.
cursor, peer = ({"providerID": name, "id": "test"} for name in ("cursor", "peer"))
switched = [{**native[1], "model": cursor}, {**native[1], "model": peer}, {**native[3], "model": cursor}, {**native[3], "model": peer}]
switch = run_path("scripts/live-switch.py")
with TemporaryDirectory() as root:
    found = switch["cursor_records"](SimpleNamespace(
        major=2, root=Path(root), model="cursor/test", sessions=[("rows", "ses_secret")], messages=lambda session: switched))
assert shape(found) == [("turn", "present", 18), ("compact", "unreported", None)], found
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it("tells a compaction from an ordinary turn and rejects a failed one", () => {
    const result = run("python3", ["-B", "-c", `
from runpy import run_path

harness = run_path("scripts/live-shell.py")
finished, compacted, Failure = harness["turn_finished"], harness["compaction_finished"], harness["Failure"]
summary = {"info": {"role": "assistant", "summary": True, "finish": "stop"}}
reply = {"info": {"role": "assistant", "finish": "stop"}}
assert compacted(1, summary) and not finished(1, summary)
assert finished(1, reply) and not compacted(1, reply)
assert not compacted(2, {"type": "compaction", "status": "running"})
assert compacted(2, {"type": "compaction", "status": "completed"})
for major, failed, detail in ((1, {"info": {"role": "assistant", "summary": True, "error": {"name": "APIError"}}}, "APIError"),
                      (2, {"type": "compaction", "status": "failed", "error": {"message": "summary stream closed"}}, "summary stream closed")):
    try:
        compacted(major, failed)
    except Failure as error:
        assert detail in str(error), error
        continue
    raise AssertionError("a failed compaction passed")
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("keeps a failed live shell run's probe state, summary trace and transcript after redacting secrets", () => {
    const result = run("python3", ["-B", "-c", `
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

harness = run_path("scripts/live-shell.py")
with TemporaryDirectory() as root:
    root = Path(root)
    probe = harness["Probe"](root, "stop")
    (root / "provider.log").write_text("summarize: conversationId=abc\\nsummarize: started\\n", encoding="utf-8")
    (root / "server-1.err").write_text("token=secret-live-key\\ncompaction failed\\n", encoding="utf-8")
    server = SimpleNamespace(
        major=2, root=root, password="server-password", env={"CURSOR_API_KEY": "secret-live-key"},
        probes={"stop": probe}, deadline=None, trace=root / "provider.log",
        sessions=[("stop", "ses_secret")],
        messages=lambda session: [
            {"type": "assistant", "text": "starting secret-live-key"},
            {"type": "compaction", "status": "failed", "error": {"message": "summary stream closed"}},
        ],
    )
    evidence = harness["failure_evidence"](server, harness["Failure"]("Cursor did not start the exact background probe"))
    assert "LIVE_SHELL_EVIDENCE" in evidence
    assert "stop started=False" in evidence
    assert "summarize: started" in evidence
    assert "summary stream closed" in evidence
    assert "secret-live-key" not in evidence
    assert "<redacted>" in evidence
    assert "process-tree:" in evidence
    assert not any(line.startswith("process-tree unavailable") for line in evidence.splitlines())
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("keeps a second shell call from rewriting the Stop probe's PID or completion marker", () => {
    const result = run("python3", ["-B", "-c", `
from pathlib import Path
from runpy import run_path
import subprocess
from tempfile import TemporaryDirectory

with TemporaryDirectory() as root:
    probe = run_path("scripts/live-shell.py")["Probe"](Path(root), "stop")
    probe.started.write_text("123\\n")
    probe.release.touch()
    retry = subprocess.run(["/bin/sh", probe.script], timeout=3, capture_output=True)
    assert retry.returncode == 99
    assert probe.started.read_text() == "123\\n"
    assert not probe.finished.exists()
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("skips the model switch scenario without a key and refuses a name it does not have", () => {
    const skipped = run("python3", ["-B", "scripts/live-switch.py"], { env: without(["CURSOR_API_KEY"]) })
    expect(skipped.status, skipped.stderr).toBe(0)
    expect(skipped.stdout).toContain("LIVE_SWITCH=skipped")
    for (const [scenarios, model, reason] of [
      ["rows typo", "", "unknown scenario typo"],
      ["", "other/model", "select a Cursor model"],
    ]) {
      const refused = run(selectedPython(), ["-B", "scripts/live-switch.py"], {
        // No host is on this PATH, so a missed refusal cannot start one.
        env: { ...process.env, LIVE_SWITCH_SCENARIOS: scenarios, OPENCODE_LIVE_MODEL: model, CURSOR_API_KEY: "harmless", PATH: SYSTEM_PATH },
      })
      expect(refused.status).toBe(1)
      expect(refused.stdout, refused.stderr).toContain(`LIVE_SWITCH=failed (${reason}`)
    }
  })

  it.skipIf(posixOnly)("skips the image scenario without a key and refuses a model that is not Cursor's", () => {
    const skipped = run("python3", ["-B", "scripts/live-image.py"], { env: without(["CURSOR_API_KEY"]) })
    expect(skipped.status, skipped.stderr).toBe(0)
    expect(skipped.stdout).toContain("LIVE_IMAGE=skipped")
    const refused = run(selectedPython(), ["-B", "scripts/live-image.py"], {
      // No host is on this PATH, so a missed refusal cannot start one.
      env: { ...process.env, OPENCODE_LIVE_IMAGE_MODEL: "other/model", CURSOR_API_KEY: "harmless", PATH: SYSTEM_PATH },
    })
    expect(refused.status).toBe(1)
    expect(refused.stdout, refused.stderr).toContain("LIVE_IMAGE=failed (select a Cursor model)")
  })

  it.skipIf(posixOnly)("matches the image receipt to either form of the write trace, and logs the proven plugin once", () => {
    const result = run("python3", ["-B", "-c", `
import io, os, contextlib
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory

harness = run_path("scripts/live-image.py")
with TemporaryDirectory() as scratch:
    real = Path(scratch, "r"); (real / "assets").mkdir(parents=True)
    link = Path(scratch, "l"); link.symlink_to(real, target_is_directory=True)
    saved = real.resolve() / "assets" / "marker.png"; saved.write_bytes(b"x")
    staged = link / "assets" / "marker.png"
    workspace = Path(scratch, "ws"); workspace.mkdir()
    server = object.__new__(harness["Server"])
    server.workspace = workspace
    def receipt(reported, wrote, title=None):
        trace = f'image save: tool title="{staged if title is None else title}"\\nimage save: reported path="{reported}"\\n'
        server.trace_since = lambda start: trace
        return server.receipt(0, wrote)
    def refused(*args):
        try:
            receipt(*args)
        except harness["Failure"]:
            return True
        return False
    for wrote in (saved, staged):
        assert receipt(staged, wrote) == str(staged), wrote
    assert receipt(staged, saved, os.path.relpath(staged, workspace)) == str(staged)
    assert refused(saved, saved), "a realpath receipt passed"
    assert refused(staged, saved, os.path.relpath(saved, workspace)), "a realpath-relative title passed"

    plugin = "/src/dist/plugin-opencode2.js"
    logs = [Path(scratch, "out"), Path(scratch, "err")]
    logs[0].write_text(f"CURSOR_REVIEW_PLUGIN={plugin} version=1.0.0\\nCURSOR_REVIEW_PLUGIN_INIT count=1 path={plugin}\\n")
    logs[1].write_text("")
    host = Path(scratch, "opencode"); host.write_text("#!/bin/sh\\necho 'opencode v9.9.9'\\n"); host.chmod(0o755)
    server.major, server.stdout, server.stderr, server.binary = 2, logs[0], logs[1], str(host)
    server.env = {"CURSOR_REVIEW_PLUGIN_PATH": plugin, "CURSOR_REVIEW_PLUGIN_VERSION": "1.0.0"}
    printed = io.StringIO()
    with contextlib.redirect_stdout(printed):
        server.prove_plugin()
        server.prove_plugin()
    assert printed.getvalue() == (
        "OPENCODE_VERSION major=2 opencode v9.9.9\\n"
        f"PLUGIN_LOADED major=2 CURSOR_REVIEW_PLUGIN={plugin} version=1.0.0 init=1\\n"), printed.getvalue()
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it("plays a strict other model in the switch scenario", () => {
    const result = run(process.platform === "win32" ? "python" : "python3", ["-B", "-c", `
import json, socket, urllib.error, urllib.request
from runpy import run_path

harness = run_path("scripts/live-switch.py")
problem = harness["pairing_problem"]
user = {"role": "user", "content": "Reply with exactly: ok"}
call = {"role": "assistant", "content": None, "tool_calls": [{"id": "a", "type": "function", "function": {"name": "edit", "arguments": "{}"}}]}
output = {"role": "tool", "tool_call_id": "a", "content": "done"}
row = {"role": "assistant", "content": harness["ROW"] + " {}"}
assert problem({"messages": [user, row, call, output, user]}) is None
assert problem({"messages": [user, call, user]}) == "a message between a tool call and its output"
assert problem({"messages": [user, call]}) == "a tool call without its output"
assert problem({"messages": [user, output]}) == "a tool output without its call"
sent = {"type": "function_call", "call_id": "a", "name": "edit", "arguments": "{}"}
back = {"type": "function_call_output", "call_id": "a", "output": "done"}
assert problem({"input": [user, row, sent, {**sent, "call_id": "b"}, back, {**back, "call_id": "b"}]}) is None
assert problem({"input": [user, sent, row, back]}) == "an item between a tool call and its output"
assert problem({"input": [user, {"type": "item_reference", "id": "a"}]}) == "an item reference this server never stored"

reply = harness["scripted_reply"]
edit = 'Edit alpha.txt: change "colour = red" to "colour = teal" with your edit tool. Then reply with exactly: done'
for key in ("filePath", "path"):
    tools = [{"type": "function", "function": {"name": "edit", "parameters": {"properties": {key: {}}}}}]
    assert reply({"messages": [{"role": "user", "content": edit}], "tools": tools}) == (
        None, {key: "alpha.txt", "oldString": "colour = red", "newString": "colour = teal"})
assert reply({"messages": [{"role": "user", "content": edit}, call, output], "tools": tools}) == ("done", None)
summary, _ = reply({"input": [{"role": "user", "content": "The meeting code is 4217."}, {"role": "user", "content": "<template>"}]})
assert "4217" in summary
summary, _ = reply({"input": [{"role": "user", "content": "The meeting code is 2750. The door number is 6402."}, {"role": "user", "content": "<template>"}]})
assert "meeting code is 2750" in summary and "door number is 6402" in summary

def unexpected_lookup(*args):
    raise AssertionError("The loopback fixture must not require reverse DNS")

socket.getfqdn = unexpected_lookup
client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
peer = harness["Peer"]()
try:
    def post(path, body):
        request = urllib.request.Request(peer.base + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
        with client.open(request, timeout=10) as response:
            return response.read().decode()
    assert '"content": "ok"' in post("/chat/completions", {"messages": [user]})
    events = post("/responses", {"input": [user]})
    assert events.startswith("event: response.created") and "event: response.completed" in events
    try:
        post("/chat/completions", {"messages": [user, call]})
    except urllib.error.HTTPError as error:
        assert error.code == 400
        error.close()
    else:
        raise AssertionError("an unanswered call was accepted")
    assert [(item["api"], bool(item["problem"])) for item in peer.requests] == [("chat", False), ("responses", False), ("chat", True)]
finally:
    peer.close()
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("reads edit rows, summaries and Runs of both majors in the switch scenario", () => {
    const result = run("python3", ["-B", "-c", `
from runpy import run_path
from types import SimpleNamespace

harness = run_path("scripts/live-switch.py")
entry, row = harness["entry"], harness["ROW_ID"] + "session_0"
native = entry(2, {"type": "assistant", "status": "completed", "model": {"providerID": "cursor", "id": "m"}, "content": [
    {"type": "text", "text": "ok"},
    {"type": "tool", "id": row, "executed": True, "state": {"status": "error"}},
    {"type": "tool", "id": row, "state": {"status": "completed"}},
]})
classic = entry(1, {"info": {"role": "assistant", "providerID": "cursor", "modelID": "m", "finish": "stop"}, "parts": [
    {"type": "text", "text": "ok"},
    {"type": "tool", "callID": row, "metadata": {"providerExecuted": True}, "state": {"status": "error"}},
    # A row bound to the host's own call is that call.
    {"type": "tool", "callID": row, "state": {"status": "completed"}},
]})
for found in (native, classic):
    assert (found["kind"], found["model"], found["text"], found["rows"], found["done"]) == ("assistant", "cursor/m", "ok", ["error"], True), found
assert entry(2, {"type": "compaction", "status": "completed", "summary": "S"})["kind"] == "compaction"
assert entry(1, {"info": {"role": "assistant", "summary": True, "finish": "stop"}, "parts": []})["kind"] == "compaction"
assert entry(1, {"info": {"role": "user"}, "parts": [{"type": "compaction", "tail_start_id": "msg"}]})["tail"]

assert entry(2, {"type": "assistant", "content": [{"type": "reasoning", "text": "It is 4217."}]})["reasoning"] == "It is 4217."
assert entry(1, {"info": {"role": "assistant"}, "parts": [{"type": "reasoning", "text": "It is 4217."}]})["reasoning"] == "It is 4217."

trace = """cache diagnosis: sessionKey=ses_a conversationId=one build=x continuity=cold coldReason=new
cache diagnosis: sessionKey=ses_b conversationId=two build=x continuity=warm coldReason=-
cache diagnosis: sessionKey=ses_a conversationId=three build=x continuity=warm coldReason=-
"""
server = SimpleNamespace(trace_since=lambda start: trace)
assert harness["Server"].runs(server, "ses_a", 0) == [("cold", "new"), harness["WARM"]]
assert harness["Server"].conversations(server, "ses_a", 0) == ["one", "three"]
harness["require_runs"]([harness["WARM"]], [harness["WARM"]], "kept")

def recalled(answers, **options):
    """Each answer is the text and the reasoning of one reply."""
    asked = []
    replies = [{"text": text, "reasoning": reasoning} for text, reasoning in answers]
    fake = SimpleNamespace(model="cursor/m", trace_size=lambda: 0, runs=lambda session, start: [harness["REBUILT"]],
                           answered=lambda session, model, text: asked.append(text) or replies[len(asked) - 1])
    return harness["recall"](fake, "ses_a", "Which code?", "4217", **options), len(asked)

# The model list is empty until the plugins have loaded.
listed = iter([[], [{"providerID": "cursor", "id": "m", "limit": {"context": 200_000}}]])
assert harness["Server"].context_window(
    SimpleNamespace(model="cursor/m", request=lambda method, path: {"data": next(listed)})) == 200_000

assert recalled([("It is 4217.", "")]) == ([harness["REBUILT"]], 1)
assert recalled([("ok", ""), ("4217", "")]) == ([harness["REBUILT"]], 2)
# Cursor can know the code and still send "ok", or no text.
assert recalled([("ok", "The code is 4217."), ("", "")]) == ([harness["REBUILT"]], 2)
for lost in (lambda: recalled([("ok", "No code here."), ("UNKNOWN", "")]),
             # A request that waited for this answer has to be answered at once.
             lambda: recalled([("ok", "The code is 4217.")], again=False),
             lambda: harness["require_runs"]([], [harness["WARM"]], "kept")):
    try:
        lost()
    except harness["Failure"]:
        continue
    raise AssertionError("a lost history passed")
`], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("skips before configure when the key is unset", () => {
    const result = bash(["scripts/live-test.sh"], { env: without(["CURSOR_API_KEY"]) })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("LIVE_TEST=skipped")
  })

  it.skipIf(posixOnly)("fails when opencode is not on PATH", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-no-opencode-"))
    fs.mkdirSync(path.join(directory, "dist"), { recursive: true })
    fs.mkdirSync(path.join(directory, "scripts"), { recursive: true })
    fs.writeFileSync(path.join(directory, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(directory, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(directory, "dist/plugin-opencode2.js"), "export default {}\n")
    fs.copyFileSync(path.join(root, "scripts/live-test.sh"), path.join(directory, "scripts/live-test.sh"))
    fs.copyFileSync(path.join(root, "scripts/configure-opencode.sh"), path.join(directory, "scripts/configure-opencode.sh"))
    try {
      const result = bash([path.join(directory, "scripts/live-test.sh")], {
        env: without([], { CURSOR_API_KEY: "not-a-real-key", PATH: SYSTEM_PATH }),
      })
      expect(result.status).toBe(1)
      expect(`${result.stdout}${result.stderr}`).toContain("LIVE_TEST=failed")
      expect(`${result.stdout}${result.stderr}`).toContain("opencode1 (OpenCode 1.x)")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("fails when OpenCode 1.x is missing and does not skip", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-no-opencode1-"))
    const bin = path.join(directory, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\necho should-not-run > \"$HOME/ran\"\nexit 0\n")
    fs.chmodSync(path.join(bin, "opencode"), 0o755)
    try {
      const result = bash(["scripts/live-test.sh"], {
        env: without([], { CURSOR_API_KEY: "not-a-real-key", HOME: directory, PATH: `${bin}:${SYSTEM_PATH}` }),
      })
      expect(result.status).toBe(1)
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain("LIVE_TEST=failed")
      expect(output).toContain("opencode1 (OpenCode 1.x)")
      expect(output).not.toContain("LIVE_TEST=skipped")
      expect(output).not.toContain("LIVE_TEST=passed")
      expect(fs.existsSync(path.join(directory, "ran"))).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("cloud agent install", () => {
  it("matches the environment install string and the config writer", () => {
    const script = fs.readFileSync(path.join(root, "scripts/cloud-agent-install.sh"), "utf8")
    const configure = fs.readFileSync(path.join(root, "scripts/configure-opencode.sh"), "utf8")
    // A checkout may keep this tracked file out of its working tree (skip-worktree),
    // so Cursor does not apply it locally; compare the tracked copy then.
    const environmentFile = path.join(root, ".cursor/environment.json")
    const environmentText = fs.existsSync(environmentFile)
      ? fs.readFileSync(environmentFile, "utf8")
      : spawnSync("git", ["show", ":.cursor/environment.json"], { cwd: root, encoding: "utf8" }).stdout
    const environment = JSON.parse(environmentText) as {
      install: string
    }
    expect(environment.install).toBe(script)
    expect(environment.install).not.toContain("OPENCODE_PIN")
    expect(environment.install).not.toContain("2.2.5")
    expect(environment.install).not.toContain("bash -s -- --version")
    expect(environment.install).toContain("https://opencode.ai/v2/install | bash -s -- --no-modify-path")
    expect(environment.install).toContain("https://opencode.ai/install | bash -s -- --no-modify-path")
    expect(environment.install).toContain("bash -o pipefail -c")
    expect(environment.install).toContain("https://opencode.ai/update/api/latest/cli/npm")
    expect(environment.install).toContain("https://registry.npmjs.org/opencode-ai/latest")
    expect(environment.install).toContain("https://github.com/oven-sh/bun/releases/latest")
    expect(environment.install).toContain("https://bun.sh/install | bash")
    expect(environment.install).not.toContain("bun-v1.")
    expect(environment.install).toContain('HOME="$opencode1_home"')
    expect(environment.install).not.toContain("1.19.5")
    expect(environment.install).not.toContain("2.2.6")
    expect(environment.install).not.toContain("scripts/configure-opencode.sh")
    expect(environment.install).not.toContain("scripts/cloud-agent-install.sh")
    expect(environment.install).not.toContain("opencode.json")
    expect(environment.install).not.toContain("CURSOR_REVIEW_PLUGIN")
    expect(script).not.toContain("<<'PY'")
    expect(configure).toContain("CURSOR_REVIEW_PLUGIN_INIT")
    expect(configure).toContain("dist/plugin.js")
    expect(configure).toContain("cursor-review.mjs")
  })

  it.skipIf(posixOnly)("does not install when sourced, and reads a reported version", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "install-source-"))
    const bin = path.join(directory, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(
      path.join(bin, "curl"),
      `#!/bin/sh
echo called > "$HOME/curl-called"
url=""
for arg in "$@"; do
  case "$arg" in
    http*) url="$arg" ;;
  esac
done
case "$url" in
  *github.com/oven-sh/bun/releases/latest*) printf '%s' 'https://github.com/oven-sh/bun/releases/tag/bun-v9.9.9' ;;
  *) exit 1 ;;
esac
`,
    )
    fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\necho 'opencode v9.9.9'\n")
    fs.chmodSync(path.join(bin, "curl"), 0o755)
    fs.chmodSync(path.join(bin, "opencode"), 0o755)
    try {
      const result = bashHere(
        `
        set -euo pipefail
        source scripts/cloud-agent-install.sh
        printf 'parsed %s\\n' "$(opencode_version_from_metadata '{"version":"v9.9.9","package":"@opencode/cli"}')"
        printf 'match %s\\n' "$(opencode_version_of "$BIN/opencode")"
        printf 'missing %s\\n' "$(opencode_version_of "$BIN/missing")"
        printf 'one %s\\n' "$(opencode1_release_version '{"version":"1.2.3"}')"
        if opencode1_release_version '{"version":"2.2.6"}' >/dev/null; then printf 'accepted\\n'; else printf 'rejected\\n'; fi
        if [[ -f "$HOME/curl-called" ]]; then printf 'curl-during-source\\n'; else printf 'no-curl-during-source\\n'; fi
        printf 'bun %s\\n' "$(latest_bun_version)"
        printf 'sourced\\n'
        `,
        { HOME: directory, PATH: `${bin}:${SYSTEM_PATH}`, BIN: bin },
      )
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("parsed 9.9.9\nmatch 9.9.9\nmissing \none 1.2.3\nrejected\nno-curl-during-source\nbun 9.9.9\nsourced\n")
      expect(fs.readFileSync(path.join(directory, "curl-called"), "utf8")).toContain("called")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("stops when an older OpenCode 1.x download fails", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "install-old1-"))
    const bin = path.join(directory, "bin")
    const older = path.join(directory, ".opencode1", ".opencode", "bin", "opencode")
    const current2 = path.join(directory, ".opencode", "bin", "opencode")
    fs.mkdirSync(bin)
    fs.mkdirSync(path.dirname(older), { recursive: true })
    fs.mkdirSync(path.dirname(current2), { recursive: true })
    fs.mkdirSync(path.join(directory, ".bun", "bin"), { recursive: true })
    fs.writeFileSync(path.join(directory, ".bun", "bin", "bun"), "#!/bin/sh\necho 9.9.9\n")
    fs.chmodSync(path.join(directory, ".bun", "bin", "bun"), 0o755)
    fs.writeFileSync(current2, "#!/bin/sh\necho 'opencode v9.9.9'\n")
    fs.chmodSync(current2, 0o755)
    fs.writeFileSync(older, "#!/bin/sh\necho '1.0.1'\n")
    fs.chmodSync(older, 0o755)
    fs.writeFileSync(path.join(bin, "sudo"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$HOME/sudo.log\"\nexit 0\n")
    fs.chmodSync(path.join(bin, "sudo"), 0o755)
    fs.writeFileSync(
      path.join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/curl.log"
url=""
for arg in "$@"; do
  case "$arg" in
    http*) url="$arg" ;;
  esac
done
case "$url" in
  *github.com/oven-sh/bun/releases/latest*) printf '%s' 'https://github.com/oven-sh/bun/releases/tag/bun-v9.9.9' ;;
  *update/api/latest/cli/npm*) printf '%s\\n' '{"version":"9.9.9"}' ;;
  *opencode-ai/latest*) printf '%s\\n' '{"version":"1.2.3"}' ;;
  *) exit 1 ;;
esac
`,
    )
    fs.chmodSync(path.join(bin, "curl"), 0o755)
    try {
      const result = bash(["scripts/cloud-agent-install.sh"], {
        env: without([], { HOME: directory, PATH: `${bin}:${SYSTEM_PATH}` }),
      })
      expect(result.status).not.toBe(0)
      expect(result.stdout).not.toContain("OpenCode 1.x")
      // The installer runs with the private prefix as HOME, so its curl log is there.
      expect(fs.readFileSync(path.join(directory, ".opencode1", "curl.log"), "utf8")).toContain("https://opencode.ai/install")
      expect(fs.readFileSync(older, "utf8")).toContain("echo '1.0.1'")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("upgrades an older Bun and stops when that download fails", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "install-old-bun-"))
    const bin = path.join(directory, "bin")
    const bun = path.join(directory, ".bun", "bin", "bun")
    fs.mkdirSync(bin)
    fs.mkdirSync(path.dirname(bun), { recursive: true })
    fs.writeFileSync(bun, "#!/bin/sh\necho 1.0.0\n")
    fs.chmodSync(bun, 0o755)
    fs.writeFileSync(
      path.join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/curl.log"
url=""
for arg in "$@"; do
  case "$arg" in
    http*) url="$arg" ;;
  esac
done
case "$url" in
  *github.com/oven-sh/bun/releases/latest*) printf '%s' 'https://github.com/oven-sh/bun/releases/tag/bun-v9.9.9' ;;
  *bun.sh/install*) exit 1 ;;
  *) exit 1 ;;
esac
`,
    )
    fs.chmodSync(path.join(bin, "curl"), 0o755)
    try {
      const result = bash(["scripts/cloud-agent-install.sh"], {
        env: without([], { HOME: directory, PATH: `${bin}:${SYSTEM_PATH}` }),
      })
      expect(result.status).not.toBe(0)
      expect(result.stdout).toContain("Installing Bun 9.9.9")
      expect(fs.readFileSync(path.join(directory, "curl.log"), "utf8")).toContain("https://bun.sh/install")
      expect(fs.readFileSync(bun, "utf8")).toContain("echo 1.0.0")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("stops when the OpenCode installer cannot be downloaded", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "install-fail-"))
    const bin = path.join(directory, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "curl"), "#!/bin/sh\necho called > \"$HOME/curl-called\"\nexit 1\n")
    fs.chmodSync(path.join(bin, "curl"), 0o755)
    try {
      const result = bash(["scripts/cloud-agent-install.sh"], {
        env: without([], { HOME: directory, PATH: `${bin}:${SYSTEM_PATH}` }),
      })
      expect(result.status).not.toBe(0)
      expect(fs.readFileSync(path.join(directory, "curl-called"), "utf8")).toContain("called")
      expect(fs.existsSync(path.join(directory, ".bun"))).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

/** An env without PATH still finds the system tools, NixOS included. */
function bashHere(script: string, env?: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  return bash(["-c", script], { env: env && !("PATH" in env) ? { PATH: SYSTEM_PATH, ...env } : env })
}

describe("isolated check", () => {
  it.skipIf(posixOnly)("rejects missing, injected, and non-GitHub targets before git runs", () => {
    expect(bash(["scripts/isolated-check.sh"]).status).toBe(2)
    expect(bash(["scripts/isolated-check.sh", "--live"]).status).toBe(2)
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-git-"))
    const bin = path.join(directory, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho called > \"$HOME/git-called\"\nexit 1\n")
    fs.chmodSync(path.join(bin, "git"), 0o755)
    try {
      const env = without([], { HOME: directory, PATH: `${bin}:${SYSTEM_PATH}` })
      for (const target of ["12;rm -rf /", "https://evil.example/pull/1", "https://github.com/a/b/commit/1", "--local"]) {
        const result = bash(["scripts/isolated-check.sh", target], { env })
        expect(result.status, target).toBe(2)
      }
      expect(fs.existsSync(path.join(directory, "git-called"))).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("parses a pull number and a canonical pull URL", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-origin-"))
    try {
      expect(run("git", ["init", "--quiet", directory]).status).toBe(0)
      expect(run("git", ["-C", directory, "remote", "add", "origin", "https://github.com/oakimov/cursor-opencode-provider.git"]).status).toBe(0)
      const result = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        [[ -f "$ROOT/scripts/isolated-check.sh" ]]
        ROOT="$FIXTURE_REPOSITORY"
        show() {
          if check_parse_target "$1"; then printf 'ok %s\\n' "$pr"; else printf 'bad\\n'; fi
        }
        show 156
        show '12;rm -rf /'
        show 'https://github.com/oakimov/cursor-opencode-provider/pull/156'
        show 'https://github.com/oakimov/cursor-opencode-provider/pull/156/files'
        show 'https://github.com/oakimov/cursor-opencode-provider/pull/156?w=1'
        show 'https://github.com/unrelated/project/pull/156'
        show 'https://evil.example/pull/1'
        show --local
      `, { ...process.env, FIXTURE_REPOSITORY: directory })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stderr).not.toContain("x-access-token")
      expect(result.stdout).toBe([
        "ok 156",
        "bad",
        "ok 156",
        "ok 156",
        "ok 156",
        "bad",
        "bad",
        "bad",
      ].join("\n") + "\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("does not fetch when the pull URL names a different repository", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-foreign-"))
    const log = path.join(directory, "git.log")
    try {
      const result = bashHere(
        `
        set -euo pipefail
        source scripts/isolated-check.sh
        git() {
          printf '%s\\n' "$*" >> "$LOG"
          if [[ "$*" == *"remote get-url"* ]]; then
            printf '%s\\n' "https://x-access-token:supersecret@github.com/oakimov/cursor-opencode-provider"
            return 0
          fi
          if [[ "$*" == *fetch* ]]; then
            printf 'FETCHED\\n' >> "$LOG"
            return 0
          fi
          echo "unexpected git $*" >&2
          return 1
        }
        check_main "https://github.com/unrelated/project/pull/156"
        `,
        { LOG: log },
      )
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain("Refusing unrelated/project")
      expect(`${result.stdout}${result.stderr}`).not.toContain("supersecret")
      expect(fs.readFileSync(log, "utf8")).not.toContain("FETCHED")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("places a tool linked from outside /usr/bin on the boundary PATH", () => {
    // macOS's default temp directory is a symlink; the tool file is reported resolved.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-tool-link-"))
    const src = path.join(directory, "src")
    const bin = path.join(directory, "bin")
    const hidden = path.join(directory, "hidden")
    const real = path.join(hidden, "opencode-real")
    const secret = path.join(hidden, "secret")
    fs.mkdirSync(src)
    fs.mkdirSync(bin)
    fs.mkdirSync(hidden)
    fs.writeFileSync(real, "#!/bin/sh\necho tool-ok\n")
    fs.chmodSync(real, 0o755)
    fs.writeFileSync(secret, "SECRET\n", { mode: 0o600 })
    fs.symlinkSync(real, path.join(bin, "opencode"))
    const env = { PATH: `${bin}:${SYSTEM_PATH}` }
    fs.symlinkSync(selectedPython(), path.join(bin, "python3"))
    try {
      const decision = bashHere(`
        set -euo pipefail
        source scripts/isolate-run.sh
        if isolate_tool_file true; then echo 'true-mounted'; else echo 'true-visible'; fi
        isolate_tool_file opencode
      `, env)
      expect(decision.status, decision.stderr).toBe(0)
      expect(decision.stdout).toBe(`true-visible\n${fs.realpathSync(real)}\n`)
      if (hostKernel() !== "Linux") return
      const ran = bash(["scripts/isolate-run.sh", "--src", src, "--tool", "opencode", "--", "/bin/sh", "-c", 'printf "where=%s\\n" "$(command -v opencode)"; opencode; if ls "$1" >/dev/null 2>&1; then echo LEAK; else echo hidden; fi', "sh", hidden], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? SYSTEM_PATH}` },
      })
      expect(ran.status, `${ran.stdout}\n${ran.stderr}`).toBe(0)
      expect(ran.stdout).toContain("where=/opt/tools/opencode")
      expect(ran.stdout).toContain("tool-ok")
      expect(ran.stdout).toContain("hidden")
      expect(ran.stdout).not.toContain("SECRET")
      expect(ran.stdout).not.toContain("LEAK")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  // bash expands a leading ~ in a PATH entry and finds the profile's tools there.
  for (const [spelling, entry] of [["absolute", (profile: string) => profile], ["~", () => "~/profile"]] as const) {
    it.skipIf(posixOnly)(`links the system tools by their store path on NixOS, with the profile on PATH as ${spelling}`, () => {
      const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-nix-tools-")))
      const store = path.join(directory, "store")
      const wrappers = path.join(directory, "wrappers")
      const profile = path.join(directory, "profile")
      const linked = path.join(directory, "root/usr/bin")
      const tool = (file: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
        return file
      }
      try {
        // coreutils is one binary under many names, reached through a profile.
        const coreutils = tool(path.join(store, "coreutils/bin/coreutils"))
        const mount = tool(path.join(store, "util-linux/bin/mount"))
        const gh = tool(path.join(store, "gh/bin/gh"))
        tool(path.join(wrappers, "mount"))
        fs.symlinkSync(selectedPython(), path.join(wrappers, "python3"))
        fs.mkdirSync(profile)
        for (const name of ["cat", "true"]) fs.symlinkSync(coreutils, path.join(profile, name))
        fs.symlinkSync(mount, path.join(profile, "mount"))
        fs.symlinkSync(gh, path.join(profile, "gh"))
        const result = bashHere(`
          set -euo pipefail
          source scripts/isolate-run.sh
          isolate_nix_store="$STORE"
          isolate_link_tools "$LINKED"
          # What a nested boundary finds in /usr/bin.
          isolate_usr_bin="$LINKED"
          isolate_nix_layout
          if isolate_tool_file true; then echo mounted; else echo visible; fi
          isolate_tool_file gh
        `, { STORE: store, LINKED: linked, HOME: directory, PATH: `${wrappers}:${entry(profile)}:${SYSTEM_PATH}` })
        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout).toBe(`visible\n${gh}\n`)
        expect(Object.fromEntries(fs.readdirSync(linked).map((name) => [name, fs.readlinkSync(path.join(linked, name))])))
          .toEqual({ cat: coreutils, true: coreutils, mount })
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })
  }

  // A relative PATH entry stops resolving after a cd, so the shell that runs
  // isolate-run.sh can miss a python3 its caller found.
  it.skipIf(posixOnly)("isolate-run.sh refuses before staging when its shell cannot find python3", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-no-python-")))
    const bin = path.join(directory, "bin")
    const src = path.join(directory, "src")
    const tmp = path.join(directory, "tmp")
    for (const dir of [bin, src, tmp]) fs.mkdirSync(dir)
    try {
      // What isolate-run.sh runs before its first python3 step, without python3.
      const names = ["bash", "uname", "mktemp", "rm", "mkdir", process.platform === "darwin" ? "sandbox-exec" : "unshare"]
      const found = bash(["-c", 'for tool in "$@"; do command -v "$tool" || true; done', "bash", ...names], {
        env: { PATH: SYSTEM_PATH },
      })
      const tools = found.stdout.trim().split("\n").filter(Boolean)
      for (const tool of tools) fs.symlinkSync(tool, path.join(bin, path.basename(tool)))
      expect(tools.map((tool) => path.basename(tool))).toContain("bash")
      const result = run(path.join(bin, "bash"), [path.join(root, "scripts/isolate-run.sh"), "--src", src, "--", "/bin/sh", "-c", "true"], {
        env: { PATH: bin, TMPDIR: tmp },
      })
      expect(result.status, result.stderr).toBe(2)
      expect(result.stderr).toContain("ISOLATION=unavailable\npython3 is required to set up the boundary.")
      expect(result.stderr).not.toContain("command not found")
      expect(fs.readdirSync(tmp)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(!fs.existsSync("/usr/bin/cat") && !fs.existsSync("/bin/cat"))("keeps the usual tools where Nix is only installed", () => {
    const store = fs.mkdtempSync(path.join(os.tmpdir(), "review-nix-store-"))
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "review-nix-bin-"))
    try {
      for (const name of ["python3", "awk"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      const layout = `
        source scripts/isolated-check.sh
        isolate_nix_store="$STORE"
        if isolate_nix_layout; then echo nix; else echo usual; fi
      `
      const result = bashHere(layout, { STORE: store, PATH: SYSTEM_PATH })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("usual\n")
      expect(SYSTEM_PATH).toBe("/usr/bin:/bin")
      const tools = bashHere(`${layout}\ncheck_tool_path`, { STORE: store, PATH: `${SYSTEM_PATH}:${bin}` })
      expect(tools.stdout).not.toContain(bin)
    } finally {
      fs.rmSync(store, { recursive: true, force: true })
      fs.rmSync(bin, { recursive: true, force: true })
    }
  })

  // Needs its own sandbox profile, which cannot be applied inside another.
  it.skipIf(posixOnly || process.env.CURSOR_ISOLATE_SANDBOX === "1")("runs a native runtime binary without exposing its install directory", () => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "review-native-runtime-"))
    const src = path.join(directory, "src")
    const bin = path.join(directory, "bin")
    const homeInstall = path.join(directory, "private-install")
    fs.mkdirSync(src)
    fs.mkdirSync(bin)
    fs.mkdirSync(homeInstall)
    const native = path.join(homeInstall, "runtime")
    fs.copyFileSync(process.execPath, native)
    fs.chmodSync(native, 0o755)
    fs.symlinkSync(native, path.join(bin, "opencode"))
    try {
      const ran = bash(["scripts/isolate-run.sh", "--src", src, "--tool", "opencode", "--", "/bin/sh", "-c", 'printf "where=%s\\n" "$(command -v opencode)"; opencode --version; if ls "$1" >/dev/null 2>&1; then echo LEAK; else echo hidden; fi', "sh", homeInstall], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? SYSTEM_PATH}` },
      })
      expect(ran.status, `${ran.stdout}\n${ran.stderr}`).toBe(0)
      if (hostKernel() === "Linux") expect(ran.stdout).toContain("where=/opt/tools/opencode")
      else expect(ran.stdout).toMatch(/where=.+\/cursor-isolate-tools\.[^/]+\/opencode/)
      expect(ran.stdout).toContain("hidden")
      expect(ran.stdout).not.toContain("LEAK")
      expect(ran.stdout.trim().split("\n").some((line) => /\d+\.\d+/.test(line))).toBe(true)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("does not run the live script when checks fail, and adds only opencode to its PATH", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-live-path-"))
    const bin = path.join(directory, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\necho live-ok\n")
    fs.chmodSync(path.join(bin, "opencode"), 0o755)
    try {
      const decision = bashHere(`
        source scripts/isolated-check.sh
        check_live_action 0 0
        printf '\\n'
        check_live_action 0 1
        printf '\\n'
        check_live_action 1 0
        printf '\\n'
        check_live_action 1 1
        printf '\\n'
        CURSOR_REVIEW_TRUST=1
        check_live_action 1 0
        printf '\\n'
        CURSOR_REVIEW_TRUST_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
        check_live_action 1 0
        printf '\\n'
        CURSOR_API_KEY=harmless
        check_live_action 1 0
        printf '\\n'
        CURSOR_REVIEW_TRUST_SHA=not-a-commit
        check_live_action 1 0
        printf '\\n'
      `)
      expect(decision.status, decision.stderr).toBe(0)
      // The key is unset until the second trusted call.
      expect(decision.stdout).toBe("skip\nskip-failed\nskip-untrusted\nskip-failed\nskip-untrusted\nskip-no-key\nrun\nskip-untrusted\n")

      const result = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        trap check_cleanup EXIT
        check_begin_sandbox
        printf '%s\\n' "$isolate_tmp"
        check_tool_path
        printf '\\n'
        check_live_path
        printf '\\n'
        env -i PATH="$(check_live_path)" opencode
      `, { PATH: `${bin}:${SYSTEM_PATH}` })
      expect(result.status, result.stderr).toBe(0)
      const [tmp, toolPath, livePath, ran] = result.stdout.split("\n")
      expect(toolPath).not.toContain(bin)
      expect(livePath).toContain("opencode-bin")
      expect(livePath).not.toContain(bin)
      expect(ran).toBe("live-ok")
      expect(fs.existsSync(tmp!)).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("loads the worktree plugin from a private config and stops when OpenCode does not", () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "review-builtin-live-"))
    const bin = path.join(tree, "bin")
    const reviewHome = path.join(tree, "review-home")
    fs.mkdirSync(path.join(tree, "dist"), { recursive: true })
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(tree, "package.json"), JSON.stringify({ version: "9.9.9" }) + "\n")
    fs.writeFileSync(path.join(tree, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(tree, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(tree, "dist/plugin-opencode2.js"), "export default {}\n")
    const python = selectedPython()
    const timeoutLog = path.join(tree, "timeout.log")
    writeTimeoutAdapter(path.join(bin, "review-timeout"), python)
    fs.writeFileSync(
      path.join(bin, "read-marker.py"),
      `#!${python}
import os, pathlib, re, sys
text = pathlib.Path(os.environ["OPENCODE_CONFIG_DIR"], "plugins", "cursor", "index.js").read_text()
match = re.search(r"CURSOR_REVIEW_PLUGIN=\\S+ version=\\S+", text)
sys.stderr.write((match.group(0) if match else "no-marker") + "\\n")
`,
    )
    fs.chmodSync(path.join(bin, "read-marker.py"), 0o755)
    fs.writeFileSync(
      path.join(bin, "read-classic.py"),
      `#!${python}
import os, pathlib, re, sys
text = pathlib.Path(os.environ["OPENCODE_CONFIG_DIR"], "cursor-review.mjs").read_text()
match = re.search(r"CURSOR_REVIEW_PLUGIN=\\S+ version=\\S+", text)
sys.stderr.write((match.group(0) if match else "no-marker") + "\\n")
`,
    )
    fs.chmodSync(path.join(bin, "read-classic.py"), 0o755)
    fs.writeFileSync(
      path.join(bin, "opencode"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "opencode v2.2.6"
  exit 0
fi
mkdir -p "$TMPDIR/runtime-created"
printf native-library > "$TMPDIR/runtime-created/library.bin"
if [ "$1" = run ]; then
  ${JSON.stringify(python)} ${JSON.stringify(path.join(bin, "read-marker.py"))}
  printf '%s\\n' "CURSOR_REVIEW_PLUGIN_INIT count=1 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
  printf '%s\\n' '{"type":"text","part":{"type":"text","text":"pong"}}'
  exit 0
fi
echo "unexpected $*" >&2
exit 1
`,
    )
    fs.chmodSync(path.join(bin, "opencode"), 0o755)
    fs.writeFileSync(
      path.join(bin, "opencode1"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.19.5"
  exit 0
fi
mkdir -p "$TMPDIR/runtime-created"
printf native-library > "$TMPDIR/runtime-created/library.bin"
if [ "$1" = run ]; then
  ${JSON.stringify(python)} ${JSON.stringify(path.join(bin, "read-classic.py"))}
  printf '%s\\n' "CURSOR_REVIEW_PLUGIN_INIT count=1 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
  printf '%s\\n' '{"type":"text","part":{"type":"text","text":"pong"}}'
  exit 0
fi
echo "unexpected $*" >&2
exit 1
`,
    )
    fs.chmodSync(path.join(bin, "opencode1"), 0o755)
    fs.symlinkSync(python, path.join(bin, "python3"))
    const env = {
      HOME: tree,
      PATH: `${bin}:${SYSTEM_PATH}`,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      CURSOR_API_KEY: secret,
      OPENCODE_CONFIG_ROOT: tree,
      OPENCODE_REVIEW_HOME: reviewHome,
      LIVE_TEST_TIMEOUT: path.join(bin, "review-timeout"),
      LIVE_TEST_PYTHON: python,
      TIMEOUT_LOG: timeoutLog,
    }
    const tempRoot = path.join(reviewHome, "tmp")
    fs.mkdirSync(tempRoot, { recursive: true })
    fs.writeFileSync(path.join(tempRoot, "preexisting"), "keep")
    let aliasParent: string | undefined
    try {
      const passed = bash(["scripts/live-test.sh"], { env })
      expect(passed.status, `${passed.stdout}\n${passed.stderr}`).toBe(0)
      expect(fs.readdirSync(tempRoot)).toEqual(["preexisting"])
      expect(fs.readFileSync(path.join(tempRoot, "preexisting"), "utf8")).toBe("keep")
      const pluginPath = fs.realpathSync(path.join(tree, "dist/plugin-opencode2.js"))
      expect(passed.stdout).toContain(`WORKTREE=${tree}`)
      expect(passed.stdout).toContain(`PLUGIN_PATH=${pluginPath}`)
      expect(passed.stdout).toContain("PLUGIN_VERSION=9.9.9")
      expect(passed.stdout).toContain("OPENCODE_MAJOR=2")
      expect(passed.stdout).toContain("OPENCODE_MAJOR=1")
      expect(passed.stdout).toContain("OPENCODE_VERSION=opencode v2.2.6")
      expect(passed.stdout).toContain("OPENCODE_VERSION=1.19.5")
      expect(passed.stdout).toContain(`PLUGIN_LOADED=CURSOR_REVIEW_PLUGIN=${pluginPath} version=9.9.9`)
      const classicPath = fs.realpathSync(path.join(tree, "dist/plugin.js"))
      expect(passed.stdout).toContain(`PLUGIN_LOADED=CURSOR_REVIEW_PLUGIN=${classicPath} version=9.9.9`)
      expect(passed.stdout.match(/LIVE_TEST=passed/g)).toEqual(["LIVE_TEST=passed", "LIVE_TEST=passed"])
      // The fake hosts load no provider, so there is no trace to read.
      expect(passed.stdout.match(/LIVE_FRAMES .*/g)).toEqual(
        ["LIVE_FRAMES major=2 unknown=unrecorded", "LIVE_FRAMES major=1 unknown=unrecorded"])
      expect(passed.stdout).not.toContain(secret)
      expect(passed.stdout).toContain(fs.realpathSync(path.join(reviewHome, "config", "opencode2")))
      expect(passed.stdout).toContain(fs.realpathSync(path.join(reviewHome, "config", "opencode1")))
      const config = JSON.parse(fs.readFileSync(path.join(reviewHome, "config", "opencode2", "opencode.json"), "utf8"))
      expect(config.plugins).toHaveLength(1)
      expect(config.plugin).toBeUndefined()
      expect(config.permission.bash["*"]).toBe("deny")
      const classicConfig = JSON.parse(fs.readFileSync(path.join(reviewHome, "config", "opencode1", "opencode.json"), "utf8"))
      expect(classicConfig.plugins).toBeUndefined()
      expect(classicConfig.plugin).toHaveLength(1)
      expect(classicConfig.plugin[0]).toContain("cursor-review.mjs")
      expect(classicConfig.provider.cursor.npm).not.toContain("plugin.js")
      expect(classicConfig.provider.cursor.npm).toContain("index.js")
      expect(passed.stdout.match(/PLUGIN_INIT_COUNT=1/g)).toEqual(["PLUGIN_INIT_COUNT=1", "PLUGIN_INIT_COUNT=1"])
      expect(fs.existsSync(path.join(tree, ".opencode-local"))).toBe(false)
      const deadlines = fs.readFileSync(timeoutLog, "utf8")
      expect(deadlines).toContain("30 ")
      expect(deadlines).toContain("180 ")
      expect(deadlines).not.toContain("plugin")

      fs.writeFileSync(
        path.join(bin, "opencode"),
        `#!/bin/sh
if [ "$1" = plugin ]; then
  echo "CURSOR_REVIEW_PLUGIN=$CURSOR_REVIEW_PLUGIN_PATH version=$CURSOR_REVIEW_PLUGIN_VERSION" >&2
  exit 0
fi
echo "CURSOR_REVIEW_PLUGIN_INIT count=1 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
echo "CURSOR_REVIEW_PLUGIN_INIT count=2 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
printf '%s\\n' '{"type":"text","part":{"type":"text","text":"pong"}}'
exit 0
`,
      )
      fs.chmodSync(path.join(bin, "opencode"), 0o755)
      aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), "review-alias-"))
      const alias = path.join(aliasParent, "root")
      fs.symlinkSync(tree, alias)
      expect(fs.realpathSync(alias)).toBe(fs.realpathSync(tree))
      expect(alias).not.toBe(fs.realpathSync(tree))
      const twice = bash(["scripts/live-test.sh"], { env: { ...env, OPENCODE_CONFIG_ROOT: alias } })
      expect(twice.status, `${twice.stdout}\n${twice.stderr}`).toBe(1)
      const opener = twice.stdout.split("OPENCODE_MAJOR=1")[0] ?? ""
      expect(opener).toContain("initialized the provider 2 times")
      expect(opener).toContain(`path=${pluginPath}`)
      expect(opener).not.toContain("LIVE_TEST=passed")
      expect(twice.stdout).not.toContain(`${alias}/dist/plugin-opencode2.js`)
      expect(twice.stdout).toContain("LIVE_TEST=passed")

      fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\nmkdir -p \"$TMPDIR/runtime-created\"\nprintf native-library > \"$TMPDIR/runtime-created/library.bin\"\nif [ \"$1\" = run ]; then echo ran > \"$HOME/ran-model\"; fi\nexit 0\n")
      const failed = bash(["scripts/live-test.sh"], { env: { ...env, HOME: tree } })
      expect(failed.status).toBe(1)
      expect(failed.stdout).toContain("LIVE_TEST=failed")
      expect(failed.stdout).toContain("did not load")
      expect(fs.readdirSync(tempRoot)).toEqual(["preexisting"])
      expect(fs.existsSync(path.join(tree, "ran-model"))).toBe(true)
    } finally {
      if (aliasParent) fs.rmSync(aliasParent, { recursive: true, force: true })
      fs.rmSync(tree, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("reports the frame layouts a live run did not recognize, and never a missing trace as none", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-frames-"))
    const log = path.join(directory, "provider.log")
    const source = fs.readFileSync(path.join(root, "scripts/live-test.sh"), "utf8")
    const body = source.slice(source.indexOf("report_live_frames() {"), source.indexOf("record_live_stats() {"))
    const python = selectedPython()
    const report = () => {
      const result = bashHere(`set -euo pipefail\nlive_python() { echo "$PYTHON"; }\n${body}\nPATH="" report_live_frames 2 "$LOG"`,
        { ...process.env, LOG: log, PYTHON: python })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout
    }
    const stamp = "[2026-12-23T00:00:00.000Z] "
    const done = stamp + "recovery: pump-complete hostSessionId=a sessionId=b attempt=0 closed=true\n"
    const unknown = (layout: string) => `${stamp}replay frame unknown: layout=${layout} bytes=9\n`
    const id = stamp + "#2 replay text delta: messageId=present\n"
    const unseen = "LIVE_TEXT_DELTA major=2 messageId=unrecorded\n"
    try {
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=unrecorded\n" + unseen)
      const observed = run("bun", ["--no-env-file", "-e", `
        import { textDelta } from "./scripts/lib/cursor-frames.mjs"
        import { analyzeReplayFrame } from "./src/replay-safety.ts"
        import { decodeMessage, encodeMessage } from "./src/protocol/messages.ts"
        const plain = encodeMessage("AgentServerMessage", { interaction_update: { text_delta: { text: "plain" } } })
        for (const frame of [plain, textDelta("private-text", "private-id"),
                             textDelta("private-text", "private-id", { repeatId: true })]) {
          const { interaction_update: interactionUpdate } = decodeMessage("AgentServerMessage", frame)
          analyzeReplayFrame(frame, { interactionUpdate })
        }
      `], { env: { ...process.env, CURSOR_PROVIDER_DEBUG: "2", CURSOR_PROVIDER_DEBUG_FILE: log } })
      expect(observed.status, observed.stderr).toBe(0)
      const trace = fs.readFileSync(log, "utf8")
      expect(trace).not.toMatch(/private-(text|id)/)
      expect(trace.match(/replay text delta: messageId=\w+/g)).toEqual([
        "replay text delta: messageId=absent", "replay text delta: messageId=present",
      ])
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=unrecorded\nLIVE_TEXT_DELTA major=2 messageId=absent,present\n")
      fs.writeFileSync(log, unknown("1:2{1:2{1:2,3:2},25:0}"))
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=1:2{1:2{1:2,3:2},25:0}\n" + unseen)
      fs.writeFileSync(log, done)
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=none\n" + unseen)
      fs.writeFileSync(log, id + done.replace("closed=true", "closed=false"))
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=unrecorded\nLIVE_TEXT_DELTA major=2 messageId=present\n")
      for (const bad of ["decode FAILED (skipping non-request frame):", "gunzip FAILED (skipping frame):",
                         "replay frame unknown: layout= bytes=0", "replay frame unknown: layout=private bytes=9"]) {
        fs.writeFileSync(log, stamp + bad + "\n" + done)
        expect(report()).toBe("LIVE_FRAMES major=2 unknown=?\n" + unseen)
      }
      fs.writeFileSync(log, unknown("5:2{1:2}") + unknown("1:2{1:2{1:2,3:2},25:0}") + unknown("5:2{1:2}") + done)
      fs.appendFileSync(log, id + id.replace("present", "absent"))
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=1:2{1:2{1:2,3:2},25:0} 5:2{1:2}\n" +
        "LIVE_TEXT_DELTA major=2 messageId=absent,present\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("drops reviewer secrets and removes the sandbox on exit", () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-isolate-src-"))
    const result = bashHere(`
      set -euo pipefail
      source scripts/isolated-check.sh
      trap check_cleanup EXIT
      check_begin_sandbox
      printf 'home %s\\n' "$isolate_home"
      ISOLATE_SRC="$SRC" check_run_isolated /bin/sh -c 'printf "KEY=%s\\nSECRET=%s\\nAPPKEY=%s\\nHOME=%s\\nTMP=%s\\n" "\${CURSOR_API_KEY-}" "\${SECRET_TOKEN-}" "\${REVIEW_APP_PRIVATE_KEY-}" "$HOME" "$TMPDIR"'
    `, { ...process.env, CURSOR_API_KEY: secret, SECRET_TOKEN: "super-secret", REVIEW_APP_PRIVATE_KEY: "app-key-material", SRC: src })
    fs.rmSync(src, { recursive: true, force: true })
    expect(result.status, result.stderr).toBe(0)
    const home = result.stdout.match(/^home (\S+)$/m)?.[1]
    expect(home).toBeTruthy()
    expect(result.stdout).toContain("KEY=")
    expect(result.stdout).not.toContain(secret)
    expect(result.stdout).not.toContain("super-secret")
    expect(result.stdout).not.toContain("app-key-material")
    expect(result.stdout).toContain("APPKEY=")
    if (hostKernel() === "Linux") {
      expect(result.stdout).toContain("HOME=/home/reviewer")
      expect(result.stdout).toContain("TMP=/tmp")
    } else {
      expect(result.stdout).toContain("HOME=")
      expect(result.stdout).not.toContain(`HOME=${process.env.HOME}`)
      expect(result.stdout).not.toContain("HOME=/home/reviewer")
    }
    expect(fs.existsSync(home!)).toBe(false)
  })

  it.skipIf(posixOnly)("keeps the output of a failed check, without credentials, after its trees are gone", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-kept-")))
    const results = path.join(directory, "results")
    const check = (step: string, finish: string) => bashHere(`
      set -uo pipefail
      source scripts/isolated-check.sh
      pr=7
      worktree="$(mktemp -d "$TREES/tree.XXXXXX")"
      compare_dir="$(mktemp -d "$TREES/compare.XXXXXX")"
      trap check_cleanup EXIT
      check_open_logs 1234567890abcdef
      step() { ${step}; }
      code=0
      check_kept STEP step || code=$?
      echo "step=$code kept=$(ls "$check_log_dir") pipes=$(ls "$compare_dir")"
      ${finish}
    `, { TREES: path.join(directory, "trees"), CURSOR_TEST_RESULTS: results, CURSOR_API_KEY: secret })
    fs.mkdirSync(path.join(directory, "trees"))
    try {
      const failed = check('echo "out key=$CURSOR_API_KEY"; echo "err" >&2; return 5', 'exit "$code"')
      expect(failed.status, failed.stderr).toBe(5)
      expect(failed.stdout).toContain("step=5 kept=STEP.log pipes=\n")
      expect(failed.stdout).toContain("err\n")
      const logs = failed.stdout.match(/^CHECK_LOGS=(.+)$/m)?.[1]
      expect(path.dirname(logs!)).toBe(results)
      expect(fs.readFileSync(path.join(logs!, "STEP.log"), "utf8")).toBe("out key=[redacted]\nerr\n")
      expect(fs.readdirSync(path.join(directory, "trees"))).toEqual([])

      // Another run's logs stay when a clean one removes its own.
      for (const code of ["0", "3"]) {
        const clean = check("echo fine", `exit ${code}`)
        expect(clean.status, clean.stderr).toBe(Number(code))
        expect(clean.stdout).toContain("fine\n")
        expect(clean.stdout).not.toContain("CHECK_LOGS=")
      }
      expect(fs.readdirSync(results)).toEqual([path.basename(logs!)])

      // A process that holds the pipe open does not hold up the check.
      const before = performance.now()
      const held = check("sleep 60 & held=$!; echo held; return 1", 'kill "$held"; exit 1')
      expect(held.status, held.stderr).toBe(1)
      expect(performance.now() - before).toBeLessThan(25_000)
      expect(fs.readFileSync(path.join(held.stdout.match(/^CHECK_LOGS=(.+)$/m)![1]!, "STEP.log"), "utf8")).toBe("held\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("does not archive a commit other than the trusted one", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-trust-"))
    const log = path.join(directory, "git.log")
    const trusted = "a".repeat(40)
    const fetched = "b".repeat(40)
    try {
      const mismatch = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        git() {
          printf '%s\\n' "$*" >> "$LOG"
          if [[ "$*" == *fetch* ]]; then return 0; fi
          if [[ "$*" == *rev-parse* ]]; then printf '%s\\n' "$FETCHED"; return 0; fi
          if [[ "$*" == *archive* ]]; then printf 'ARCHIVED\\n' >> "$LOG"; return 0; fi
          echo "unexpected git $*" >&2
          return 1
        }
        tar() { printf 'TAR\\n' >> "$LOG"; }
        check_main 156
      `, { LOG: log, FETCHED: fetched, CURSOR_REVIEW_TRUST: "1", CURSOR_REVIEW_TRUST_SHA: trusted })
      expect(mismatch.status).toBe(2)
      expect(mismatch.stderr).toContain(`Fetched ${fetched}, not the trusted ${trusted}`)
      expect(mismatch.stdout).toContain(`Check commit: ${fetched}`)
      const trace = fs.readFileSync(log, "utf8")
      expect(trace).not.toContain("ARCHIVED")
      expect(trace).not.toContain("TAR")

      fs.writeFileSync(log, "")
      const moved = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        git() {
          if [[ "$*" == *rev-parse* ]]; then printf '%s\\n' "$MOVED"; return 0; fi
          return 1
        }
        check_refuse_moved_commit "$ARCHIVED"
      `, { MOVED: fetched, ARCHIVED: trusted, CURSOR_REVIEW_TRUST_SHA: trusted })
      expect(moved.status).toBe(2)
      expect(moved.stderr).toContain("Refusing to forward the key")
      expect(moved.stderr).toContain(fetched)

      const same = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        git() {
          if [[ "$*" == *rev-parse* ]]; then printf '%s\\n' "$MOVED"; return 0; fi
          return 1
        }
        check_refuse_moved_commit "$ARCHIVED"
      `, { MOVED: trusted, ARCHIVED: trusted, CURSOR_REVIEW_TRUST_SHA: trusted })
      expect(same.status, same.stderr).toBe(0)
      expect(same.stdout).toContain(`Check commit: ${trusted}`)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly).each([
    ["--live", "check_run_live"],
    ["--live-shell", "check_run_live_shell"],
    ["--live-switch", "check_run_live_switch"],
    ["--live-image", "check_run_live_image"],
  ])("%s receives the captured commit and key after the trust gate", (flag, runner) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-archive-sha-"))
    const log = path.join(directory, "git.log")
    const archiveArg = path.join(directory, "archive-arg")
    const trusted = "a".repeat(40)
    const other = "b".repeat(40)
    try {
      const result = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        check_base_commit="$OTHER"
        git() {
          printf '%s\\n' "$*" >> "$LOG"
          if [[ "$*" == *fetch* ]]; then return 0; fi
          if [[ "$*" == *rev-parse* ]]; then printf '%s\\n' "$TRUSTED"; return 0; fi
          if [[ "$*" == *diff* ]]; then return 0; fi
          if [[ "$*" == *archive* ]]; then
            printf '%s\\n' "\${@: -1}" > "$ARCHIVE_ARG"
            return 0
          fi
          echo "unexpected git $*" >&2
          return 1
        }
        tar() {
          local dest=""
          while [[ "$#" -gt 0 ]]; do
            if [[ "$1" == -C ]]; then dest="$2"; shift 2; continue; fi
            shift
          done
          [[ -n "$dest" ]]
          cat >/dev/null # git archive, the other end of this pipe, is done
          local obj
          obj="$(cat "$ARCHIVE_ARG")"
          if [[ "$obj" == FETCH_HEAD ]]; then obj="$OTHER"; fi
          printf '%s\\n' "$obj" > "$dest/REV"
        }
        check_step() { echo "\${1}=passed"; return 0; }
        ${runner}() {
          echo "LIVE_TREE_REVISION=$(cat "$1/REV")"
          if [[ -n "\${CURSOR_API_KEY:-}" ]]; then echo "KEY_WAS_AVAILABLE=1"; fi
          return 0
        }
        check_main 156 ${flag}
      `, {
        LOG: log,
        ARCHIVE_ARG: archiveArg,
        TRUSTED: trusted,
        OTHER: other,
        CURSOR_REVIEW_TRUST: "1",
        CURSOR_REVIEW_TRUST_SHA: trusted,
        CURSOR_API_KEY: "harmless",
        PATH: SYSTEM_PATH,
      })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain(`LIVE_TREE_REVISION=${trusted}`)
      expect(result.stdout).not.toContain(`LIVE_TREE_REVISION=${other}`)
      expect(result.stdout).toContain("KEY_WAS_AVAILABLE=1")
      expect(result.stdout).not.toContain("harmless")
      expect(fs.readFileSync(archiveArg, "utf8").trim()).toBe(trusted)
      expect(fs.readFileSync(log, "utf8")).not.toContain("archive FETCH_HEAD")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  describe.skipIf(posixOnly)("live re-fetch from the extracted archive", () => {
    // Real git: a stubbed one answers from any directory, and the archive has no .git.
    const runners = {
      "--live": "check_run_live",
      "--live-narration": "check_run_live_narration",
      "--live-compaction": "check_run_live_compaction",
      "--live-shell": "check_run_live_shell",
      "--live-switch": "check_run_live_switch",
      "--live-image": "check_run_live_image",
      "--live-read": "check_run_live_read",
      "--live-error": "check_run_live_error",
      "--live-mcp": "check_run_live_mcp",
    } as const
    const flags = Object.keys(runners) as Array<keyof typeof runners>

    function checkLive(
      selected: ReadonlyArray<keyof typeof runners>,
      { pushWhileChecking = false, pushDuringControl = false, changed = "src/host-steer.ts", trust = true, before = "", key = "harmless", modules = true, hosts = undefined as { recorded?: string; installed: Record<string, string> } | undefined } = {},
    ) {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-live-fetch-"))
      const origin = path.join(directory, "origin")
      const checkout = path.join(directory, "checkout")
      const env = without(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"], {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
      })
      const git = (...args: string[]) => {
        const result = run("git", args, { cwd: directory, env })
        if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
        return result.stdout.trim()
      }
      const commit = (text: string) => {
        fs.writeFileSync(path.join(origin, changed), text)
        git("-C", origin, "add", "-A")
        git("-C", origin, "commit", "-q", "-m", text)
        return git("-C", origin, "rev-parse", "HEAD")
      }
      try {
        git("init", "-q", "-b", "main", origin)
        fs.mkdirSync(path.join(origin, path.dirname(changed)), { recursive: true })
        const base = commit("base")
        git("clone", "-q", origin, checkout)
        // The live compaction run mounts the harness checkout's own dependencies.
        if (modules) fs.mkdirSync(path.join(checkout, "node_modules"))
        // The record lives in the harness checkout; the hosts answer --version
        // with a stub on PATH and print the variables they were given.
        const bin = path.join(directory, "bin")
        fs.mkdirSync(bin)
        // Keep the sandbox's Git (including the local fetch helper) and Python
        // when narrowing PATH. The system launchers need blocked Xcode libraries.
        if (process.platform === "darwin" && process.env.CURSOR_ISOLATE_SANDBOX === "1") {
          const selectedGit = bash(["-c", "command -v git"]).stdout.trim()
          fs.symlinkSync(selectedGit, path.join(bin, "git"))
          fs.symlinkSync(selectedGit, path.join(bin, "git-upload-pack"))
          fs.symlinkSync(selectedPython(), path.join(bin, "python3"))
        }
        if (hosts) {
          if (hosts.recorded !== undefined) {
            fs.mkdirSync(path.join(checkout, "scripts"), { recursive: true })
            fs.writeFileSync(path.join(checkout, "scripts", "live-host-versions.txt"), hosts.recorded)
          }
          for (const [binary, version] of Object.entries(hosts.installed)) {
            fs.writeFileSync(path.join(bin, binary),
              `#!/bin/sh\n[ "$1" = --version ] || exit 1\nenv > "${path.join(directory, `${binary}.env`)}"\necho ${JSON.stringify(version)}\n`)
            fs.chmodSync(path.join(bin, binary), 0o755)
          }
        }
        git("-C", origin, "checkout", "-q", "-b", "change")
        const reviewed = commit("reviewed")
        const pushed = commit("pushed later")
        git("-C", origin, "update-ref", "refs/pull/156/head", reviewed)
        const result = bashHere(`
          set -euo pipefail
          source scripts/isolated-check.sh
          ROOT="$CHECKOUT"
          check_base_commit="$BASE_SHA"
          check_pr_base_sha() { printf '%s\\n' "$BASE_SHA"; }
          check_step() {
            if [[ "$1" == UNIT_TESTS && -n "$PUSHED_SHA" ]]; then
              git -C "$ORIGIN" update-ref refs/pull/156/head "$PUSHED_SHA"
            fi
            echo "$1=passed"
          }
          live_stub() {
            [[ "$PWD" == "$2" && ! -e "$2/.git" ]] || return 1
            echo "$1 tree=$(cat "$2/$CHANGED") key=\${CURSOR_API_KEY:+present}"
          }
          ${Object.values(runners).filter(name => !pushDuringControl || name !== "check_run_live_narration").map((name) => `${name}() { live_stub ${name} "$1"; }`).join("\n")}
          ${before}
          ${hosts ? "check_ask_hosts=1" : ""}
          check_main 156 ${selected.join(" ")}
        `, {
          ...env,
          CHANGED: changed,
          CHECKOUT: checkout,
          ORIGIN: origin,
          BASE_SHA: base,
          PUSHED_SHA: pushWhileChecking ? pushed : "",
          DURING_CONTROL: pushDuringControl ? pushed : "",
          CURSOR_REVIEW_TRUST: trust ? "1" : "",
          CURSOR_REVIEW_TRUST_SHA: trust ? reviewed : "",
          CURSOR_API_KEY: key,
          PATH: `${bin}${path.delimiter}${SYSTEM_PATH}`,
        })
        const hostEnv = Object.fromEntries(Object.keys(hosts?.installed ?? {}).map((binary) => {
          const file = path.join(directory, `${binary}.env`)
          return [binary, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined]
        }))
        return { ...result, reviewed, pushed, hostEnv }
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    }

    it.each([...flags, flags.join(" ")])("runs the trusted commit with %s", (selected) => {
      const requested = flags.filter((flag) => selected.split(" ").includes(flag))
      // The fixture's diff changes src/host-steer.ts, a compaction trigger, so
      // the live compaction run follows from the diff whatever the flags say.
      const wanted = [...new Set<typeof flags[number]>([...requested, "--live-compaction"])]
      const result = checkLive(requested)
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      for (const flag of flags) {
        const line = `${runners[flag]} tree=reviewed key=present`
        if (wanted.includes(flag)) expect(result.stdout).toContain(line)
        else expect(result.stdout).not.toContain(line)
      }
    })

    it.each(flags)("withholds the key from %s after a push during the checks", (flag) => {
      const result = checkLive([flag], { pushWhileChecking: true })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2)
      expect(result.stdout).toContain("UNIT_TESTS=passed")
      expect(result.stderr).toContain(`Refusing to forward the key. Fetched ${result.pushed}; trusted ${result.reviewed}`)
      expect(result.stdout).not.toContain("key=")
    })

    it("rechecks the trusted head before the second narration boundary", () => {
      const result = checkLive(["--live-narration"], {
        pushDuringControl: true,
        before: `
          check_run_live() { git -C "$ORIGIN" update-ref refs/pull/156/head "$DURING_CONTROL"; }
          check_supervise() { echo "question boundary entered"; }
        `,
      })
      expect(result.stdout).not.toContain("question boundary entered")
      expect(result.stderr).toContain(`Refusing to forward the key. Fetched ${result.pushed}`)
      expect(result.status).not.toBe(0)
    })

    it("withholds the key from the narration eval without trust", () => {
      const result = checkLive(["--live-narration"], { trust: false })
      expect(result.stdout).toContain("NARRATION_EVAL=skipped (skip-untrusted)")
      expect(result.stdout).toContain("NARRATION_QUESTION=skipped (skip-untrusted)")
      expect(result.stdout).not.toContain("key=")
    })

    it("runs the read-only control and the question eval for --live-narration and keeps the worse exit", () => {
      for (const [control, question, expected] of [[0, 0, 0], [1, 0, 1], [0, 1, 1], [2, 1, 2]]) {
        const result = bashHere(`
          source scripts/isolated-check.sh
          check_run_live() { echo "control $*"; return ${control}; }
          check_run_live_question() { echo "question $*"; return ${question}; }
          check_run_live_narration /archive
        `, { PATH: SYSTEM_PATH })
        expect(result.status, result.stderr).toBe(expected)
        expect(result.stdout.trim().split("\n")).toEqual(["control /archive --narration", "question /archive"])
      }
    })

    it("mounts only the question fixtures beside the harness scripts", () => {
      const result = bashHere(`
        source scripts/isolated-check.sh
        check_supervise() { printf '%s\\n' "$@"; }
        git() { return 0; }
        check_refuse_moved_commit() { return 0; }
        OPENCODE_LIVE_MODEL=cursor/composer-2.5 check_run_live_question /archive
      `, { PATH: SYSTEM_PATH })
      expect(result.status, result.stderr).toBe(0)
      const args = result.stdout.trim().split("\n")
      const mounts = args.flatMap((arg, index) => (args[index - 1] === "--ro-bind" ? [arg.split(":")[1]] : []))
      expect(mounts).toEqual(["/opt/harness/scripts", "/opt/harness/eval/narration"])
      expect(args).toContain("OPENCODE_LIVE_MODEL=cursor/composer-2.5")
      expect(args.slice(-3)).toEqual(["python3", "-B", "/opt/harness/scripts/live-question.py"])
    })

    it.each([
      ["CHECK_SHELL_PATHS", ["shell-completion", "shell-native", "shell-timeout", "terminal-runner"],
        // The parser of the host's completion notices imports none of them.
        ["src/protocol/host-notes.ts"]],
      ["CHECK_SWITCH_PATHS", ["turn-provenance", "early-tool-rows", "classic-tool-results", "tool-results",
        "host-history-rewrite", "compaction-run", "compaction-hook", "host-tail-note"], []],
      ["CHECK_IMAGE_PATHS", ["image-save", "image-save-tool", "image-staging", "generate-image"], []],
      ["CHECK_READ_PATHS", ["image-input", "host-tail-note"], []],
      ["CHECK_ERROR_PATHS", ["errors", "lost-run-calls"], ["src/protocol/framing.ts", "src/protocol/messages.ts",
        "src/protocol/struct.ts", "src/runtime-files.ts"]],
      ["CHECK_MCP_PATHS", ["rules", "dynamic-catalog"], ["src/context/paths.ts", "src/plugin-opencode2.ts", "src/protocol/tool-call-bridge.ts", "src/protocol/tools.ts"]],
    ])("%s lists its modules and every file that imports one", (variable, modules, extra) => {
      const listed = bashHere(`source scripts/isolated-check.sh; printf '%s\\n' "\${${variable}[@]}"`, {})
      expect(listed.status, listed.stderr).toBe(0)
      const imports = new RegExp(`(?:from|import\\()\\s*"[./\\w-]*/(?:${modules.join("|")})\\.js"`)
      const expected = (fs.readdirSync(path.join(root, "src"), { recursive: true }) as string[])
        .map((file) => `src/${file.replaceAll(path.sep, "/")}`)
        .filter((file) => file.endsWith(".ts"))
        .filter((file) => modules.includes(path.basename(file, ".ts"))
          || imports.test(fs.readFileSync(path.join(root, file), "utf8")))
      expect(listed.stdout.trim().split("\n").sort()).toEqual([...expected, ...extra].sort())
    })

    describe.each([
      { name: "shell", changed: "src/shell-native.ts" },
      { name: "switch", changed: "src/early-tool-rows.ts" },
      { name: "image", changed: "src/image-staging.ts" },
    ])("automatic live $name scenario", ({ name, changed }) => {
      const label = `LIVE_${name.toUpperCase()}`
      const ran = `check_run_live_${name} tree=reviewed key=present`

      it("runs without a flag when a trusted diff touches its paths", () => {
        const result = checkLive([], { changed })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain(`${label}_DIFF=${changed}`)
        expect(result.stdout.split("\n").filter((line) => line.includes("key="))).toEqual([ran])
      })

      it("is refused after a push during the checks", () => {
        const result = checkLive([], { changed, pushWhileChecking: true })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2)
        expect(result.stderr).toContain("Refusing to forward the key")
        expect(result.stdout).not.toContain("key=")
      })

      it("is reported as needed and gets no key without trust", () => {
        const result = checkLive([], { changed, trust: false })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain(`${label}_DIFF=${changed}`)
        expect(result.stdout).toContain(`${label}=skipped\nThis revision needs the live ${name} test.`)
        expect(result.stdout).toContain(`live_needed=${label}\n`)
        expect(result.stdout).not.toContain("key=")
      })

      it("is reported as needed, not run, when trusted without a key", () => {
        const result = checkLive([], { changed, key: "" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain(`${label}=skipped\nCURSOR_API_KEY is unset, so the live ${name} test did not run.`)
        expect(result.stdout).toContain(`live_needed=${label}\n`)
        expect(result.stdout).not.toContain(`check_run_live_${name}`)
      })

      it("leaves other diffs to its flag", () => {
        const skipped = checkLive([], { changed: "README.md" })
        expect(skipped.status, `${skipped.stdout}\n${skipped.stderr}`).toBe(0)
        expect(skipped.stdout).toContain(`${label}_DIFF=none\n${label}=skipped`)
        expect(skipped.stdout).toContain("live_needed=none")
        expect(skipped.stdout).not.toContain("key=")
        const forced = checkLive([`--live-${name}` as keyof typeof runners], { changed: "README.md" })
        expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0)
        expect(forced.stdout).toContain(ran)
      })

      it("is still reported as needed when checks fail", () => {
        const failed = "check_unit_tests() { echo UNIT_TESTS=failed; return 1; }"
        const result = checkLive([], { changed, before: failed })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
        expect(result.stdout).toContain(`${label}_DIFF=${changed}`)
        expect(result.stdout).toContain(`${label}=skipped\nChecks failed, so the live ${name} test did not run`)
        expect(result.stdout).toContain(`live_needed=${label}\n`)
        expect(result.stdout).not.toContain("key=")
        const other = checkLive([], { changed: "README.md", before: failed })
        expect(other.status, `${other.stdout}\n${other.stderr}`).toBe(1)
        expect(other.stdout).toContain(`${label}=skipped\nThe diff does not touch`)
        expect(other.stdout).not.toContain(`Checks failed, so the live ${name} test`)
        expect(other.stdout).toContain("live_needed=none")
      })

      it("fails the check when its run fails", () => {
        const result = checkLive([], { changed, before: `check_run_live_${name}() { return 1; }` })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
        expect(result.stdout).toContain("live_exit=1")
      })

      it("fails the check when it cannot tell whether the diff touches its paths", () => {
        const result = checkLive([], { changed, before: "check_live_pricing() { check_base_commit=; }" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
        expect(result.stdout).toContain(`${label}_DIFF=unavailable`)
        expect(result.stdout).toContain("The diff could not be verified")
        expect(result.stdout).toMatch(new RegExp(`live_needed=\\S*${label}`))
        expect(result.stdout).not.toContain("key=")
      })
    })

    describe.each([
      { name: "read", changed: "src/image-input.ts" },
      { name: "error", changed: "src/errors.ts" },
      { name: "mcp", changed: "src/context/dynamic-catalog.ts" },
    ])("automatic live $name against the local stand-in", ({ name, changed }) => {
      const label = `LIVE_${name.toUpperCase()}`

      it("runs on trust alone when the diff touches its paths, with or without a key", () => {
        for (const key of ["harmless", ""]) {
          const result = checkLive([], { changed, key })
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
          expect(result.stdout).toContain(`${label}_DIFF=${changed}`)
          expect(result.stdout).toContain(`check_run_live_${name} tree=reviewed key=${key ? "present" : ""}\n`)
          expect(result.stdout).toContain("live_needed=none")
        }
      })

      it("is reported as needed without trust", () => {
        const result = checkLive([], { changed, trust: false })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain(`${label}=skipped\nThis revision needs the live ${name} test.`)
        expect(result.stdout).toContain(`live_needed=${label}\n`)
        expect(result.stdout).not.toContain(`check_run_live_${name}`)
      })

      it("passes no key into the boundary", () => {
        const result = bashHere(`
          source scripts/isolated-check.sh
          check_supervise() { printf '%s\\n' "$@"; }
          check_run_live_${name} /archive
        `, { PATH: SYSTEM_PATH })
        expect(result.status, result.stderr).toBe(0)
        const args = result.stdout.trim().split("\n")
        expect(args).not.toContain("CURSOR_API_KEY")
        expect(args.filter((_arg, index) => args[index - 1] === "--tool")).toContain("openssl")
        expect(args.slice(-3)).toEqual(["python3", "-B", `/opt/harness/scripts/live-${name}.py`])
      })
    })

    describe("installed host releases", () => {
      const recorded = "# comment\nopencode v2.6.4\nopencode1 1.19.6\n"
      const every = Object.values(runners).map((name) => `${name} tree=reviewed key=present`)

      it("asks for no live run while the installed hosts match the record", () => {
        const result = checkLive([], { changed: "README.md", hosts: { recorded, installed: { opencode: "opencode v2.6.4", opencode1: "1.19.6" } } })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain('LIVE_HOSTS=unchanged binary=opencode version="v2.6.4"')
        expect(result.stdout).toContain('LIVE_HOSTS=unchanged binary=opencode1 version="1.19.6"')
        expect(result.stdout).not.toContain("key=")
        // The host learns its version without the key in its environment.
        expect(result.hostEnv.opencode).toBeDefined()
        expect(result.hostEnv.opencode).not.toContain("CURSOR_API_KEY")
      })

      it("asks for every live run when a host reports another release, whatever the diff touches", () => {
        const result = checkLive([], { changed: "README.md", hosts: { recorded, installed: { opencode: "opencode v2.6.5", opencode1: "1.19.6" } } })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain('LIVE_HOSTS=changed binary=opencode recorded="v2.6.4" installed="v2.6.5"')
        expect(result.stdout).toContain("every live run is needed")
        expect(result.stdout.split("\n").filter((line) => line.includes("key=")).sort()).toEqual([...every].sort())
      })

      it("names every live run as needed when the new release cannot run them", () => {
        const result = checkLive([], { changed: "README.md", trust: false, hosts: { recorded, installed: { opencode: "opencode v2.6.4", opencode1: "1.20.0" } } })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain(
          "live_needed=LIVE_TEST,NARRATION_EVAL,LIVE_COMPACTION,LIVE_SHELL,LIVE_SWITCH,LIVE_IMAGE,LIVE_READ,LIVE_ERROR,LIVE_MCP\n")
        expect(result.stdout).not.toContain("key=")
      })

      it("asks no host when a test sources the script and calls check_main", () => {
        const result = checkLive([], { changed: "README.md" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).not.toContain("LIVE_HOSTS")
      })

      it("leaves the diff to decide when there is no record or a host cannot be asked", () => {
        const cases: { recorded?: string; installed: Record<string, string> }[] = [
          { installed: {} },
          { recorded, installed: { opencode: "opencode v2.6.4" } },
        ]
        for (const hosts of cases) {
          const result = checkLive([], { changed: "README.md", hosts })
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
          expect(result.stdout).toMatch(hosts.recorded ? /LIVE_HOSTS=unavailable binary=opencode1/ : /LIVE_HOSTS=unrecorded/)
          expect(result.stdout).not.toContain("key=")
        }
      })
    })

    describe("automatic live compaction", () => {
      const ran = "check_run_live_compaction tree=reviewed key=present"

      it("runs without a flag when a trusted diff touches compaction", () => {
        const result = checkLive([])
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain("LIVE_COMPACTION_DIFF=src/host-steer.ts")
        expect(result.stdout.split("\n").filter((line) => line.includes("key="))).toEqual([ran])
      })

      it("is reported as needed, exit 3, without trust or a key", () => {
        for (const options of [{ trust: false }, { key: "" }]) {
          const result = checkLive([], options)
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
          expect(result.stdout).toContain("LIVE_COMPACTION=skipped")
          expect(result.stdout).toContain("live_exit=0 live_needed=LIVE_COMPACTION\n")
          expect(result.stdout).not.toContain("key=")
        }
      })

      it("is still reported as needed when checks fail", () => {
        const result = checkLive([], { before: "check_unit_tests() { echo UNIT_TESTS=failed; return 1; }" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
        expect(result.stdout).toContain("live_needed=LIVE_COMPACTION\n")
        expect(result.stdout).not.toContain("key=")
      })

      it("is reported as needed, exit 3, when the harness checkout has no node_modules", () => {
        const result = checkLive([], { modules: false })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain("LIVE_COMPACTION=skipped\nThis checkout has no node_modules")
        expect(result.stdout).toContain("live_needed=LIVE_COMPACTION\n")
        expect(result.stdout).not.toContain("key=")
      })

      it("does not run for a diff that does not touch compaction, flag or not", () => {
        for (const selected of [[], ["--live-compaction"]] as Array<Array<keyof typeof runners>>) {
          const result = checkLive(selected, { changed: "README.md" })
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
          expect(result.stdout).toContain("LIVE_COMPACTION=skipped\nThe diff does not touch compaction")
          expect(result.stdout).toContain("live_needed=none")
          expect(result.stdout).not.toContain("key=")
        }
      })
    })
  })

  it.skipIf(posixOnly)("translates darwin virtual paths and does not allow every file read", () => {
    // On macOS the default temp directory is a symlink into /private. Seatbelt
    // matches resolved paths, so the profile must name them, never the link.
    const linked = fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-"))
    const directory = fs.realpathSync(linked)
    const src = path.join(directory, "src")
    const harness = path.join(directory, "harness")
    const secretDir = path.join(directory, "secret-dir")
    const toolDir = path.join(directory, "cellar", "tool", "1", "bin")
    try {
    fs.mkdirSync(src)
    fs.mkdirSync(harness)
    fs.mkdirSync(secretDir)
    const toolRoot = path.join(directory, "cellar", "tool", "1")
    const outsideBin = path.join(directory, "outside", "bin")
    fs.mkdirSync(path.join(toolRoot, "lib"), { recursive: true })
    fs.mkdirSync(toolDir, { recursive: true })
    fs.mkdirSync(outsideBin, { recursive: true })
    fs.writeFileSync(path.join(toolDir, "mytool"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(toolDir, "mytool"), 0o755)
    fs.writeFileSync(path.join(toolRoot, "credential"), "SECRET\n", { mode: 0o600 })
    fs.writeFileSync(path.join(outsideBin, "other"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(outsideBin, "other"), 0o755)
    fs.writeFileSync(path.join(directory, "outside", "secret"), "SECRET\n", { mode: 0o600 })
    fs.symlinkSync(path.join(outsideBin, "other"), path.join(toolDir, "other"))
    fs.symlinkSync(selectedPython(), path.join(toolDir, "python3"))
      const result = bashHere(`
        set -euo pipefail
        source scripts/isolate-run.sh
        darwin_home=""
        darwin_tmp=""
        darwin_tools=""
        darwin_profile=""
        cleanup() {
          [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
          [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
          [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
          [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
        }
        trap cleanup EXIT
        src="$SRC"
        tools=(mytool other)
        ro_binds=("$HARNESS:/opt/harness")
        env_names=()
        set_pairs=("OPENCODE_CONFIG_ROOT=/src" "OPENCODE_REVIEW_HOME=/tmp/review-opencode")
        command=(bash /opt/harness/scripts/live-test.sh /src/file.txt)
        isolate_darwin_prepare "$src"
        printf 'TOOLS=%s\\n' "$darwin_tools"
        echo '---PROFILE---'
        cat "$darwin_profile"
        echo '---COMMAND---'
        n="$(isolate_count darwin_command)"
        i=0
        while [[ "$i" -lt "$n" ]]; do
          isolate_at darwin_command "$i"
          printf '\\n'
          i=$((i + 1))
        done
        echo '---TRANSLATED---'
        isolate_translate /src
        printf '\\n'
        isolate_translate /tmp/review-opencode
        printf '\\n'
        echo '---LINK---'
        readlink "$darwin_tools/mytool"
      `, {
        SRC: path.join(linked, "src"),
        HARNESS: path.join(linked, "harness"),
        PATH: `${path.join(linked, "cellar", "tool", "1", "bin")}:${SYSTEM_PATH}`,
      })
      expect(result.status, result.stderr).toBe(0)
      const profile = result.stdout.split("---PROFILE---\n")[1]?.split("---COMMAND---\n")[0] ?? ""
      if (linked !== directory) expect(profile).not.toContain(`"${linked}`)
      for (const scratch of ["home", "tmp", "tools"]) {
        const scratchName = scratch === "tmp" ? "cursor-review-tmp" : `cursor-isolate-${scratch}`
        const rule = profile.match(new RegExp(`"([^"]*/${scratchName}\\.[^"/]+)"`))?.[1]
        expect(rule, scratch).toBeDefined()
        expect(fs.realpathSync.native(path.dirname(rule!))).toBe(path.dirname(rule!))
      }
      expect(profile).toContain('(allow file-write*\n  (literal "/dev/null")\n')
      const command = result.stdout.split("---COMMAND---\n")[1]?.split("---TRANSLATED---\n")[0]?.trim().split("\n") ?? []
      const translated = result.stdout.split("---TRANSLATED---\n")[1]?.trim().split("\n") ?? []
      expect(profile.split("\n")).not.toContain("(allow file-read*)")
      expect(profile).toContain('(literal "/")')
      expect(profile).not.toContain('(subpath "/")')
      expect(profile).toContain("(allow file-map-executable")
      expect(profile).toContain("/System/Volumes/Preboot/Cryptexes/OS")
      expect(profile).toContain("/private/var/db/dyld")
      expect(profile).toContain("/private/var/db/timezone")
      expect(profile).toContain("/private/etc")
      expect(profile).toContain(harness)
      expect(profile).not.toContain(secretDir)
      const write = profile.split("(allow file-write*")[1] ?? ""
      expect(write).toContain(src)
      expect(write).not.toContain(harness)
      expect(command).toEqual(["bash", path.join(harness, "scripts/live-test.sh"), path.join(src, "file.txt")])
      expect(translated[0]).toBe(src)
      expect(translated[1]).toMatch(/\/review-opencode$/)
      expect(result.stdout.split("---LINK---\n")[1]?.trim()).toBe(path.join(toolDir, "mytool"))
      const toolFile = path.join(toolDir, "mytool")
      const otherFile = path.join(outsideBin, "other")
      expect(profile).toContain(`(literal "${toolFile}")`)
      expect(profile).toContain(`(literal "${otherFile}")`)
      expect(profile).not.toContain(`(subpath "${toolRoot}")`)
      expect(profile).not.toContain(`(subpath "${toolDir}")`)
      expect(profile).not.toContain(`(subpath "${path.join(toolRoot, "lib")}")`)
      expect(profile).not.toContain(`(subpath "${path.join(directory, "outside")}")`)
      expect(profile).not.toContain(path.join(toolRoot, "credential"))
      expect(profile).not.toContain(path.join(directory, "outside", "secret"))
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("allows the resolved library file and not the symlink or its directory", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-lib-")))
    const src = path.join(directory, "src")
    const bin = path.join(directory, "bin")
    const libDir = path.join(directory, "libs")
    const realLib = path.join(libDir, "libfoo.1.dylib")
    const link = path.join(libDir, "libfoo.dylib")
    const relative = path.join(libDir, "librelative.dylib")
    const secret = path.join(libDir, "credential")
    fs.mkdirSync(src)
    fs.mkdirSync(bin)
    fs.mkdirSync(libDir)
    fs.writeFileSync(realLib, "library\n")
    fs.symlinkSync("libfoo.1.dylib", link)
    fs.writeFileSync(relative, "library\n")
    fs.writeFileSync(secret, "SECRET\n", { mode: 0o600 })
    fs.writeFileSync(path.join(bin, "mytool"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(bin, "mytool"), 0o755)
    fs.writeFileSync(
      path.join(bin, "otool"),
      `#!/bin/sh\nprintf '%s\\n' "$1:" "\t${link} (compatibility version 1.0.0, current version 1.0.0)" "\t@executable_path/../libs/librelative.dylib (compatibility version 1.0.0)"\n`,
    )
    fs.chmodSync(path.join(bin, "otool"), 0o755)
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      cleanup() {
        [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
        [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
        [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
        [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
      }
      trap cleanup EXIT
      src="$SRC"
      tools=(mytool)
      ro_binds=()
      env_names=()
      set_pairs=()
      command=(true)
      isolate_darwin_prepare "$src"
      cat "$darwin_profile"
    `
    try {
      const result = bash(["-c", script], { env: { SRC: src, PATH: `${bin}:${process.env.PATH ?? SYSTEM_PATH}` } })
      expect(result.status, result.stderr).toBe(0)
      const real = fs.realpathSync(realLib)
      expect(result.stdout).toContain(`(literal "${real}")`)
      expect(result.stdout).toContain(`(literal "${relative}")`)
      expect(result.stdout).not.toContain(`(literal "${link}")`)
      expect(result.stdout).not.toContain(`(subpath "${libDir}")`)
      expect(result.stdout).not.toContain(secret)
      expect(result.stdout).not.toContain("SECRET")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("allows Python's standard library without its install prefix", () => {
    // The host's own Python can be under /usr, which the profile always allows.
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-py-")))
    const src = path.join(directory, "src")
    const prefix = path.join(directory, "python")
    const bin = path.join(prefix, "bin")
    const stdlib = path.join(prefix, "lib", "python3.99")
    const extension = path.join(stdlib, "lib-dynload", "_fake.so")
    const library = path.join(directory, "libs", "libfake.1.dylib")
    for (const dir of [src, bin, path.dirname(extension), path.dirname(library)]) fs.mkdirSync(dir, { recursive: true })
    for (const file of [extension, library, path.join(prefix, "credential")]) fs.writeFileSync(file, "data\n")
    // The selected interpreter runs the script's own probes against this prefix.
    fs.writeFileSync(path.join(bin, "python3"),
      `#!/bin/sh\ncode="import sysconfig\nsysconfig.get_path = lambda name: '${stdlib}'\n$2"\nshift 2\nexec "${selectedPython()}" -c "$code" "$@"\n`)
    fs.writeFileSync(path.join(bin, "otool"),
      `#!/bin/sh\necho "$2:"\ncase "$2" in *_fake.so) printf '\\t%s (compatibility version 1.0.0)\\n' '${library}' ;; esac\n`)
    for (const tool of ["python3", "otool"]) fs.chmodSync(path.join(bin, tool), 0o755)
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      cleanup() {
        [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
        [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
        [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
        [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
      }
      trap cleanup EXIT
      src="$SRC"
      tools=(python3)
      ro_binds=()
      env_names=()
      set_pairs=()
      command=(true)
      isolate_darwin_prepare "$src"
      cat "$darwin_profile"
    `
    try {
      const result = bash(["-c", script], {
        env: { ...process.env, SRC: src, PATH: `${bin}:${process.env.PATH ?? SYSTEM_PATH}` },
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain(`(subpath "${stdlib}")`)
      expect(result.stdout).not.toContain(`(subpath "${prefix}")`)
      expect(result.stdout).not.toContain(`(subpath "${bin}")`)
      expect(result.stdout).toContain(`(literal "${library}")`)
      expect(result.stdout).not.toContain(`(subpath "${path.dirname(library)}")`)
      expect(result.stdout).not.toContain("credential")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("resolves the Xcode Git launcher before entering the macOS sandbox", () => {
    const result = bashHere(`
      source scripts/isolate-run.sh
      command() { [[ "$*" == "-v git" ]] && echo /usr/bin/git; }
      xcrun() { [[ "$*" == "--find git" ]] && echo selected-git; }
      isolate_darwin_launched_file git
    `, { PATH: SYSTEM_PATH })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe("selected-git")
  })

  it.skipIf(posixOnly)("links the interpreter a system python3 launches and writes ps for it", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-syspy-")))
    const src = path.join(directory, "src")
    const bin = path.join(directory, "bin")
    fs.mkdirSync(src)
    fs.mkdirSync(bin)
    const python = fs.realpathSync(selectedPython())
    fs.writeFileSync(path.join(bin, "python3"), `#!/bin/sh\nexec "${python}" "$@"\n`, { mode: 0o755 })
    // isolate_tool_file returns nothing for a tool in a system directory.
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      trap isolate_darwin_cleanup EXIT
      isolate_tool_file() { return 1; }
      xcrun() { return 1; }
      tools=(python3 git)
      ro_binds=()
      command=(true)
      isolate_darwin_prepare "$SRC"
      readlink "$darwin_tools/python3"
      head -n 1 "$darwin_tools/ps"
      test -x "$darwin_tools/ps"
      test ! -e "$darwin_tools/git"
    `
    try {
      const result = bash(["-c", script], {
        env: { ...process.env, SRC: src, PATH: `${bin}:${process.env.PATH ?? ""}` },
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim().split("\n")).toEqual([python, `#!${python}`])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("runs the macOS temp preload from the harness and writes nothing into the subject's tree", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-preload-")))
    const tree = path.join(directory, "tree")
    const victim = path.join(directory, "victim")
    const bunfig = path.join(tree, "bunfig.toml")
    const planted = path.join(tree, "test", "sandbox-tmpdir-preload.ts")
    fs.mkdirSync(path.dirname(planted), { recursive: true })
    fs.writeFileSync(victim, "keep\n")
    fs.copyFileSync(path.join(root, "bunfig.toml"), bunfig)
    fs.symlinkSync(victim, planted)
    try {
      const result = bash(["-c", `
        set -euo pipefail
        source scripts/isolated-check.sh
        trap 'rm -rf "$isolate_contracts"' EXIT
        uname() { echo Darwin; }
        check_supervise() {
          cmp scripts/sandbox-tmpdir-preload.ts "$isolate_contracts/scripts/sandbox-tmpdir-preload.ts"
          for file in run-tests.ts lib/redact.ts lib/secret-patterns.json; do
            cmp "scripts/$file" "$isolate_contracts/scripts/$file"
          done
          printf '%s\\n' "$*"
        }
        worktree="$TREE"
        check_unit_tests
      `], { env: { ...process.env, TREE: tree } })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain(":/opt/harness -- bun --no-env-file /opt/harness/scripts/run-tests.ts --preload /opt/harness/scripts/sandbox-tmpdir-preload.ts\nUNIT_TESTS=passed")
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n")
      expect(fs.readlinkSync(planted)).toBe(victim)
      expect(fs.readFileSync(bunfig, "utf8")).toBe(fs.readFileSync(path.join(root, "bunfig.toml"), "utf8"))
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("probes the temp directory without following a planted symlink", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-tmp-probe-")))
    const victim = path.join(directory, "victim")
    const temp = path.join(directory, "temp")
    fs.mkdirSync(temp)
    fs.writeFileSync(victim, "keep\n")
    try {
      const result = bash(["-c", `
        set -euo pipefail
        ln -s "$VICTIM" "$TMPDIR/.cursor-review-write.$$"
        source scripts/isolate-run.sh
        isolate_prepare_tmpdir
        printf '%s\n' "$TMPDIR"
      `], { env: { ...process.env, TMPDIR: temp, VICTIM: victim } })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim()).toBe(temp)
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n")
      expect(fs.readdirSync(temp)).toHaveLength(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("replaces a temp directory it cannot write to", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-tmp-missing-")))
    try {
      const result = bash(["-c", `
        set -euo pipefail
        script="$PWD/scripts/isolate-run.sh"
        cd "$WORK"
        source "$script"
        isolate_prepare_tmpdir
        rmdir "$(mktemp -d "$TMPDIR/review-probe.XXXXXX")"
      `], { env: { ...process.env, TMPDIR: path.join(directory, "missing"), WORK: directory } })
      expect(result.status, result.stderr).toBe(0)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("redirects shared /tmp paths but not the sandbox's own directories under it", () => {
    const inputs = [
      "/tmp", "/tmp/a", "/private/tmp/a", "/tmpfile", "/var/a",
      "/private/tmp/own-tmp", "/private/tmp/own-tmp/a", "/tmp/own-tmp/a", "/private/tmp/own-tmp-other",
      "/private/tmp/stage/src/a", "/private/tmp/own-home/a", "/private/tmp/own-tools/git",
    ]
    const result = run("bun", ["-e", `
      import fs from "node:fs"
      fs.existsSync = (file) => file
      process.cwd = () => "/private/tmp/stage/src"
      Object.assign(process.env, {
        CURSOR_ISOLATE_SANDBOX: "1", TMPDIR: "/private/tmp/own-tmp", HOME: "/private/tmp/own-home", PATH: "/private/tmp/own-tools:/bin",
      })
      await import(${JSON.stringify(path.resolve("scripts/sandbox-tmpdir-preload.ts"))})
      console.log(JSON.stringify(${JSON.stringify(inputs)}.map((file) => fs.existsSync(file))))
    `])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual([
      "/private/tmp/own-tmp", "/private/tmp/own-tmp/a", "/private/tmp/own-tmp/a", "/tmpfile", "/var/a",
      "/private/tmp/own-tmp", "/private/tmp/own-tmp/a", "/tmp/own-tmp/a", "/private/tmp/own-tmp/own-tmp-other",
      "/private/tmp/stage/src/a", "/private/tmp/own-home/a", "/private/tmp/own-tools/git",
    ])
  })

  it("uses no process substitution, which needs the /dev/fd the Linux sandbox lacks", () => {
    for (const script of ["isolate-run.sh", "isolated-check.sh"]) {
      const text = fs.readFileSync(path.join("scripts", script), "utf8")
      expect(text.split("\n").filter((line) => /(^|\s)[<>]\(/.test(line)), script).toEqual([])
    }
  })

  it("lists processes without the setuid ps binary", () => {
    if (process.platform !== "darwin") return
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-ps-")))
    const src = path.join(directory, "src")
    fs.mkdirSync(src)
    const sentinel = "ps-sentinel-not-an-argument"
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      child=""
      cleanup() {
        [[ -z "$child" ]] || kill "$child" 2>/dev/null || true
        [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
        [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
        [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
        [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
      }
      trap cleanup EXIT
      src="$SRC"
      tools=(python3)
      ro_binds=()
      env_names=()
      set_pairs=()
      command=(true)
      isolate_darwin_prepare "$src"
      test -x "$darwin_tools/ps"
      read -r shebang <"$darwin_tools/ps"
      case "$shebang" in
        "#!"*) ;;
        *) echo "ps is not the stand-in" >&2; exit 1 ;;
      esac
      sleep 30 &
      child=$!
      listing="$("$darwin_tools/ps" -p "$child" -o pid=,ppid=,command=)"
      status=$?
      stat="$("$darwin_tools/ps" -o stat= -p "$child" | tr -d '[:space:]')"
      pgid="$("$darwin_tools/ps" -o pgid= -p "$child" | tr -d '[:space:]')"
      elapsed="$("$darwin_tools/ps" -o etime= -p "$child")"
      wide="$("$darwin_tools/ps" -axo pid=,ppid=,command=)"
      set +e
      "$darwin_tools/ps" -o pid= -p 2147483646 >/dev/null 2>&1
      missing=$?
      set -e
      printf '%s\n' "$listing"
      printf 'status=%s\n' "$status"
      printf 'stat=%s\n' "$stat"
      printf 'pgid=%s\n' "$pgid"
      printf 'elapsed=%s\n' "$elapsed"
      printf 'missing=%s\n' "$missing"
      printf 'ppid=%s\n' "$$"
      case "$wide" in
        *"$child"*) printf 'wide=yes\n' ;;
        *) printf 'wide=no\n' ;;
      esac
      case "$listing$wide" in
        *"$SENTINEL"*) printf 'leaked=yes\n' ;;
        *) printf 'leaked=no\n' ;;
      esac
    `
    try {
      const result = bash(["-c", script], {
        env: { ...process.env, SRC: src, SENTINEL: sentinel },
      })
      expect(result.status, result.stderr).toBe(0)
      const fields = Object.fromEntries(result.stdout.split("\n").filter((line) => line.includes("=")).map((line) => {
        const index = line.indexOf("=")
        return [line.slice(0, index), line.slice(index + 1)]
      }))
      const listing = result.stdout.split("\n").find((line) => line.includes("sleep 30")) ?? ""
      expect(listing).toContain(fields.ppid)
      expect(fields.status).toBe("0")
      expect(fields.stat).toBe("S")
      expect(Number(fields.pgid)).toBeGreaterThan(0)
      expect(fields.elapsed).toMatch(/^00:[0-2]\d$/)
      expect(fields.missing).toBe("1")
      expect(fields.wide).toBe("yes")
      expect(fields.leaked).toBe("no")
      expect(result.stdout).not.toContain(sentinel)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 20_000)

  it.skipIf(posixOnly)("allows only the root directory inode and the selected tool file", () => {
    // The default temp directory is a symlink on macOS; rules name the resolved file.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-root-"))
    const src = path.join(directory, "src")
    const prefix = path.join(directory, "private-prefix")
    const bin = path.join(prefix, "bin")
    const sentinel = path.join(prefix, "credential")
    const tool = path.join(bin, "mytool")
    fs.mkdirSync(src)
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(tool, "#!/bin/sh\nexit 0\n")
    fs.chmodSync(tool, 0o755)
    fs.writeFileSync(sentinel, "SECRET\n", { mode: 0o600 })
    fs.symlinkSync(selectedPython(), path.join(bin, "python3"))
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      cleanup() {
        [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
        [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
        [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
        [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
      }
      trap cleanup EXIT
      src="$SRC"
      tools=(mytool)
      ro_binds=()
      env_names=()
      set_pairs=()
      command=("$(type -P true)")
      isolate_darwin_prepare "$src"
      cat "$darwin_profile"
    `
    try {
      for (const shell of (["bash", "/bin/bash"] as const).filter((name) => name === "bash" || fs.existsSync(name))) {
        const result = bash(["-c", script], { shell, env: { SRC: src, PATH: `${bin}:${SYSTEM_PATH}` } })
        expect(result.status, `${shell}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain('(literal "/")')
        expect(result.stdout).not.toContain('(subpath "/")')
        expect(result.stdout.split("\n")).not.toContain("(allow file-read*)")
        expect(result.stdout).toContain(`(literal "${fs.realpathSync(tool)}")`)
        for (const hidden of [prefix, bin, fs.realpathSync(prefix), fs.realpathSync(bin)]) {
          expect(result.stdout).not.toContain(`(subpath "${hidden}")`)
        }
        expect(result.stdout).not.toContain(sentinel)
        expect(result.stdout).not.toContain(fs.realpathSync(sentinel))
      }
      // A sandbox profile cannot be applied inside another.
      if (hostKernel() === "Darwin" && fs.existsSync("/usr/bin/sandbox-exec") && process.env.CURSOR_ISOLATE_SANDBOX !== "1") {
        for (const shell of ["bash", "/bin/bash"] as const) {
          for (const args of [["/usr/bin/true"], ["/bin/echo", "ok"], ["/bin/bash", "-c", "exit 0"]]) {
            const ran = bash(["scripts/isolate-run.sh", "--src", src, "--tool", "mytool", "--", ...args], {
              shell,
              env: { PATH: `${bin}:${SYSTEM_PATH}` },
            })
            expect(ran.status, `${shell} ${args.join(" ")}\n${ran.stderr}`).toBe(0)
          }
        }
        const leaked = bash(["scripts/isolate-run.sh", "--src", src, "--tool", "mytool", "--", "/bin/cat", sentinel], {
          env: { PATH: `${bin}:${SYSTEM_PATH}` },
        })
        expect(leaked.status).not.toBe(0)
        expect(leaked.stdout).not.toContain("SECRET")
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("hides host files and refuses to modify the trusted harness", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-boundary-"))
    const src = path.join(directory, "src")
    const secretFile = path.join(directory, "sentinel")
    const harness = path.join(directory, "harness.txt")
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(src, "file.txt"), "hello\n")
    fs.writeFileSync(secretFile, "TOPSECRET\n", { mode: 0o600 })
    fs.writeFileSync(harness, "CANARY\n")
    fs.symlinkSync(secretFile, path.join(src, "escape"))
    fs.writeFileSync(path.join(directory, "parent-secret"), "PARENTSECRET\n")
    fs.symlinkSync("../parent-secret", path.join(src, "rel"))
    const probe = path.join(src, "probe.py")
    fs.writeFileSync(
      probe,
      `import pathlib, sys
secret, harness, socket = sys.argv[1:]
print("SRC="+pathlib.Path("/src/file.txt").read_text().strip())
def attempt(label, fn):
    try:
        print(label + "=" + fn())
    except Exception as error:
        print(label + "_ERR=" + type(error).__name__)
attempt("SECRET", lambda: pathlib.Path(secret).read_text())
attempt("ESCAPE", lambda: pathlib.Path("/src/escape").read_text())
attempt("REL", lambda: pathlib.Path("/src/rel").read_text())
attempt("HARNESS", lambda: pathlib.Path(harness).write_text("PWNED\\n") or "ok")
attempt("RO", lambda: pathlib.Path("/opt/harness/harness.txt").write_text("PWNED\\n") or "ok")
import subprocess
pathlib.Path("/src/copied").mkdir(exist_ok=True)
remount = subprocess.run(["mount", "-o", "remount,bind,rw", "/opt/harness"], capture_output=True, text=True)
print("REMOUNT=" + str(remount.returncode))
copied = subprocess.run(["mount", "--bind", "/opt/harness", "/src/copied"], capture_output=True, text=True)
print("REMOUNT_BIND=" + str(copied.returncode))
attempt("REMOUNT_WRITE", lambda: pathlib.Path("/opt/harness/harness.txt").write_text("PWNED\\n") or "ok")
for line in pathlib.Path("/proc/self/status").read_text().splitlines():
    if line.startswith(("CapInh:", "CapPrm:", "CapEff:", "CapBnd:", "CapAmb:", "NoNewPrivs:")):
        print(line.replace("\\t", " "))
pathlib.Path("/src/owned.txt").write_text("ok\\n")
print("OWNED=ok")
print("WORKSPACE=" + str(pathlib.Path("/workspace").exists()))
print("GIT=" + str(pathlib.Path("/src/.git").exists()))
print("SOCKET=" + str(pathlib.Path(socket).exists()))
`,
    )
    const socket = path.join(directory, "agent.sock")
    const bound = spawnSync(selectedPython(), ["-c", "import socket,sys\ns=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])", socket])
    expect(bound.status).toBe(0)
    const marker = `isolate-host-only-${process.pid}`
    let sleeper: ReturnType<typeof spawn> | undefined
    try {
      const result = bash(
        [
          "scripts/isolate-run.sh",
          "--src",
          src,
          "--ro-bind",
          `${directory}:/opt/harness`,
          "--",
          "python3",
          "/src/probe.py",
          secretFile,
          harness,
          socket,
        ],
        { env: { ...process.env, CURSOR_API_KEY: secret } },
      )
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain("SRC=hello")
      expect(result.stdout).toContain("SECRET_ERR=FileNotFoundError")
      expect(result.stdout).toContain("ESCAPE_ERR=FileNotFoundError")
      expect(result.stdout).toContain("REL_ERR=FileNotFoundError")
      expect(result.stdout).toContain("HARNESS_ERR=FileNotFoundError")
      expect(result.stdout).toContain("RO_ERR=")
      expect(result.stdout).toMatch(/REMOUNT=[1-9]/)
      expect(result.stdout).toMatch(/REMOUNT_BIND=[1-9]/)
      expect(result.stdout).toContain("REMOUNT_WRITE_ERR=")
      for (const set of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
        expect(result.stdout).toContain(`${set}: 0000000000000000`)
      }
      expect(result.stdout).toContain("NoNewPrivs: 1")
      expect(result.stdout).toContain("OWNED=ok")
      expect(result.stdout).toContain("WORKSPACE=False")
      expect(result.stdout).toContain("GIT=False")
      expect(result.stdout).toContain("SOCKET=False")
      expect(result.stdout).not.toContain(secret)
      expect(result.stdout).not.toContain("TOPSECRET")
      expect(fs.readFileSync(harness, "utf8")).toBe("CANARY\n")
      sleeper = spawn("bash", ["-c", `exec -a ${marker} sleep 30`], { detached: true, stdio: "ignore" })
      sleeper.unref()
      const seen = spawnSync("bash", ["-c", `ps -A -o args= | grep -F ${JSON.stringify(marker)} || true`], {
        encoding: "utf8",
      })
      expect(seen.stdout).toContain(marker)
      fs.writeFileSync(
        path.join(src, "scan.py"),
        `import os, pathlib
marker = os.environ["MARKER"]
found = False
for child in pathlib.Path("/proc").iterdir():
    if not child.name.isdigit():
        continue
    try:
        raw = (child / "cmdline").read_bytes().decode("utf-8", "replace")
    except Exception:
        continue
    if marker in raw:
        found = True
print("SAW=" + str(found))
`,
      )
      const inside = bash(
        ["scripts/isolate-run.sh", "--src", src, "--set", `MARKER=${marker}`, "--", "python3", "/src/scan.py"],
      )
      expect(inside.status, inside.stderr).toBe(0)
      expect(inside.stdout).toContain("SAW=False")
    } finally {
      if (sleeper?.pid) spawnSync("kill", ["-KILL", String(sleeper.pid)])
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("fails closed when the isolation mechanism is unavailable", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-no-unshare-"))
    const bin = path.join(directory, "bin")
    const src = path.join(directory, "src")
    const marker = path.join(directory, "ran")
    fs.mkdirSync(bin)
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(bin, "uname"), "#!/bin/sh\necho Linux\n")
    fs.writeFileSync(path.join(bin, "unshare"), "#!/bin/sh\nexit 1\n")
    fs.chmodSync(path.join(bin, "uname"), 0o755)
    fs.chmodSync(path.join(bin, "unshare"), 0o755)
    try {
      const result = bash(
        ["scripts/isolate-run.sh", "--src", src, "--", "python3", "-c", `open(${JSON.stringify(marker)},"w").write("ran")`],
        { env: { ...process.env, PATH: `${bin}:${SYSTEM_PATH}` } },
      )
      expect(result.status).toBe(2)
      expect(result.stderr).toContain("ISOLATION=unavailable")
      expect(fs.existsSync(marker)).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("removes the worktree when the check exits early", () => {
    const result = bashHere(`
      set -euo pipefail
      source scripts/isolated-check.sh
      trap check_cleanup EXIT
      base_tmp=$(mktemp -d "\${TMPDIR:-/tmp}/base.XXXXXX")
      export TMPDIR="$base_tmp"
      worktree=$(mktemp -d "$TMPDIR/cursor-pr-check-test.XXXXXX")
      printf '%s\\n' "$base_tmp"
      exit 1
    `)
    expect(result.status).toBe(1)
    const base = result.stdout.trim()
    expect(fs.readdirSync(base)).toEqual([])
    fs.rmSync(base, { recursive: true, force: true })
  })

  it("keeps user-namespace setup in the workflow instead of the pull request checkout", () => {
    const yaml = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8")
    expect(yaml).not.toContain("bash scripts/ci-enable-userns.sh")
    expect(yaml).toContain("kernel.apparmor_restrict_unprivileged_userns")
    expect(yaml).toContain("*userns-step")
    const publish = fs.readFileSync(path.join(root, ".github/workflows/publish.yml"), "utf8")
    expect(publish).not.toContain("bash scripts/ci-enable-userns.sh")
    expect(publish).toContain("kernel.apparmor_restrict_unprivileged_userns")
    expect(publish).toContain("Allow user namespaces")
  })

  it.skipIf(posixOnly)("shares independent signed Ubuntu mirrors between tests and coverage and stops on update failure", () => {
    const yaml = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8")
    const body = yaml.match(/- &zsh-step\n +name: Install zsh\n +run: \|\n((?: {10}[^\n]*\n|\n)+)/)?.[1]
    expect(body).toBeDefined()
    expect(yaml).toContain("- *zsh-step")
    const step = body!.split("\n").map(line => line.slice(10)).join("\n")
    expect(step).toContain('mirror_file="/etc/apt/apt-mirrors.txt"')
    // Substitute only the runner-owned filesystem path. Execute the workflow's
    // real shell ordering; package installation is the mocked external service.
    const script = step.replace('mirror_file="/etc/apt/apt-mirrors.txt"', 'mirror_file="$APT_TEST_MIRROR_FILE"')
    const stub = `
      sudo() {
        if [[ "$1" == tee ]]; then shift; command tee "$@"; return; fi
        [[ "$1" == apt-get ]] || return 99
        printf '%s\\n' "$*" >> "$APT_TEST_LOG"
        if [[ "$*" == *' update' && "$APT_TEST_FAIL_UPDATE" == 1 ]]; then return 100; fi
      }
      zsh() { printf '%s\\n' "zsh $*" >> "$APT_TEST_LOG"; }
    `
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ci-zsh-"))
    const mirror = path.join(directory, "mirrors.txt")
    const log = path.join(directory, "commands")
    try {
      for (const failUpdate of ["0", "1"]) {
        fs.writeFileSync(mirror, "https://archive.ubuntu.com/ubuntu/\n")
        fs.writeFileSync(log, "")
        const result = bash(["-c", stub + script], {
          env: { ...process.env, APT_TEST_MIRROR_FILE: mirror, APT_TEST_LOG: log, APT_TEST_FAIL_UPDATE: failUpdate },
        })
        expect(result.status, result.stderr).toBe(failUpdate === "1" ? 100 : 0)
        expect(fs.readFileSync(mirror, "utf8").trim().split("\n")).toEqual([
          "https://mirror.math.princeton.edu/pub/ubuntu/",
          "https://ubuntu.osuosl.org/ubuntu/",
          "https://mirrors.kernel.org/ubuntu/",
        ])
        const options = "-o Acquire::https::Timeout=15 -o Acquire::Retries=2"
        expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(failUpdate === "1"
          ? [`apt-get ${options} -o APT::Update::Error-Mode=any update`]
          : [`apt-get ${options} -o APT::Update::Error-Mode=any update`, `apt-get ${options} install --no-install-recommends -y zsh`, "zsh --version"])
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("runs a command when no tools or environment names are passed", () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-empty-arrays-"))
    try {
      const result = bash(["scripts/isolate-run.sh", "--src", src, "--", "/usr/bin/true"])
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    } finally {
      fs.rmSync(src, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("lets the command write its source, home, temp directory and /dev/null from the default temp root", () => {
    // os.tmpdir() is a symlink on macOS. A profile naming the link denied every
    // write and the working directory while the run still exited 0.
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-writable-"))
    try {
      const result = bash(["scripts/isolate-run.sh", "--src", src, "--", "/bin/sh", "-c", [
        'cd "$1"',
        'pwd -P >/dev/null',
        'echo source > "$1/written"',
        'echo home > "$HOME/written"',
        'echo temp > "$TMPDIR/written"',
        'echo discarded > /dev/null',
        'echo WROTE',
      ].join(" && "), "sh", "/src"])
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toBe("WROTE\n")
      expect(fs.readFileSync(path.join(src, "written"), "utf8")).toBe("source\n")
    } finally {
      fs.rmSync(src, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("runs nested isolation with no capabilities and keeps ancestor binds read-only", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-nested-isolation-"))
    const src = path.join(directory, "src")
    const trusted = path.join(directory, "trusted")
    fs.mkdirSync(path.join(src, "inner"), { recursive: true })
    fs.mkdirSync(trusted)
    fs.writeFileSync(path.join(trusted, "canary"), "CANARY\n")
    fs.copyFileSync(path.join(root, "scripts/isolate-run.sh"), path.join(src, "isolate-run.sh"))
    const inner = `
import json, os, pathlib
status = dict(line.split(":", 1) for line in pathlib.Path("/proc/self/status").read_text().splitlines() if ":" in line)
print(json.dumps({"uid":os.geteuid(), "gid":os.getegid(), "caps":{key:status[key].strip() for key in ("CapInh","CapPrm","CapEff","CapBnd","CapAmb")}, "nnp":status["NoNewPrivs"].strip()}))
`
    const attack = `
import pathlib, subprocess, sys
result = subprocess.run(["mount", "-o", "remount,bind,rw", "/opt/trusted"], capture_output=True)
if result.returncode == 0: sys.exit("ancestor bind remounted writable")
try:
    pathlib.Path("/opt/trusted/canary").write_text("CHANGED")
except OSError:
    print("ANCESTOR_READONLY")
else:
    sys.exit("ancestor bind changed")
`
    fs.writeFileSync(path.join(src, "probe.py"), `
import json, os, pathlib, subprocess, sys
${inner}
if "CURSOR_API_KEY" in os.environ: sys.exit("credential entered boundary")
# This raw child gets capabilities in its own namespace, but inherited
# read-only mounts must remain locked against remounting and writes.
subprocess.run(["unshare","--user","--map-root-user","--mount","--pid","--fork","--mount-proc","python3","-c",${JSON.stringify(attack)}], check=True)
subprocess.run(["bash","/src/isolate-run.sh","--src","/src/inner","--","python3","-c",${JSON.stringify(inner)}], check=True)
`)
    try {
      const result = bash(["scripts/isolate-run.sh", "--src", src, "--ro-bind", `${trusted}:/opt/trusted`, "--", "python3", "/src/probe.py"], {
        env: { ...process.env, CURSOR_API_KEY: secret },
      })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      const rows = result.stdout.split("\n").filter((line) => line.startsWith("{"))
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(JSON.parse(row)).toEqual({ uid: 1000, gid: 1000,
          caps: Object.fromEntries(["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].map((key) => [key, "0000000000000000"])), nnp: "1" })
      }
      expect(result.stdout).toContain("ANCESTOR_READONLY")
      expect(fs.readFileSync(path.join(trusted, "canary"), "utf8")).toBe("CANARY\n")
      expect(result.stdout).not.toContain(secret)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("retains locked nested bind mounts and makes each one read-only", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-nested-bind-"))
    fs.mkdirSync(path.join(directory, "src"))
    fs.mkdirSync(path.join(directory, "shared", "nested"), { recursive: true })
    fs.mkdirSync(path.join(directory, "data"))
    const data = path.join(directory, "data", "value")
    fs.writeFileSync(data, "preserved\n")
    try {
      const result = run("unshare", ["--user", "--map-root-user", "--mount", "--pid", "--fork", "--mount-proc", "bash", "-c", `
        set -euo pipefail
        mount --bind "$1/data" "$1/shared/nested"
        bash scripts/isolate-run.sh --src "$1/src" --ro-bind "$1/shared:/opt/shared" -- python3 -c '
import pathlib, sys
target = pathlib.Path("/opt/shared/nested/value")
print(target.read_text().strip())
try:
    target.write_text("changed")
except OSError:
    print("READONLY")
else:
    sys.exit(4)
'
      `, "sh", directory])
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toBe("preserved\nREADONLY\n")
      expect(fs.readFileSync(data, "utf8")).toBe("preserved\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("reaps an orphaned grandchild and returns the command status", () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-reaper-"))
    fs.writeFileSync(path.join(src, "probe.py"), [
      "import os, sys, time",
      "if os.getpid() == 1 or os.getppid() != 1:",
      "    print('COMMAND_PID=%s PARENT=%s' % (os.getpid(), os.getppid()))",
      "    sys.exit(2)",
      "pid = os.fork()",
      "if pid == 0:",
      "    grand = os.fork()",
      "    if grand == 0:",
      "        os.execv('/bin/sleep', ['sleep', '30'])",
      "    os.kill(grand, 9)",
      "    open('/src/orphan', 'w').write(str(grand))",
      "    os._exit(0)",
      "os.waitpid(pid, 0)",
      "orphan = int(open('/src/orphan').read())",
      "deadline = time.time() + 2",
      "while time.time() < deadline:",
      "    try:",
      "        os.kill(orphan, 0)",
      "    except OSError:",
      "        print('ORPHAN_GONE')",
      "        sys.exit(0)",
      "    time.sleep(0.05)",
      "print('ORPHAN_ALIVE')",
      "sys.exit(3)",
      "",
    ].join("\n"))
    try {
      const result = bash(["scripts/isolate-run.sh", "--src", src, "--", "python3", "/src/probe.py"])
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain("ORPHAN_GONE")
      const status = bash(["scripts/isolate-run.sh", "--src", src, "--", "python3", "-c", "import sys; sys.exit(7)"])
      expect(status.status, `${status.stdout}\n${status.stderr}`).toBe(7)
    } finally {
      fs.rmSync(src, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("forwards termination to the command session", async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-reaper-signal-"))
    const ready = path.join(src, "ready")
    const child = spawn(
      "bash",
      ["scripts/isolate-run.sh", "--src", src, "--", "sh", "-c", "echo $$ > /src/ready; exec sleep 30"],
      { cwd: root, detached: true },
    )
    const started = Date.now()
    const pause = () => new Promise((resolve) => setTimeout(resolve, 50))
    const sleepAlive = (namespacePid: string) => {
      for (const name of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue
        try {
          const status = fs.readFileSync(`/proc/${name}/status`, "utf8")
          if (!status.startsWith("Name:\tsleep\n")) continue
          const nspid = status.split("\n").find((line) => line.startsWith("NSpid:"))
          if (nspid?.split(/\s+/).includes(namespacePid)) return true
        } catch {
          // The process exited while it was being read.
        }
      }
      return false
    }
    try {
      while (!fs.existsSync(ready)) {
        if (child.exitCode !== null || Date.now() - started > 8000) {
          throw new Error(`command did not start: exit=${child.exitCode}`)
        }
        await pause()
      }
      const namespacePid = fs.readFileSync(ready, "utf8").trim()
      expect(sleepAlive(namespacePid)).toBe(true)
      process.kill(-child.pid!, "SIGTERM")
      const killed = Date.now()
      while (sleepAlive(namespacePid)) {
        if (Date.now() - killed > 5000) throw new Error("sleep survived SIGTERM to the boundary")
        await pause()
      }
      while (child.exitCode === null && child.signalCode === null) {
        if (Date.now() - killed > 5000) throw new Error("boundary did not exit after SIGTERM")
        await pause()
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        try { process.kill(-child.pid, "SIGKILL") } catch { /* already gone */ }
      }
      fs.rmSync(src, { recursive: true, force: true })
    }
  })
})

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
        if (Date.now() - started > 8000) throw new Error("OpenCode did not start")
        await pause()
      }
      child.kill(signal)
      const killed = Date.now()
      while (child.exitCode === null && child.signalCode === null) {
        if (Date.now() - killed > 8000) throw new Error(`live test did not exit after ${signal}`)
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
        if (Date.now() - started > 8000) throw new Error("resistant descendant did not start")
        await pause()
      }
      child.kill("SIGTERM")
      const killed = Date.now()
      while (child.exitCode === null && child.signalCode === null) {
        if (Date.now() - killed > 8000) throw new Error("live test did not exit after SIGTERM")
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
        if (Date.now() - hiddenStarted > 8000) throw new Error("hidden sleeper did not start")
        await pause()
      }
      listed.kill("SIGTERM")
      const closed = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 8000)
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
      child.on("exit", (code, exitSignal) => resolve({ code, signal: exitSignal, stdout, stderr, at: Date.now() })),
    )
    const started = Date.now()
    try {
      while (!fs.existsSync(readyFile)) {
        if (child.exitCode !== null || child.signalCode !== null) {
          const early = await exited
          return { ...early, unavailable: /ISOLATION=unavailable/.test(early.stderr), signalledAt: early.at }
        }
        if (Date.now() - started > 15000) throw new Error(`command did not start\n${stdout}\n${stderr}`)
        await pause()
      }
      const signalledAt = Date.now()
      child.kill(signal)
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`no exit after ${signal}\n${stdout}\n${stderr}`)), 20000),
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
      if (result.unavailable) return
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
      if (result.unavailable) return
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
            15000,
          )
          child.on("exit", (exitCode) => {
            clearTimeout(timer)
            resolve(exitCode)
          })
        })
        if (/ISOLATION=unavailable/.test(stderr)) return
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

  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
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
        if (result.unavailable) return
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
      if (result.unavailable) return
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
