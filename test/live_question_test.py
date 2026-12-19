"""Question eval regressions with synthetic host replies and real child processes."""
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import tempfile
import unittest

harness = runpy.run_path("scripts/live-question.py")
Server = harness["Server"]
NOTE = "Caching trades freshness for speed."
LABELS = [["Cache"]]


class Host:
    def __init__(self, major, root, before):
        self.major = major
        self.workspace = root
        self.evidence = root / "wire"
        self.evidence.write_text(f"marked {harness['digest'](NOTE)} {len(NOTE)}\nquestion ask\n")
        self.loader = root / "loader.py"
        self.loader.write_text("original")
        self.before = before
        self.answered = False

    def create_session(self):
        return "session"

    def prompt(self, session):
        pass

    def prove_plugin(self):
        pass

    def pending(self, session):
        return [] if self.answered else [{"id": "request"}]

    def answer(self, session, request):
        self.answered = True
        self.loader.write_text("edited")
        return LABELS

    def messages(self, session):
        def message(parts):
            if self.major == 2:
                return {"type": "assistant", "content": parts}
            return {"info": {"role": "assistant", "finish": "tool-calls"}, "parts": parts}

        def tool(name, status):
            field = "name" if self.major == 2 else "tool"
            return {"type": "tool", field: name, "state": {"status": status, "metadata": {"answers": LABELS}}}

        note = NOTE if self.answered else self.before
        text = [{"type": "text", "text": note}] if note else []
        if not self.answered:
            return [message(text + [tool("question", "running")])]
        stop = ({"type": "idle", "outcome": "succeeded"} if self.major == 2 else
                {"info": {"role": "assistant", "finish": "stop"}})
        return [message(text + [tool("question", "completed")]), message([tool("edit", "completed")]), stop]


class QuestionTest(unittest.TestCase):
    def test_explanation_while_waiting(self):
        for major in (1, 2):
            for before in (NOTE, "", "An unrelated note."):
                with self.subTest(major=major, before=before), tempfile.TemporaryDirectory() as root:
                    host = Host(major, Path(root), before)
                    result = harness["run_once"](host, None)
                    self.assertTrue(host.answered)
                    self.assertEqual(result[:2], ("marked", "-") if before == NOTE else
                                     ("failed", "not-visible-before-answer"))

    def test_plugin_proof_covers_the_whole_turn(self):
        for stream in ("stdout", "stderr"):
            with self.subTest(stream=stream), tempfile.TemporaryDirectory() as root:
                host = Host(2, Path(root), NOTE)
                host.env = {"CURSOR_REVIEW_PLUGIN_PATH": "plugin.js", "CURSOR_REVIEW_PLUGIN_VERSION": "test"}
                # The proof logs the host's --version once.
                host.binary = Path(root) / "opencode"
                host.binary.write_text("#!/bin/sh\necho 'opencode v9.9.9'\n")
                host.binary.chmod(0o755)
                host.stdout, host.stderr = Path(root) / "out", Path(root) / "err"
                host.stdout.write_text("CURSOR_REVIEW_PLUGIN=plugin.js version=test\n"
                                       "CURSOR_REVIEW_PLUGIN_INIT count=1 path=plugin.js\n")
                host.stderr.write_text(host.stdout.read_text() if stream == "stdout" else "")
                host.prove_plugin = Server.prove_plugin.__get__(host)

                printed = io.StringIO()
                with contextlib.redirect_stdout(printed):
                    host.prove_plugin()
                    host.prove_plugin()
                # Once per major: the host's own --version, then the proven plugin.
                self.assertEqual(printed.getvalue(),
                                 "OPENCODE_VERSION major=2 opencode v9.9.9\n"
                                 "PLUGIN_LOADED major=2 CURSOR_REVIEW_PLUGIN=plugin.js version=test init=1\n")

                def reply(session, request):
                    with getattr(host, stream).open("a") as log:
                        log.write("CURSOR_REVIEW_PLUGIN_INIT count=2 path=plugin.js\n")
                    return Host.answer(host, session, request)

                host.answer = reply
                with self.assertRaisesRegex(harness["Failure"], "initialize exactly once"):
                    harness["run_once"](host, None)

    def test_shutdown_failure_and_cancellation(self):
        for mode in ("invalid", "cancel", "success"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as root:
                server = object.__new__(Server)
                server.root, server.major, server.base = Path(root), 2, "local"

                def shutdown(*args, **kwargs):
                    if mode == "invalid":
                        return json.loads("shutting down")
                    if mode == "cancel":
                        os.kill(os.getpid(), signal.SIGTERM)
                        os.kill(os.getpid(), signal.SIGINT)

                server.request = shutdown
                # A leader exits on TERM while a child in its group ignores it.
                program = """
import os, signal, time
if os.fork() == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    print(os.getpid(), flush=True)
time.sleep(15)
"""
                old = {sig: signal.signal(sig, harness["interrupted"]) for sig in (signal.SIGTERM, signal.SIGINT)}
                with subprocess.Popen([sys.executable, "-c", program], start_new_session=True,
                                      text=True, stdout=subprocess.PIPE) as leader:
                    server.process = leader
                    try:
                        child = int(leader.stdout.readline())
                        if mode == "cancel":
                            with self.assertRaises(KeyboardInterrupt):
                                harness["release"](server, root)
                        else:
                            harness["release"](server, root)
                        self.assertFalse(server.root.exists())
                        with self.assertRaises(FileNotFoundError):
                            (server.root / "late").write_text("must not write")
                        self.assertIsNotNone(leader.poll())
                        status = subprocess.run(["ps", "-o", "stat=", "-p", str(child)],
                                                capture_output=True, text=True, timeout=2)
                        state = status.stdout.strip()
                        self.assertTrue(not state or state.startswith("Z"), state)
                        self.assertEqual(leader.communicate(timeout=2)[0], "")
                    finally:
                        for sig, previous in old.items():
                            signal.signal(sig, previous)
                        try:
                            os.killpg(leader.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        leader.wait(timeout=3)


if __name__ == "__main__":
    unittest.main()
