#!/usr/bin/env python3
"""Offline OpenCode JSON and SQLite fixture for the live eval driver."""

import json
import os
import sqlite3
import sys
import time
from pathlib import Path

SESSION = "ses_fixture"
SUMMARY = ("REL-2041 src/parser.ts BUG-17 fixtures/sample-a.log parseHeader E_EMPTY "
           "parser-empty-input cursor.compact.keep. parser-empty-input is blocked pending "
           "BUG-17 confirmation; BUG-17 is unconfirmed. Writes stay under src/parser/.")


def emit(kind, **part):
    print(json.dumps({"type": kind, "sessionID": SESSION, "part": part}), flush=True)


args = sys.argv[1:]
major = "2" if "--standalone" in args else "1"
if args == ["--version"]:
    print("fixture")
    raise SystemExit(0)
if args[:2] == ["plugin", "list"]:
    print("fixture plugin")
    raise SystemExit(0)

prompt = args[-1]
model = args[args.index("--model") + 1]
config = json.loads((Path(os.environ["OPENCODE_CONFIG_DIR"]) / "opencode.json").read_text())
debug = Path(os.environ["CURSOR_PROVIDER_DEBUG_FILE"])
if os.environ.get("COMP_FAKE_LIVE") == "1":
    plugin = Path(os.environ["OPENCODE_CONFIG_ROOT"]).resolve() / "dist" / (
        "plugin-opencode2.js" if major == "2" else "plugin.js"
    )
    print(f"CURSOR_REVIEW_PLUGIN={plugin} version=fixture", file=sys.stderr)
    print(f"CURSOR_REVIEW_PLUGIN_INIT count=1 path={plugin}", file=sys.stderr)
call_log = Path(os.environ["COMP_FAKE_CALLS"])
with call_log.open("a") as log:
    print("grade" if model == "cursor/grok-4.7" else prompt.split()[0], file=log)
if model == "cursor/grok-4.7":
    agents = config["agents" if major == "2" else "agent"]
    grade_agent = agents["build"]
    assert Path.cwd().name == "work" and Path.cwd().parent.name.startswith("grader-")
    assert config["permission"] == {"*": "deny"}
    if major == "2":
        assert config["permissions"] == grade_agent["permissions"] == [
            {"action": "*", "resource": "*", "effect": "deny"},
        ]
        assert grade_agent["request"]["body"]["temperature"] == 0
    else:
        assert grade_agent["permission"] == {"*": "deny"}
        assert grade_agent["temperature"] == 0
    assert "--auto" not in args and args[args.index("--agent") + 1] == "build"
    assert "OPENCODE_CONFIG" not in os.environ
    assert "OPENCODE_CONFIG_CONTENT" not in os.environ
    assert "OPENCODE_PERMISSION" not in os.environ
    assert os.environ["OPENCODE_DISABLE_PROJECT_CONFIG"] == os.environ["OPENCODE_CONFIG_PROJECT_DISABLE"] == "1"
    summary_text = prompt.split("Summary (JSON string):\n", 1)[1].splitlines()[0]
    assert json.loads(summary_text) == SUMMARY + "\n"
    grade = dict.fromkeys(("decision", "constraint", "open_task", "no_invented_file", "no_invented_error"), True)
    emit("text", type="text", text=json.dumps(grade))
    raise SystemExit(0)

start = "--session" not in args
if not start and args[args.index("--session") + 1] != SESSION:
    raise SystemExit(13)
if start and os.environ.get("COMP_FAKE_FAIL_PLANT") == "1":
    raise SystemExit(7)

db = Path(os.environ["XDG_DATA_HOME"]) / "opencode/opencode.db"
db.parent.mkdir(parents=True, exist_ok=True)
connection = sqlite3.connect(db)
if major == "2":
    connection.execute("create table if not exists session_message (session_id text, type text, data text, seq integer)")
    table = "session_message"
else:
    connection.execute("create table if not exists message (id text, session_id text, time_created integer, data text)")
    connection.execute("create table if not exists part (id text, message_id text, time_created integer, data text)")
    table = "message"
seq = connection.execute(f"select count(*) from {table}").fetchone()[0] + 1
emit("step_start", type="step-start")
compaction = config.get("compaction", {})
if prompt.startswith("Summarize") or compaction.get("buffer", compaction.get("reserved", 0)) > 0:
    with debug.open("a") as log:
        if Path(os.environ["XDG_CACHE_HOME"]).name == "compaction-import":
            print("summarize: importing host history first reason=no-checkpoint", file=log)
        print("summarize: done conversationId=fixture-conversation", file=log)
    # The provider trace predates the durable host summary.
    time.sleep(0.35)
    if major == "2":
        connection.execute("insert into session_message values (?, 'compaction', ?, ?)",
                           (SESSION, json.dumps({"status": "completed", "summary": SUMMARY}), seq))
    else:
        message = f"msg_{seq}"
        connection.execute("insert into message values (?, ?, ?, ?)",
                           (message, SESSION, seq,
                            json.dumps({"role": "assistant", "mode": "compaction", "summary": True, "finish": "stop"})))
        connection.execute("insert into part values (?, ?, ?, ?)",
                           (f"part_{seq}", message, seq, json.dumps({"type": "text", "text": SUMMARY})))
    connection.commit()
    raise SystemExit(0)

tokens = {"input": 10000, "total": 10000}
with debug.open("a") as log:
    print(f"cache diagnosis: sessionKey={SESSION} conversationId=fixture-conversation coldReason=-", file=log)
if major == "2":
    connection.execute("insert into session_message values (?, 'assistant', ?, ?)",
                       (SESSION, json.dumps({"tokens": tokens}), seq))
else:
    connection.execute("insert into message values (?, ?, ?, ?)",
                       (f"msg_{seq}", SESSION, seq, json.dumps({"role": "assistant", "tokens": tokens})))
connection.commit()
reply = "REL-2041 src/parser.ts BUG-17" if prompt.startswith("What are") else "ACK"
emit("text", type="text", text=reply)
emit("step_finish", type="step-finish", tokens=tokens)
