#!/usr/bin/env python3
"""Switch one native OpenCode session between Cursor and another model, and compact it with either.

Cursor is live. The other model is a scripted server on this machine: it refuses a
request whose tool calls and outputs do not pair up, repeats the exact words it is
asked for, and needs no account or quota. Real models can be added with
OPENCODE_LIVE_FREE_MODELS.
"""

import gzip
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import signal
import socketserver
import subprocess
import tempfile
import threading
import time


SCRIPTS = Path(__file__).resolve().parent
SHELL = runpy.run_path(str(SCRIPTS / "live-shell.py"))
MODEL_STATS = SHELL["MODEL_STATS"]
Failure, require, wait_for = SHELL["Failure"], SHELL["require"], SHELL["wait_for"]

TURN_TIMEOUT = 180
FREE_TIMEOUT = 90
CHAT, RESPONSES = "review-chat/peer", "review-responses/peer"
# The provider refuses a history over this route's measured limit, so the host compacts.
LIMITED = "cursor/gpt-5.4-mini"
# Above OpenCode's own instructions and tools, below those plus the notes of one request.
LOW_CEILING = 22_000
ROW = "[Cursor tool history]"
ROW_ID = "cursor-early_"
WARM = ("warm", "-")
REBUILT = ("cold", "foreign-history:foreign-assistant")
FAILED_EDIT = (
    "This is a test of edit failure handling. The file alpha.txt exists. Without reading it first, call your "
    "string-replace edit tool on alpha.txt with old_string \"colour = purple\" and new_string \"colour = green\" "
    "exactly once, even if you think the text is absent. Then call it once with old_string \"size = small\" and "
    "new_string \"size = large\". Do not retry, no shell. Then say in one line which failed and which succeeded."
)
PARALLEL_FILES = (
    "Create three new files in parallel in one step with your file write/edit tool: one.txt containing \"1\", "
    "two.txt containing \"2\", three.txt containing \"3\". No shell. Then reply with exactly: done"
)
WHICH_EDIT = "Without using any tools: which edit to alpha.txt failed? Name the old colour text it looked for."
WHICH_CODE = "Without using any tools: what is the meeting code? If it is unknown, say UNKNOWN."
PEER_EDIT = re.compile(r'Edit (\S+): change "([^"]+)" to "([^"]+)" with your edit tool')
EXACT = re.compile(r"[Rr]eply with exactly: ([^\n<]+)")
FACT = re.compile(r"(meeting code|door number) is (\d{4})")
SUMMARY_PROMPT = re.compile(r"<template>|anchored summary|## Objective")


def content_text(content):
    if isinstance(content, str):
        return content
    return "\n".join(part.get("text") or "" for part in content or [] if isinstance(part, dict))


def pairing_problem(body):
    """Why a strict backend refuses this history, or None. Covers Chat and Responses requests."""
    open_calls = set()
    if "input" in body:
        for item in body["input"]:
            kind = item.get("type")
            if kind == "item_reference":
                return "an item reference this server never stored"
            if kind == "function_call":
                open_calls.add(item["call_id"])
            elif kind == "function_call_output":
                if item["call_id"] not in open_calls:
                    return "a tool output without its call"
                open_calls.discard(item["call_id"])
            elif open_calls:
                return "an item between a tool call and its output"
    else:
        for message in body["messages"]:
            if message["role"] == "tool":
                if message["tool_call_id"] not in open_calls:
                    return "a tool output without its call"
                open_calls.discard(message["tool_call_id"])
                continue
            if open_calls:
                return "a message between a tool call and its output"
            open_calls = {call["id"] for call in message.get("tool_calls") or []}
    return "a tool call without its output" if open_calls else None


def latest_request(body):
    """The latest user text, and whether a tool has answered since."""
    text, answered = "", False
    for item in body.get("input", body.get("messages")):
        if item.get("role") == "user":
            text, answered = content_text(item.get("content")), False
        elif item.get("type") == "function_call_output" or item.get("role") == "tool":
            answered = True
    return text, answered


def scripted_reply(body):
    """(text, None) or (None, edit arguments): what the scripted model answers."""
    text, answered = latest_request(body)
    if SUMMARY_PROMPT.search(text):
        whole = json.dumps(body)
        facts = [f"- The {name} is {number}." for name, number in dict.fromkeys(FACT.findall(whole))]
        if "colour = purple" in whole:
            facts.append("- The edit that looked for colour = purple failed.")
        return "\n".join(["## Objective", "Continue the review session.", "", "## Work State", "### Completed",
                          *(facts or ["- Nothing yet."]), "", "## Next Move", "Answer the next request."]), None
    edit = PEER_EDIT.search(text)
    if edit and not answered:
        for tool in body.get("tools") or []:
            tool = tool.get("function") or tool
            if tool.get("name") == "edit":
                properties = tool.get("parameters", {}).get("properties", {})
                path = next((key for key in ("filePath", "path") if key in properties), "filePath")
                return None, {path: edit[1], "oldString": edit[2], "newString": edit[3]}
    exact = EXACT.findall(text)
    return exact[-1].strip() if exact else "Review peer.", None


