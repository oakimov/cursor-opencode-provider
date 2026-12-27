import { describe, expect, it, setDefaultTimeout } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { decodeStructEntriesToJson } from "../src/protocol/struct.js"
import { posixOnly } from "./platform.js"
import { bash, bashHere, reply, root, run, secret, selectedPython, SYSTEM_PATH, textEvent, without } from "./review-scripts-fixture.js"

// Each case spawns Python, Bash or Git several times; Bun's 5 s default fails
// under ordinary machine load, unevenly across cases.
setDefaultTimeout(30_000)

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

  it("requires the combined-name tool's own answer, not an ordinary echo", () => {
    const result = run("python3", ["-B", "-c", `
import runpy
scenario = runpy.run_path("scripts/live-mcp.py")
check = scenario["check_results"]
expected = scenario["prefix_results"]()
tool = scenario["PREFIX_TOOL"]
good = {"ok": True, "text": f"direct.docs {tool} received direct_docs {tool}"}
check({"results": [good, good]}, expected)
for text in ("direct.docs received direct_docs echo", f"direct.docs echo received {tool}"):
    try:
        check({"results": [{"ok": True, "text": text}, good]}, expected)
    except scenario["Failure"]:
        continue
    raise AssertionError(text)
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

describe("live media-read scenario", () => {
  it("asks for the stand-in's only model, whatever OPENCODE_LIVE_MODEL names", () => {
    // Read, not imported: the stand-in starts its servers when it loads.
    const offered = /^export const MODEL = "([^"]+)"$/m.exec(fs.readFileSync("scripts/cursor-standin.mjs", "utf8"))?.[1]
    expect(offered).toBeDefined()
    const result = run("python3", ["-B", "-c", `
import runpy
print(runpy.run_path("scripts/live-read.py")["MODEL"])
`], { env: { ...process.env, OPENCODE_LIVE_MODEL: "cursor/other-model" } })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe(`cursor/${offered}`)
  })

  it("requires the PNG bytes and the PDF and WAV text, and refuses other media data", () => {
    const result = run("python3", ["-B", "-c", `
import hashlib, runpy
scenario = runpy.run_path("scripts/live-read.py")
check = scenario["check_media_reads"]
png = scenario["png"]()
digest = hashlib.sha256(png).hexdigest()
good = [
    {"path": "/w/shot.png", "ok": True, "dataBytes": len(png), "dataSha256": digest, "content": None, "error": None},
    {"path": "/w/doc.pdf", "ok": True, "dataBytes": 0, "dataSha256": None, "content": "PDF read successfully", "error": None},
    {"path": "/w/voice.wav", "ok": True, "dataBytes": 0, "dataSha256": None, "content": "WAV read successfully", "error": None},
]
files = {"shot.png": png, "doc.pdf": scenario["pdf"](), "voice.wav": scenario["wav"]()}
names = ("shot.png", "doc.pdf", "voice.wav")
check(good, names, files)
for bad in (
    [{**good[0], "dataSha256": "00" * 32}, good[1], good[2]],
    [good[0], {**good[1], "dataBytes": 4}, good[2]],
    [good[0], good[1], {**good[2], "dataBytes": 8}],
    [good[0], {**good[1], "content": ""}, good[2]],
    [good[0], good[1], {**good[2], "content": ""}],
    [good[0], good[1]],
):
    try:
        check(bad, names, files)
    except scenario["Failure"]:
        continue
    raise AssertionError(bad)
`])
    expect(result.status, result.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("the stand-in proxy refuses CONNECT to any host but its agent", () => {
    const result = run("python3", ["-B", "-c", `
import http.client, runpy, tempfile
from pathlib import Path
from urllib.parse import urlparse
scenario = runpy.run_path("scripts/live-read.py")
with tempfile.TemporaryDirectory() as directory:
    # The proxy refusal does not use the Run protocol modules the stand-in loads
    # at startup, so no prebuilt dist/ is needed.
    tree = Path(directory) / "subject"
    protocol = tree / "dist" / "protocol"
    protocol.mkdir(parents=True)
    (tree / "package.json").write_text('{"type": "module"}\\n')
    for name, names in (("messages", ("encodeMessage", "decodeMessage")),
                        ("framing", ("encodeFrame", "decodeFramePayload"))):
        stubs = "\\n".join(f"export const {symbol} = () => {{ throw new Error('unused') }}" for symbol in names)
        (protocol / f"{name}.js").write_text(stubs + "\\n")
    standin = scenario["Standin"](tree, Path(directory))
    try:
        proxy = urlparse(standin.endpoints["proxy"])
        conn = http.client.HTTPConnection(proxy.hostname, proxy.port, timeout=5)
        conn.request("CONNECT", "example.invalid:443")
        refused = conn.getresponse()
        assert refused.status == 403, refused.status
        conn.close()
        assert standin.refused(), "CONNECT to another host was not refused"
        log_text = (standin.root / "standin.log").read_text()
        assert "proxy refused CONNECT example.invalid:443" in log_text, log_text
    finally:
        standin.stop()
`])
    expect(result.status, result.stderr).toBe(0)
  })
})

describe("live error scenario", () => {
  it("ends a final error after one Run with Cursor's message", () => {
    const result = run("python3", ["-B", "-c", `
import contextlib, runpy
scenario = runpy.run_path("scripts/live-error.py")

class Turn:
    def __init__(self, runs, answer):
        self._runs, self._answer = runs, answer
    def settle(self, limit):
        return [self._answer]
    def runs(self):
        return self._runs

@contextlib.contextmanager
def one_turn(server, standin, plan):
    yield Turn(plan["runs"], plan["answer"])

final_error = scenario["final_error"]
final_error.__globals__["one_turn"] = one_turn

class Server:
    def __init__(self, major):
        self.major = major

good2 = {"error": {"message": "usage limit", "type": "invalid_request"}, "text": ""}
good1 = {"error": {"name": "APIError", "data": {"message": "usage limit"}}, "text": ""}
final_error(Server(2), None, {"runs": 1, "answer": good2}, 1, "usage limit", "invalid_request")
final_error(Server(1), None, {"runs": 1, "answer": good1}, 1, "usage limit", "invalid_request")
for major, answer, runs, message, kind in (
    (2, good2, 2, "usage limit", "invalid_request"),
    (2, {"error": {"message": "other", "type": "invalid_request"}, "text": ""}, 1, "usage limit", "invalid_request"),
    (2, {"error": {"message": "usage limit", "type": "rate_limit"}, "text": ""}, 1, "usage limit", "invalid_request"),
    (1, {"error": {"name": "Error", "data": {"message": "usage limit"}}, "text": ""}, 1, "usage limit", "invalid_request"),
    (2, {"error": None, "text": ""}, 1, "usage limit", "invalid_request"),
):
    try:
        final_error(Server(major), None, {"runs": runs, "answer": answer}, 1, message, kind)
    except scenario["Failure"]:
        continue
    raise AssertionError((major, answer, runs, message, kind))
escaped = "Blocked under a policy.\x0500"
shown = {"error": {"message": escaped, "type": "invalid_request"}, "text": "Partial answer."}
final_error(Server(2), None, {"runs": 1, "text": "Partial answer.", "answer": shown}, 1, escaped, "invalid_request")
for answer, message in (
    ({"error": {"message": "Blocked under a policy.", "type": "invalid_request"}, "text": "Partial answer."}, escaped),
    ({"error": {"message": "reply write failed", "type": "invalid_request"}, "text": ""}, "reply write failed"),
    ({"error": {"message": "backpressure drain failed", "type": "invalid_request"}, "text": "ok"}, "backpressure drain failed"),
):
    try:
        final_error(Server(2), None, {"runs": 1, "text": "Partial answer.", "answer": answer}, 1, message, "invalid_request")
    except scenario["Failure"]:
        continue
    raise AssertionError((answer, message))
`])
    expect(result.status, result.stderr).toBe(0)
  })

  it("requires a lost Run to rebuild the command result and then resume", () => {
    const result = run("python3", ["-B", "-c", `
import runpy
scenario = runpy.run_path("scripts/live-error.py")
check = scenario["check_lost_run"]
good = [{"error": None, "text": "ok"}]
check(2, ["run rebuilt results=true request=true"], good, True)
for case in (
    (1, ["run rebuilt results=true request=true"], good, True),
    (2, ["run resumed checkpoint=true"], good, True),
    (2, ["run rebuilt results=true"], good, True),
    (2, ["run rebuilt results=true request=true"], [{"error": {"message": "lost"}, "text": ""}], True),
    (2, ["run rebuilt results=true request=true"], good, False),
):
    try:
        check(*case)
    except scenario["Failure"]:
        continue
    raise AssertionError(case)
`])
    expect(result.status, result.stderr).toBe(0)
  })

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
      expect(text).not.toContain("review-prompt-injection")
    }
    for (const file of [".cursor/skills/review/SKILL.md", "docs/pr-review.md"]) {
      expect(read(file)).toContain("in any language")
    }
    const config = JSON.parse(read(".greptile/config.json")) as { rules: { id: string; severity: string }[] }
    expect(config.rules.find(rule => rule.id === "prompt-injection")!.severity).toBe("high")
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

  it("uses OPENCODE_LIVE_MODEL for the shell lifecycle, else composer-2.5", () => {
    const overridden = run("python3", ["-B", "-c", `
import os, runpy
os.environ["OPENCODE_LIVE_MODEL"] = "cursor/other-model"
scenario = runpy.run_path("scripts/live-shell.py")
assert scenario["MODEL"] == "cursor/other-model", scenario["MODEL"]
`], { env: { ...process.env, OPENCODE_LIVE_MODEL: "cursor/other-model" } })
    expect(overridden.status, overridden.stderr).toBe(0)
    const fallback = run("python3", ["-B", "-c", `
import os, runpy
os.environ.pop("OPENCODE_LIVE_MODEL", None)
scenario = runpy.run_path("scripts/live-shell.py")
assert scenario["MODEL"] == "cursor/composer-2.5", scenario["MODEL"]
`], { env: without(["OPENCODE_LIVE_MODEL"]) })
    expect(fallback.status, fallback.stderr).toBe(0)
  })

  it.skipIf(posixOnly)("refuses a shell lifecycle model that is not Cursor's", () => {
    const refused = run(selectedPython(), ["-B", "scripts/live-shell.py"], {
      env: { ...process.env, OPENCODE_LIVE_MODEL: "openai/gpt", CURSOR_API_KEY: "harmless", PATH: SYSTEM_PATH },
    })
    expect(refused.status, refused.stderr).toBe(1)
    expect(refused.stdout).toContain("LIVE_SHELL=failed (select a Cursor model)")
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

  it("keeps both classic jobs concurrent but releases each while the session is idle", () => {
    const result = run("python3", ["-B", "-c", `
from runpy import run_path
from types import SimpleNamespace

parallel = run_path("scripts/live-shell.py")["parallel"]
events = []
def probe(name):
    return SimpleNamespace(marker=name, release=SimpleNamespace(touch=lambda: events.append(name)),
                           finished=SimpleNamespace(exists=lambda: name in events))

server = SimpleNamespace(major=1, probes={key: probe(key) for key in ("first", "second")},
                         create_session=lambda *_: "owner",
                         prompt=lambda session, *jobs: events.append(tuple(job.marker for job in jobs)))
parallel.__globals__["initiating_turn_ended"] = lambda *_: events.append("idle")
parallel.__globals__["assert_notice"] = lambda host, session, job, handle=None: events.append("checked " + job.marker)
parallel(server)
assert events == [("first", "second"), "idle", "second", "checked second", "first", "checked first",
                  "checked first", "checked second"], events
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