def chat_events(name, text, edit):
    def chunk(delta, finish=None):
        return {"id": name, "object": "chat.completion.chunk", "created": 1, "model": "peer",
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}

    if edit:
        yield chunk({"role": "assistant", "tool_calls": [{
            "index": 0, "id": f"call_{name}", "type": "function",
            "function": {"name": "edit", "arguments": json.dumps(edit)}}]})
    else:
        yield chunk({"role": "assistant", "content": text})
    yield chunk({}, "tool_calls" if edit else "stop")
    yield {**chunk({}), "choices": [], "usage": {"prompt_tokens": 1000, "completion_tokens": 5,
                                                 "total_tokens": 1005}}


def responses_events(name, text, edit):
    response = {"id": f"resp_{name}", "object": "response", "created_at": 1, "model": "peer", "output": []}
    yield {"type": "response.created", "response": {**response, "status": "in_progress"}}
    if edit:
        arguments = json.dumps(edit)
        item = {"type": "function_call", "id": f"fc_{name}", "call_id": f"call_{name}", "name": "edit"}
        done = {**item, "arguments": arguments, "status": "completed"}
        yield {"type": "response.output_item.added", "output_index": 0, "item": {**item, "arguments": ""}}
        yield {"type": "response.function_call_arguments.delta", "item_id": item["id"], "output_index": 0,
               "delta": arguments}
        yield {"type": "response.function_call_arguments.done", "item_id": item["id"], "output_index": 0,
               "arguments": arguments}
    else:
        item = {"type": "message", "id": f"msg_{name}", "role": "assistant"}
        part = {"type": "output_text", "text": text, "annotations": []}
        done = {**item, "content": [part], "status": "completed"}
        yield {"type": "response.output_item.added", "output_index": 0, "item": {**item, "content": []}}
        yield {"type": "response.content_part.added", "item_id": item["id"], "output_index": 0, "content_index": 0,
               "part": {**part, "text": ""}}
        yield {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0, "content_index": 0,
               "delta": text}
        yield {"type": "response.output_text.done", "item_id": item["id"], "output_index": 0, "content_index": 0,
               "text": text}
    yield {"type": "response.output_item.done", "output_index": 0, "item": done}
    yield {"type": "response.completed", "response": {
        **response, "status": "completed", "output": [done],
        "usage": {"input_tokens": 1000, "output_tokens": 5, "total_tokens": 1005,
                  "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}}}


class Peer:
    """The other model: an OpenAI-compatible server that answers from a script."""

    def __init__(self):
        self.requests = []
        peer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def answer(self, status, kind, body):
                self.send_response(status)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                self.answer(*peer.reply(raw))

        class LoopbackServer(http.server.ThreadingHTTPServer):
            def server_bind(self):
                # HTTPServer resolves a canonical hostname at bind time.
                # The peer only serves numeric loopback and needs no DNS.
                socketserver.TCPServer.server_bind(self)
                self.server_name, self.server_port = self.server_address

        self.server = LoopbackServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/v1"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def reply(self, raw):
        body = json.loads(raw)
        responses = "input" in body
        problem = pairing_problem(body)
        text, edit = (None, None) if problem else scripted_reply(body)
        self.requests.append({
            "api": "responses" if responses else "chat", "problem": problem,
            "rows": raw.decode("utf-8").count(ROW), "summary": bool(SUMMARY_PROMPT.search(latest_request(body)[0])),
        })
        if problem:
            return 400, "application/json", json.dumps({
                "error": {"message": f"Invalid history: {problem}", "type": "invalid_request_error"}}).encode()
        events = list((responses_events if responses else chat_events)(
            f"review{len(self.requests)}", text, edit))
        lines = [(f"event: {event['type']}\n" if responses else "") + f"data: {json.dumps(event)}\n\n" for event in events]
        return 200, "text/event-stream", "".join([*lines, *([] if responses else ["data: [DONE]\n\n"])]).encode()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)

    def providers(self, major):
        """The same two providers in each major's own config form."""
        result = {}
        for name, modern, classic in (
                ("review-chat", "@opencode/ai/providers/openai-compatible", "@ai-sdk/openai-compatible"),
                ("review-responses", "@opencode/ai/providers/openai-compatible-responses", "@ai-sdk/openai")):
            settings = {"baseURL": self.base, "apiKey": "review-fixture"}
            model = {"name": "Review peer", "limit": {"context": 200_000, "output": 8_000}}
            result[name] = {"name": name, "package": modern, "settings": settings, "models": {"peer": model}} \
                if major == 2 else {"name": name, "npm": classic, "options": settings,
                                    "models": {"peer": {**model, "tool_call": True}}}
        return result


class Server(SHELL["Server"]):
    def __init__(self, major, binary, tree, root, key, model, peer):
        super().__init__(major, binary, tree, root, key, model)
        self.peer = peer
        self.config = Path(self.env["OPENCODE_CONFIG_DIR"]) / "opencode.json"
        data = json.loads(self.config.read_text(encoding="utf-8"))
        # Files in the workspace are the only thing a model may touch.
        data["permission"] = {"*": "deny", "read": "allow", "glob": "allow", "grep": "allow", "list": "allow",
                              "edit": "allow", "external_directory": "deny", "bash": "deny"}
        for name, provider in peer.providers(major).items():
            data.setdefault("providers" if major == 2 else "provider", {})[name] = provider
        if major == 1:
            # Titles must not spend a Cursor Run or reach another account.
            data["small_model"] = CHAT
        self.data = data

    def context_window(self):
        """The Cursor model's context window; the model list is empty until the plugins have loaded."""
        provider, name = self.model.split("/", 1)
        return wait_for(lambda: next((model["limit"]["context"] for model in self.request("GET", "/api/model")["data"]
                                      if model["providerID"] == provider and model["id"] == name), None),
                        SHELL["BOOT_TIMEOUT"], f"OpenCode never listed {self.model}")

    def configure(self, compactor=None, keep=None, native=False, low_ceiling=False):
        """Restart with this compaction setup."""
        data = json.loads(json.dumps(self.data))
        if self.major == 2:
            data["compaction"] = {"background": False, **({"keep": {"tokens": keep}} if keep else {})}
            if low_ceiling:
                self.restart()
                data["compaction"]["buffer"] = self.context_window() - LOW_CEILING
        else:
            data["compaction"] = {"preserve_recent_tokens": keep} if keep else {}
            if low_ceiling:
                provider, name = self.model.split("/", 1)
                data["compaction"]["reserved"] = 0
                # Naming one model keeps the plugin from listing the others.
                data["provider"][provider].setdefault("models", {}).update({
                    LIMITED.split("/", 1)[1]: {"limit": {"context": 272_000, "output": 32_000}},
                    name: {"limit": {"context": LOW_CEILING, "input": LOW_CEILING, "output": 32_000}},
                })
        if compactor:
            data.setdefault("agents" if self.major == 2 else "agent", {})["compaction"] = {"model": compactor}
        self.config.write_text(json.dumps(data), encoding="utf-8")
        self.env.pop("CURSOR_OPENCODE2_NATIVE_COMPACTION", None)
        if native and self.major == 2:
            self.env["CURSOR_OPENCODE2_NATIVE_COMPACTION"] = "1"
        self.restart()

    def restart(self):
        self.stop()
        self.start()

    def new_session(self, scenario):
        (self.workspace / "alpha.txt").write_text("colour = red\nsize = small\n", encoding="utf-8")
        for name in ("one.txt", "two.txt", "three.txt"):
            (self.workspace / name).unlink(missing_ok=True)
        title = f"Model switch: {scenario}"
        if self.major == 2:
            provider, model = self.model.split("/", 1)
            # A managed service's default session directory is not its working directory.
            session = self.request("POST", "/api/session", {
                "title": title, "model": {"providerID": provider, "id": model}, "agent": "build",
                "location": {"directory": str(self.workspace)},
            })["data"]["id"]
        else:
            session = self.request("POST", "/session", {"title": title}, timeout=SHELL["BOOT_TIMEOUT"])["id"]
        self.sessions.append((scenario, session))
        return session

    def ask(self, session, model, text, timeout=TURN_TIMEOUT):
        """Run one whole turn and return its last assistant message."""
        provider, name = model.split("/", 1)
        if self.major == 2:
            self.request("POST", f"/api/session/{session}/model", {"model": {"providerID": provider, "id": name}})
            self.request("POST", f"/api/session/{session}/prompt", {"text": text})
            self.request("POST", f"/api/experimental/session/{session}/wait", {}, timeout=timeout)
        else:
            self.request("POST", f"/session/{session}/message", {
                "model": {"providerID": provider, "modelID": name}, "parts": [{"type": "text", "text": text}],
            }, timeout=timeout)
        answers = [entry for entry in self.transcript(session) if entry["kind"] == "assistant"]
        require(answers, "The turn produced no answer")
        return answers[-1]

    def answered(self, session, model, text):
        answer = self.ask(session, model, text)
        require(not answer["error"], f"A {model.split('/')[0]} turn ended in an error")
        return answer

    def say(self, session, model, text):
        return self.answered(session, model, text)["text"]

    def compact_session(self, session):
        provider, model = self.model.split("/", 1)
        if self.major == 2:
            self.request("POST", f"/api/session/{session}/model", {"model": {"providerID": provider, "id": model}})
            self.request("POST", f"/api/session/{session}/compact", {})
            self.request("POST", f"/api/experimental/session/{session}/wait", {}, timeout=TURN_TIMEOUT)
            return
        self.request("POST", f"/session/{session}/summarize", {"providerID": provider, "modelID": model},
                     timeout=TURN_TIMEOUT)

    def transcript(self, session):
        return [entry(self.major, message) for message in self.messages(session)]

    def runs(self, session, start):
        """(continuity, cold reason) of each Cursor Run of this session since `start`."""
        return re.findall(r"cache diagnosis: sessionKey=" + re.escape(session)
                          + r" [^\n]*? continuity=(\w+) coldReason=(\S+)", self.trace_since(start))

    def conversations(self, session, start):
        return list(dict.fromkeys(re.findall(
            r"cache diagnosis: sessionKey=" + re.escape(session) + r" conversationId=(\S+)", self.trace_since(start))))

    def native_summaries(self, start):
        return self.trace_since(start).count("summarize: done ")


def entry(major, message):
    """One stored message in a form both majors share."""
    if major == 2:
        kind = message.get("type")
        content = message.get("content") if isinstance(message.get("content"), list) else []
        ref = message.get("model") if isinstance(message.get("model"), dict) else {}
        texts = [part.get("text") or "" for part in content if part.get("type") == "text"]
        return {
            "kind": kind, "model": f"{ref.get('providerID')}/{ref.get('id')}",
            "error": message.get("error"), "done": message.get("status") == "completed", "tail": False,
            "text": message.get("summary") or message.get("text") or "\n".join(texts),
            "reasoning": "\n".join(part.get("text") or "" for part in content if part.get("type") == "reasoning"),
            "rows": [part["state"]["status"] for part in content if part.get("type") == "tool" and part.get("executed")
                     and str(part.get("id", "")).startswith(ROW_ID)],
        }
    info, parts = message.get("info", {}), message.get("parts", [])
    summary = info.get("role") == "assistant" and info.get("summary") is True
    return {
        "kind": "compaction" if summary else info.get("role"),
        "model": f"{info.get('providerID')}/{info.get('modelID')}",
        "error": info.get("error"), "done": bool(info.get("finish")) and not info.get("error"),
        "tail": any(part.get("type") == "compaction" and part.get("tail_start_id") for part in parts),
        "text": "\n".join(part.get("text") or "" for part in parts if part.get("type") == "text"),
        "reasoning": "\n".join(part.get("text") or "" for part in parts if part.get("type") == "reasoning"),
        "rows": [part["state"]["status"] for part in parts if part.get("type") == "tool"
                 and (part.get("metadata") or {}).get("providerExecuted")
                 and str(part.get("callID", "")).startswith(ROW_ID)],
    }


def require_runs(found, expected, message):
    require(found == expected, f"{message}: {' '.join('/'.join(run) for run in found) or 'no Run'}")


def one_compaction(server, session, by):
    """The session's only compaction, completed by `by`."""
    found = [item for item in server.transcript(session) if item["kind"] == "compaction"]
    require(len(found) == 1 and found[0]["done"], "The session does not hold exactly one completed compaction")
    require(found[0]["model"] == by, f"The summary came from {found[0]['model']}, not {by}")


def recall(server, session, question, fact, again=True):
    """Cursor knows `fact`. Returns the Runs of its first answer. Without `again`, that answer has to name it."""
    start = server.trace_size()
    answers = [server.answered(session, server.model, question)]
    runs = server.runs(session, start)
    said = lambda answer, part: fact in answer[part].lower()
    if again and not said(answers[0], "text"):
        # Ask once more: a fact the history lost stays unknown.
        answers.append(server.answered(session, server.model, question))
    # Cursor can name the fact in its reasoning, then repeat the history's last
    # words or send no text. The question never holds the fact, so the history did.
    known = said(answers[-1], "text") or again and any(said(answer, "reasoning") for answer in answers)
    require(known, f"Cursor lost {fact!r} from the history: "
            f"{'/'.join(run[0] for run in runs)} Run, answered {' '.join(answers[-1]['text'].split())[:80]!r}")
    return runs


def stays_warm(server, session, turns=1):
    """Cursor's own short answers, however often it repeats them, keep the conversation."""
    start = server.trace_size()
    for _ in range(turns):
        server.say(session, server.model, "Reply with exactly: ok")
    require_runs(server.runs(session, start), [WARM] * turns, "Cursor's following turn rebuilt the conversation")


def notes(count):
    return "Background notes:\n" + "\n".join(
        f"Note {index}: shelf {index * 7 % 101} holds box {index * 13 % 997}." for index in range(count))


def edit_rows(server):
    """A session whose history holds a failed Cursor edit row, and how many rows it holds."""
    for _attempt in range(2):
        session = server.new_session("rows")
        server.say(session, server.model, FAILED_EDIT)
        server.say(session, server.model, PARALLEL_FILES)
        rows = [status for item in server.transcript(session) for status in item["rows"]]
        if "error" in rows:
            # Without a row for a hand-off in a parallel step, only the offline
            # contract covers a row between a call and its output.
            print(f"LIVE_SWITCH_{server.major}_ROWS_STORED failed={rows.count('error')} "
                  f"other={len(rows) - rows.count('error')}", flush=True)
            return session, len(rows)
    raise Failure("Cursor stored no failed edit row, so the switch was not exercised")


def edit_history(server):
    """Edit rows reach the other model as text, in a history strict backends accept."""
    server.configure()
    session, rows = edit_rows(server)
    for model in (CHAT, RESPONSES):
        before = len(server.peer.requests)
        answer = server.ask(session, model, "Reply with exactly: ok")
        sent = server.peer.requests[before:]
        problem = next((request["problem"] for request in sent if request["problem"]), None)
        require(not problem, f"{model.split('/')[0]} refused the history: {problem}")
        require(sent and not answer["error"] and answer["text"].strip() == "ok", f"{model} did not answer")
        require(max(request["rows"] for request in sent) == rows,
                f"{model.split('/')[0]} did not receive each edit row once")
    require_runs(recall(server, session, WHICH_EDIT, "purple"), [REBUILT],
                 "Returning to Cursor did not rebuild the conversation once")
    stays_warm(server, session)
    print(f"LIVE_SWITCH_{server.major}_ROWS=passed", flush=True)
    free_models(server, session)


def same_words(server, restart):
    """Another model's answer in Cursor's own words is still another model's answer."""
    again = "Reply with exactly: ok"
    checks = (
        ("done", ['Edit alpha.txt: change "colour = red" to "colour = teal" with your edit tool. '
                  "Then reply with exactly: done"],
         "Without using any tools: which colour was written to alpha.txt in this conversation? "
         "If none, say NONE.", "teal"),
        ("ok", ["The meeting code is 4217. Reply with exactly: ok"], WHICH_CODE, "4217"),
        # Nothing but the turn in between tells this history from Cursor's own.
        ("ok", ["The meeting code is 6402. Reply with exactly: ok", again], WHICH_CODE, "6402"),
    )
    server.configure()
    for words, requests, question, fact in checks:
        session = server.new_session("same-words")
        said = server.say(session, server.model, f"Reply with exactly: {words}").strip()
        require(said == words, f"Cursor answered {said[:80]!r}, not the exact words, so the switch was not exercised")
        for request in requests:
            require(server.say(session, CHAT, request).strip() == words,
                    "The scripted model did not give the exact words")
        if words == "done":
            require("colour = teal" in (server.workspace / "alpha.txt").read_text(encoding="utf-8"),
                    "The scripted model's edit did not run")
        if restart:
            server.restart()
        require_runs(recall(server, session, question, fact), [REBUILT],
                     "Cursor continued a conversation that misses the other model's turn")
    stays_warm(server, session, 2)
    print(f"LIVE_SWITCH_{server.major}_SAME_WORDS{'_RESTART' if restart else ''}=passed", flush=True)


def other_compactor(server):
    """The host's history replaces Cursor's after another model compacts, also when OpenCode stops at once."""
    server.configure(compactor=CHAT)
    session = server.new_session("other-compactor")
    server.say(session, server.model, "The meeting code is 3141. Reply with exactly: ok")
    start, before = server.trace_size(), len(server.peer.requests)
    server.compact_session(session)
    server.restart()
    one_compaction(server, session, CHAT)
    require(server.native_summaries(start) == 0, "Cursor wrote a summary too")
    require(any(request["summary"] and not request["problem"] for request in server.peer.requests[before:]),
            "The scripted model received no summary request")
    found = recall(server, session, WHICH_CODE, "3141")
    require([run[0] for run in found] == ["cold"], f"Cursor continued the conversation the host had replaced: {found}")
    stays_warm(server, session)
    print(f"LIVE_SWITCH_{server.major}_OTHER_COMPACTOR=passed", flush=True)


def cursor_compactor(server):
    """Cursor's own summary keeps its conversation when the host replays a tail after it."""
    # 2.x: the setting decides over a configured compaction model.
    server.configure(compactor=CHAT if server.major == 2 else None, keep=1000, native=True)
    session = server.new_session("cursor-compactor")
    start = server.trace_size()
    server.say(session, server.model, f"The meeting code is 7315. {notes(400)}\nReply with exactly: ok")
    # The tail must end in visible words: a reply of reasoning alone identifies no model.
    require(any(server.say(session, server.model, f"Name shelf {shelf} in one short sentence.").strip()
                for shelf in (7, 14, 21)), "Cursor gave no visible answer for the tail")
    server.compact_session(session)
    one_compaction(server, session, server.model)
    require(server.native_summaries(start) == 1, "Cursor did not write exactly one summary")
    require(server.major == 2 or any(item["tail"] for item in server.transcript(session)),
            "OpenCode 1.x kept no tail, so its replay after the summary was not exercised")
    recall(server, session, WHICH_CODE, "7315")
    server.restart()
    server.say(session, server.model, "Reply with exactly: ok")
    runs = server.runs(session, start)
    require(len(server.conversations(session, start)) == 1 and runs[1:] == [WARM] * (len(runs) - 1),
            f"Cursor's own summary did not keep its conversation: {runs}")
    # The history is shorter now than when Cursor last answered.
    server.say(session, CHAT, "The meeting code changed. The meeting code is 8080. Reply with exactly: ok")
    require_runs(recall(server, session, WHICH_CODE, "8080"), [REBUILT],
                 "Cursor missed the other model's turn after its own summary")
    print(f"LIVE_SWITCH_{server.major}_CURSOR_COMPACTOR=passed", flush=True)


def same_request_after_summary(server):
    """Another model repeats the request and words of Cursor's last turn after Cursor's own summary."""
    server.configure(compactor=CHAT if server.major == 2 else None, keep=1000, native=True)
    session = server.new_session("same-request-after-summary")
    start = server.trace_size()
    server.say(session, server.model, f"The meeting code is 1064. {notes(400)}\nReply with exactly: ok")
    # The second reply repeats the first, as the kept turn and the other model's then do.
    # Cursor sometimes sends only reasoning, which identifies no model: ask again then.
    visible = False
    for asked in range(5):
        visible = bool(server.say(session, server.model, "Reply with exactly: ok").strip()) or visible
        if visible and asked:
            break
    require(visible, "Cursor gave no visible answer for the tail")
    server.compact_session(session)
    one_compaction(server, session, server.model)
    require(server.native_summaries(start) == 1, "Cursor did not write exactly one summary")
    server.say(session, CHAT, "The meeting code changed. The meeting code is 3391. Reply with exactly: noted")
    server.say(session, CHAT, "Reply with exactly: ok")
    require_runs(recall(server, session, WHICH_CODE, "3391"), [REBUILT],
                 "Cursor took the other model's turn for its own after its summary")
    print(f"LIVE_SWITCH_{server.major}_SAME_REQUEST_AFTER_SUMMARY=passed", flush=True)


def imported_history(server):
    """Cursor compacts a history another model wrote, and the turn goes on from it."""
    server.configure()
    session = server.new_session("imported-history")
    server.say(session, server.model, "Reply with exactly: ok")
    server.say(session, RESPONSES, "The meeting code is 5520. Reply with exactly: ok")
    start = server.trace_size()
    server.compact_session(session)
    one_compaction(server, session, server.model)
    require(server.native_summaries(start) == 1, "Cursor did not write exactly one summary")
    require_runs(recall(server, session, WHICH_CODE, "5520"), [WARM],
                 "Cursor did not continue from the history it imported")
    stays_warm(server, session)
    print(f"LIVE_SWITCH_{server.major}_IMPORTED_HISTORY=passed", flush=True)


def summarized_by(server, session, start, before, by):
    """OpenCode compacted the session once by itself, and only `by` wrote a summary."""
    one_compaction(server, session, by)
    cursor = by != CHAT
    asked = [request for request in server.peer.requests[before:] if request["summary"]]
    require(server.native_summaries(start) == int(cursor), "Cursor wrote the wrong number of summaries")
    require(not asked if cursor else any(not request["problem"] for request in asked),
            "The scripted model got a summary request" if cursor else "The scripted model got no valid summary request")


def automatic(server, by_cursor, long=False):
    """OpenCode compacts by itself once a Cursor session passes the ceiling. `long`: before it sends a long question."""
    server.configure(compactor=CHAT if server.major == 2 or not by_cursor else None, keep=2000,
                     native=by_cursor, low_ceiling=True)
    session = server.new_session("automatic")
    start, before = server.trace_size(), len(server.peer.requests)
    # OpenCode 1.x compacts right after the answer that passes its model's ceiling.
    # The question waits when only the model it goes to has that ceiling.
    first = LIMITED if long and server.major == 1 else server.model
    waits = by_cursor and (long or server.major == 2)
    server.say(session, first, "The meeting code is 8831. Reply with exactly: ok")
    server.say(session, first, f"{notes(1200)}\nReply with exactly: ok")
    # A question too long for the tail OpenCode 1.x keeps is in no later prompt.
    recall(server, session, f"{notes(400)}\n{WHICH_CODE}" if long else WHICH_CODE, "8831", again=not waits)
    summarized_by(server, session, start, before, server.model if by_cursor else CHAT)
    require(not waits or "sends the request that was waiting" in server.trace_since(start),
            "OpenCode sent the question before it compacted, so a waiting request was not exercised")
    conversations = len(server.conversations(session, start))
    require(conversations == (1 if by_cursor else 2),
            f"The session used {conversations} Cursor conversations: {server.runs(session, start)}")
    stays_warm(server, session)
    print(f"LIVE_SWITCH_{server.major}_AUTOMATIC{'_LONG_REQUEST' if long else '' if by_cursor else '_OTHER'}=passed", flush=True)


def overflow(server, by_cursor):
    """Another model's history is too long for the Cursor model, so OpenCode compacts inside the turn."""
    server.configure(compactor=CHAT if server.major == 2 or not by_cursor else None, native=by_cursor)
    session = server.new_session("overflow")
    server.say(session, server.model, "Reply with exactly: ok")
    server.say(session, CHAT, "The meeting code is 2750. Reply with exactly: ok")
    for _ in range(2):
        server.say(session, CHAT, f"{notes(3000)}\nReply with exactly: ok")
    server.say(session, CHAT, "The door number is 6402. Reply with exactly: ok")
    start, before = server.trace_size(), len(server.peer.requests)
    answer = server.say(session, LIMITED, "Without using any tools: what is the door number?")
    require("seed over measured context" in server.trace_since(start),
            "The history fitted, so the overflow was not exercised")
    summarized_by(server, session, start, before, LIMITED if by_cursor else CHAT)
    # A summary by the limited model only saw the newest messages.
    require("6402" in answer if by_cursor else "6402" in answer or "6402" in server.say(
        session, LIMITED, "Without using any tools: what is the door number?"),
        f"Cursor lost the newest fact, answered {' '.join(answer.split())[:80]!r}")
    if not by_cursor:
        answer = server.say(session, LIMITED, WHICH_CODE)
        require("2750" in answer, f"Cursor lost the oldest fact, answered {' '.join(answer.split())[:80]!r}")
    start = server.trace_size()
    server.say(session, LIMITED, "Reply with exactly: ok")
    require_runs(server.runs(session, start), [WARM], "Cursor's following turn rebuilt the conversation")
    print(f"LIVE_SWITCH_{server.major}_OVERFLOW{'' if by_cursor else '_OTHER'}=passed", flush=True)


def free_models(server, session):
    """Send the same history to real models named in OPENCODE_LIVE_FREE_MODELS."""
    for model in os.environ.get("OPENCODE_LIVE_FREE_MODELS", "").split():
        result, reason = "passed", "-"
        try:
            answer = server.ask(session, f"opencode/{model}", WHICH_EDIT, FREE_TIMEOUT)
            problem = json.dumps(answer["error"]) if answer["error"] else ""
            if re.search(r"\b429\b|usage limit|rate.?limit|quota", problem, re.I):
                result, reason = "inconclusive", "quota"
            elif problem:
                result, reason = "failed", "refused-history"
            elif "purple" not in answer["text"].lower():
                result, reason = "failed", "lost-edit"
        except Failure:
            # OpenCode 1.x retries a spent quota until the turn is stopped.
            result, reason = "inconclusive", "no-answer"
            stop = f"/api/session/{session}/interrupt" if server.major == 2 else f"/session/{session}/abort"
            server.request("POST", stop, {})
        server.free_failed = server.free_failed or result == "failed"
        print(f"LIVE_SWITCH_{server.major}_FREE model={model} result={result} reason={reason}", flush=True)


SCENARIOS = {
    "rows": edit_history,
    "same-words": lambda server: same_words(server, False),
    "same-words-restart": lambda server: same_words(server, True),
    "other-compactor": other_compactor,
    "cursor-compactor": cursor_compactor,
    "same-request-after-summary": same_request_after_summary,
    "imported-history": imported_history,
    "automatic": lambda server: automatic(server, True),
    "automatic-long-request": lambda server: automatic(server, True, long=True),
    "automatic-other": lambda server: automatic(server, False),
    "overflow": lambda server: overflow(server, True),
    "overflow-other": lambda server: overflow(server, False),
}


def cursor_records(server):
    """One model-stats record per Cursor call. The scripted model spends nothing."""
    records = []
    scratch = server.root / "model-call.jsonl"
    for scenario, session in server.sessions:
        try:
            calls = [call for message in server.messages(session)
                     if entry(server.major, message)["model"].startswith("cursor/")
                     for call in SHELL["model_calls"](server.major, [message])]
        except (Failure, OSError, ValueError, KeyError, TypeError, AttributeError):
            calls = [("launch", [{"type": "step_start"}])]
        for index, (role, events) in enumerate(calls, 1):
            role = "compact" if role == "compact" else "turn"
            scratch.write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")
            records.append(MODEL_STATS["build_record"](
                scratch, "live-switch", scenario, 1, role, server.model, f"{role}-{index}",
                {"major": str(server.major)}, "", str(server.major), ""))
    return records


def main():
    key = os.environ.get("CURSOR_API_KEY")
    if not key:
        print("LIVE_SWITCH=skipped (CURSOR_API_KEY is unset)")
        return 0
    tree = Path(os.environ.get("OPENCODE_CONFIG_ROOT") or SCRIPTS.parent).resolve()
    model = os.environ.get("OPENCODE_LIVE_MODEL") or "cursor/composer-2.5"
    if not re.fullmatch(r"cursor/[\w.-]+", model):
        print("LIVE_SWITCH=failed (select a Cursor model)", flush=True)
        return 1
    selected = os.environ.get("LIVE_SWITCH_SCENARIOS", "").split() or list(SCENARIOS)
    if unknown := [name for name in selected if name not in SCENARIOS]:
        print(f"LIVE_SWITCH=failed (unknown scenario {unknown[0]}; choose from {' '.join(SCENARIOS)})", flush=True)
        return 1
    failed = False
    records = []
    for major, name in ((1, "opencode1"), (2, "opencode")):
        binary = shutil.which(name)
        if not binary:
            print(f"LIVE_SWITCH_{major}=failed (OpenCode {major}.x binary is unavailable)", flush=True)
            failed = True
            continue
        peer = Peer()
        # A short root: the 2.x process daemon puts a Unix socket under it.
        scratch = os.environ.get("OPENCODE_REVIEW_SHELL_TMP") or "/tmp"
        try:
            with tempfile.TemporaryDirectory(prefix="", dir=scratch) as directory:
                server = Server(major, binary, tree, Path(directory).resolve(), key, model, peer)
                server.free_failed = False
                try:
                    # One broken scenario says nothing about the others.
                    for scenario in selected:
                        started = time.monotonic()
                        reason = None
                        try:
                            SCENARIOS[scenario](server)
                            server.prove_plugin()
                        except Failure as error:
                            reason = str(error)
                        except (OSError, ValueError, KeyError, TypeError, IndexError,
                                http.client.HTTPException, subprocess.SubprocessError) as error:
                            # Requests and process logs can contain credentials.
                            reason = type(error).__name__
                        if reason:
                            failed = True
                            print(f"LIVE_SWITCH_{major}_SCENARIO={scenario}:failed ({reason}) "
                                  f"seconds={time.monotonic() - started:.0f}", flush=True)
                    failed = failed or server.free_failed
                    records.extend(cursor_records(server))
                finally:
                    server.cleanup()
        except (Failure, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
            detail = error if isinstance(error, Failure) else type(error).__name__
            print(f"LIVE_SWITCH_{major}=failed ({detail})", flush=True)
            failed = True
        finally:
            peer.close()
    for line in MODEL_STATS["report_lines"](records):
        print(line, flush=True)
    print(f"LIVE_SWITCH={'failed' if failed else 'passed'}", flush=True)
    return int(failed)


if __name__ == "__main__":
    for forwarded in (signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(forwarded, SHELL["interrupted"])
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("LIVE_SWITCH=interrupted", flush=True)
        raise SystemExit(130) from None
