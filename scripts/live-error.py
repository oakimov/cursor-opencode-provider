#!/usr/bin/env python3
"""Have Cursor fail turns on native OpenCode, on both majors, and check what
the host shows and whether it sends the turn again.

A local stand-in for Cursor's backend (scripts/cursor-standin.mjs) refuses the
provider's setup call once, then answers Runs with Connect errors or asks
for a read whose reply fails inside the temporary plugin wrapper. These
reach the host differently: the first rejects the provider's call, the others
arrive inside a stream the host is already reading. A final error must end the
turn after its one Run with Cursor's message; on OpenCode 2.x it must also
keep its class, which the host takes from the status, headers and body. A
transient error after shown text is the control: the host must send that turn
again and finish it. A Run cut after text and a delivered read is another: the
provider must rebuild it from host history, with the read's result, also when
Cursor stored that output in its own file before the cut. The last drops a Run
while the host runs a command and sends a second message meanwhile: the next Run
must get the command's result from host history, and the turn after it resumes.

The stand-in writes text as the raw bytes live Cursor sends. A provider that
takes such a delta for an unknown frame fails the text controls.

No Cursor account or model is involved, and it needs no CURSOR_API_KEY.
"""

import base64
import contextlib
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import subprocess
import tempfile
import threading
import time


SCRIPTS = Path(__file__).resolve().parent
READ = runpy.run_path(str(SCRIPTS / "live-read.py"))
SHELL = READ["SHELL"]
Failure, require, wait_for, entry = SHELL["Failure"], SHELL["require"], SHELL["wait_for"], READ["entry"]

TURN_TIMEOUT = 60
FOLLOW_UP = "CURSOR_LIVE_ERROR_FOLLOW_UP"
MARKER = "CURSOR_LIVE_ERROR_STEP"
PARTIAL = "Partial answer."


def details(title, detail, error=0):
    """aiserver.v1.ErrorDetails with a title, a detail and isRetryable false."""
    def field(number, body):
        return bytes([number << 3 | 2, len(body)]) + body
    custom = field(1, title.encode()) + field(2, detail.encode()) + bytes([0x20, 0])
    body = (bytes([0x08, error]) if error else b"") + field(2, custom)
    return [{"type": "aiserver.v1.ErrorDetails", "value": base64.b64encode(body).decode()}]


LIMIT = {"code": "resource_exhausted", "message": "Error",
         "details": details("Usage limit reached.", "Upgrade your plan to continue.", 50)}
POLICY = {"code": "invalid_argument", "message": "Error",
          "details": details("Request blocked", "Blocked under a policy.")}
REFUSAL = {"code": "unauthenticated", "message": "The provider refused to serve this request based on the content"}
DROPPED = {"code": "unavailable", "message": "upstream connect error"}


def escaped_policy(name, suffix):
    # Only the serialized response body contains the retry trigger.
    detail = "Blocked under a policy." + suffix
    error = {**POLICY, "details": details("Request blocked", detail)}
    return (name, {"error": error}, 1, detail, "provider.invalid-request")


# name, plan, Runs, text the host must show, OpenCode 2.x error type.
# SETUP comes first: the agent host is looked up once per process.
FINAL = (
    ("SETUP", {"refuseServerConfig": True}, 0, "Cursor authentication failed", "provider.auth"),
    ("LIMIT", {"error": LIMIT}, 1, "Usage limit reached", "provider.quota"),
    ("POLICY", {"error": POLICY}, 1, "Blocked under a policy", "provider.invalid-request"),
    escaped_policy("ESCAPED_STATUS", "\x0500"),
    escaped_policy("ESCAPED_NETWORK", "\nETWORK ERROR"),
    escaped_policy("ESCAPED_RATE", "\rate limit"),
    escaped_policy("ESCAPED_REQUESTS", "\tOO MANY REQUESTS"),
    ("REFUSAL", {"error": REFUSAL}, 1, "refused to serve this request", "provider.content-filter"),
    ("LIMIT_AFTER_TEXT", {"error": LIMIT, "text": PARTIAL}, 1, "Usage limit reached", "provider.quota"),
    # The second delta repeats #3. Even after ordinary text the Run must stay final.
    ("REPEATED_ID", {"error": DROPPED, "text": PARTIAL, "repeatId": True},
     1, "automatic retry unsafe", "provider.invalid-request"),
    ("REPLY_WRITE", {"replyFailure": "write", "reads": ["absent.txt"], "text": PARTIAL},
     1, "reply write failed", "provider.invalid-request"),
    ("REPLY_DRAIN", {"replyFailure": "drain", "reads": ["absent.txt"], "text": PARTIAL},
     1, "backpressure drain failed", "provider.invalid-request"),
)


class Standin(READ["Standin"]):
    def plan(self, plan):
        pending = self.root / "plan.tmp"
        pending.write_text(json.dumps({"marker": MARKER, "reads": [], **plan}), encoding="utf-8")
        pending.replace(self.root / "plan.json")

    def lines(self, *prefixes):
        file = self.root / "standin.log"
        lines = file.read_text(encoding="utf-8").splitlines() if file.exists() else []
        return [line for line in lines if line.startswith(prefixes)]

    def runs(self):
        """Runs that carried this turn's request, answered with an error or not."""
        return len(self.lines("run error", "run answered", "run reads ", "run rebuilt ", "run command", "run resumed "))

    def rebuilt(self):
        return self.lines("run rebuilt ")


def install_reply_faults(server, standin):
    """Instrument the private host wrapper only. Leave the subject's build intact."""
    config = Path(server.env["OPENCODE_CONFIG_DIR"])
    wrapper = config / ("plugins/cursor/index.js" if server.major == 2 else "cursor-review.mjs")
    dist = server.tree / "dist"
    with wrapper.open("a", encoding="utf-8") as script:
        script.write(
            f'import {{ sessionManager }} from {json.dumps((dist / "session.js").as_uri())}\n'
            f'import {{ decodeMessage }} from {json.dumps((dist / "protocol/messages.js").as_uri())}\n'
            f'import {{ failReply }} from {json.dumps((SCRIPTS / "live-error-reply.mjs").as_uri())}\n'
            f'failReply(sessionManager, decodeMessage, {json.dumps(str(standin.root / "plan.json"))})\n'
        )


def allow_command(server):
    """The one command the lost Run asks for; live-read.py's config denies every shell."""
    server.lost = SHELL["Probe"](server.workspace, "lost")
    config = Path(server.env["OPENCODE_CONFIG_DIR"]) / "opencode.json"
    data = json.loads(config.read_text(encoding="utf-8"))
    allowed = {"*": "deny", server.lost.command: "allow"}
    data["permission"].update({"bash": allowed, "shell": allowed})
    config.write_text(json.dumps(data), encoding="utf-8")


class Turn:
    """One prompt, sent in the background so its Runs can be counted while the host works."""

    def __init__(self, server, standin, plan):
        self.server, self.standin, self.failure = server, standin, None
        self.start = standin.runs()
        self.session = server.new_session()
        standin.plan({**plan, "session": self.session})
        self.thread = threading.Thread(target=self.send, daemon=True)
        self.thread.start()

    def send(self):
        server, text = self.server, f"{MARKER}: hello"
        try:
            if server.major == 2:
                server.request("POST", f"/api/session/{self.session}/prompt", {"text": text})
                server.request("POST", f"/api/experimental/session/{self.session}/wait", {}, timeout=TURN_TIMEOUT)
            else:
                provider, model = server.model.split("/", 1)
                server.request("POST", f"/session/{self.session}/message", {
                    "model": {"providerID": provider, "modelID": model}, "parts": [{"type": "text", "text": text}],
                }, timeout=TURN_TIMEOUT)
        except Exception as error:  # The waiting thread reports it.
            self.failure = error

    def runs(self):
        return self.standin.runs() - self.start

    def stop(self):
        """End a turn the host is still sending, so its Runs stay out of the next count."""
        if not self.thread.is_alive():
            return
        route = f"/api/session/{self.session}/interrupt" if self.server.major == 2 else f"/session/{self.session}/abort"
        self.server.request("POST", route, {})
        self.thread.join(timeout=15)
        require(not self.thread.is_alive(), "The host did not stop the turn")

    def settle(self, limit):
        """Wait for the turn to end. More Runs than the limit fail it at once."""
        def ended():
            found = self.runs()
            require(found <= limit, f"Cursor received {found} Runs for one turn, not {limit}")
            return not self.thread.is_alive()
        wait_for(ended, TURN_TIMEOUT, "The turn did not end")
        ended()
        if self.failure is not None:
            raise self.failure
        answers = [entry(self.server.major, message) for message in self.server.messages(self.session)]
        answers = [answer for answer in answers if answer["kind"] == "assistant"]
        require(answers, "The turn left no assistant message")
        return answers


@contextlib.contextmanager
def one_turn(server, standin, plan):
    turn = Turn(server, standin, plan)
    try:
        yield turn
    finally:
        turn.stop()


def shown(major, error):
    return error.get("message") if major == 2 else (error.get("data") or {}).get("message")


def final_error(server, standin, plan, runs, message, kind):
    with one_turn(server, standin, plan) as turn:
        answer = turn.settle(runs)[-1]
        require(turn.runs() == runs, f"Cursor received {turn.runs()} Runs for one turn, not {runs}")
    error = answer["error"]
    require(isinstance(error, dict), "The turn ended without an error")
    text = shown(server.major, error) or ""
    require(message in text.replace("\u2060", ""), f"The host shows {text!r} instead of Cursor's message")
    if server.major == 2:
        require(error.get("type") == kind, f"The host classified the error as {error.get('type')}, not {kind}")
    else:
        require(error.get("name") == "APIError", f"The host recorded {error.get('name')} instead of APIError")
    if plan.get("text"):
        require(PARTIAL in answer["text"], "The text shown before the error is gone")


def check_host_retry(trace, session):
    # A provider-internal reopen also produces two Runs and a successful
    # answer. A new host call starts its own pump at attempt zero.
    prefix = f"hostSessionId={session} "
    events = [line for line in trace.splitlines() if prefix in line and "recovery: " in line]
    failures = [line for line in events if "recovery: interrupted " in line]
    finishes = [line for line in events if "recovery: pump-complete " in line]
    require(len(failures) == 1 and " barrier=output-only " in failures[0],
            "The failed Run did not deliver output before the interruption")
    require(len(finishes) == 1 and events.index(failures[0]) < events.index(finishes[0])
            and " attempt=0 " in finishes[0]
            and not any("recovery: reopened " in line for line in events),
            "The second Run was not a fresh host call")


def transient_error(server, standin):
    start = server.trace_size()
    with one_turn(server, standin, {"error": DROPPED, "text": PARTIAL, "times": 1}) as turn:
        answers = turn.settle(2)
        require(turn.runs() == 2, f"The host did not send the turn again: {turn.runs()} Runs")
    check_host_retry(server.trace_since(start), turn.session)
    require(not answers[-1]["error"] and "ok" in answers[-1]["text"], "The turn sent again did not finish")


def check_history_rebuild(trace, session, spills=0):
    checked, reopened = None, False
    for line in trace.splitlines():
        event = line.partition("recovery: ")[2].split()
        if not event or event[0] not in ("history-check", "reopened"):
            continue
        fields = dict(pair.split("=", 1) for pair in event[1:] if "=" in pair)
        if fields.get("hostSessionId") != session:
            continue
        require(not reopened and fields.get("reason") == "completed-tool-results",
                "Unexpected recovery after the cut or a different recovery reason")
        current = fields.get("sessionId")
        if event[0] == "history-check":
            # Checked at the retry decision and again on reopening.
            require(current and checked in (None, current) and fields.get("execs") == "1"
                    and fields.get("results") == "1" and fields.get("pending") == "0"
                    and fields.get("spillWrites", "0") == str(spills),
                    "History did not cover the cut Run's single completed read")
            checked = current
        else:
            require(checked and fields.get("previousSessionId") == checked and current and current != checked
                    and fields.get("kind") == "rebase", "The provider reopened a different Run")
            reopened = True
    require(reopened, "The provider did not reopen the Run from host history")


def cut_after_read(server, standin, spill=False):
    """Cursor writes text, reads one file, may store its output, and closes the Run without a checkpoint."""
    file = server.workspace / ("spill.txt" if spill else "cut.txt")
    fixture = "cut fixture " + os.urandom(8).hex()
    file.write_text(fixture + "\n", encoding="utf-8")
    reads = len(standin.results())
    start, before, stored = server.trace_size(), len(standin.rebuilt()), len(standin.lines("spill "))
    with one_turn(server, standin,
                  {"text": PARTIAL, "reads": [str(file)], "cutAfterReads": True, "spill": spill}) as turn:
        answers = turn.settle(2)
        runs = turn.runs()
    if runs == 2:
        check_history_rebuild(server.trace_since(start), turn.session, int(spill))
    require(runs == 2, f"The provider did not rebuild the cut Run: {runs} Runs, "
            f"error {shown(server.major, answers[-1]['error'] or {})!r}")
    delivered = standin.results()[reads:]
    require(len(delivered) == 1 and delivered[0]["path"] == str(file) and delivered[0]["ok"]
            and (delivered[0]["content"] or "").strip() == fixture, "Cursor did not receive the expected read result")
    require(standin.rebuilt()[before:] == ["run rebuilt results=true"],
            "The rebuilt history must hold the request, partial answer and read result once in order")
    require(standin.lines("spill ")[stored:] == ["spill ok=true"] * spill, "The provider did not store the spilled output")
    require(not answers[-1]["error"] and "ok" in answers[-1]["text"], "The rebuilt turn did not finish")
    require(any(PARTIAL in answer["text"] for answer in answers), "The text shown before the cut is gone")


def lost_run(server, standin):
    """The Run drops while the host runs a command, and the user writes again before it ends."""
    probe = server.lost
    dropped, before, resumed = (len(standin.lines(prefix)) for prefix in ("dropped", "run rebuilt ", "run resumed "))
    start = server.trace_size()
    plan = {"command": probe.command, "started": str(probe.started), "expected": [MARKER, probe.marker],
            "followUp": FOLLOW_UP}
    with one_turn(server, standin, plan) as turn:
        try:
            wait_for(lambda: len(standin.lines("dropped")) > dropped, TURN_TIMEOUT, "The host did not start the command")
            wait_for(lambda: any("sessionManager.close: reason=remote-" in line and "pendingCount=1 " in line
                                 for line in server.trace_since(start).splitlines()),
                     15, "The provider did not lose the Run while the command ran")
            text = f"{MARKER}: {FOLLOW_UP}"
            if server.major == 2:
                server.request("POST", f"/api/session/{turn.session}/prompt", {"text": text})
            else:
                provider, model = server.model.split("/", 1)
                server.request("POST", f"/session/{turn.session}/prompt_async", {
                    "model": {"providerID": provider, "modelID": model}, "parts": [{"type": "text", "text": text}]})
                wait_for(lambda: FOLLOW_UP in json.dumps(server.messages(turn.session)), 15, "The host lost the second message")
        finally:
            probe.release.touch()
        answers = turn.settle(2)
        runs = turn.runs()
    check_lost_run(runs, standin.rebuilt()[before:], answers, server.lost.finished.exists())
    server.ask(turn.session, f"{MARKER}: once more")
    require(standin.lines("run resumed ")[resumed:] == ["run resumed checkpoint=true"],
            "The turn after the rebuild did not resume its checkpoint")


def check_lost_run(runs, rebuilt, answers, command_finished):
    require(runs == 2, f"Cursor received {runs} Runs, not 2")
    require(rebuilt == ["run rebuilt results=true request=true"],
            "The next Run must hold the command's result once in its history, and the second message")
    require(answers and not answers[-1]["error"] and "ok" in answers[-1]["text"], "The rebuilt turn did not finish")
    require(command_finished, "The host's command did not finish")


def scenarios(server, standin):
    cases = [(name, lambda case=case: final_error(server, standin, *case)) for name, *case in FINAL]
    cases.append(("TRANSIENT", lambda: transient_error(server, standin)))
    cases.append(("CUT_AFTER_READ", lambda: cut_after_read(server, standin)))
    cases.append(("CUT_AFTER_SPILL", lambda: cut_after_read(server, standin, spill=True)))
    cases.append(("LOST_RUN", lambda: lost_run(server, standin)))
    failed = False
    for index, (name, run) in enumerate(cases):
        label = f"LIVE_ERROR_{server.major}_{name}"
        try:
            run()
            print(f"{label}=passed", flush=True)
        except Failure as error:
            print(f"{label}=failed ({error})", flush=True)
            failed = True
        if index == 0:
            server.prove_plugin()
    require(not standin.refused(), "The host tried to reach another host through the stand-in's proxy")
    return failed


def main():
    tree = Path(os.environ.get("OPENCODE_CONFIG_ROOT") or SCRIPTS.parent).resolve()
    failed = False
    for major, name in ((1, "opencode1"), (2, "opencode")):
        started = time.monotonic()
        try:
            binary = shutil.which(name)
            require(binary, f"OpenCode {major}.x binary is unavailable")
            scratch = os.environ.get("OPENCODE_REVIEW_SHELL_TMP") or "/tmp"
            with tempfile.TemporaryDirectory(prefix="", dir=scratch) as directory:
                # A short root: the 2.x process daemon puts a Unix socket under it.
                root = Path(directory).resolve()
                standin = Standin(tree, root)
                try:
                    standin.plan(FINAL[0][1])
                    server = READ["Server"](major, binary, tree, root, standin)
                    try:
                        install_reply_faults(server, standin)
                        allow_command(server)
                        server.start()
                        failed = scenarios(server, standin) or failed
                    finally:
                        server.cleanup()
                finally:
                    standin.stop()
        except Failure as error:
            print(f"LIVE_ERROR_{major}=failed ({error}) seconds={time.monotonic() - started:.0f}", flush=True)
            failed = True
        except (OSError, ValueError, KeyError, TypeError, IndexError,
                http.client.HTTPException, subprocess.SubprocessError) as error:
            print(f"LIVE_ERROR_{major}=failed ({type(error).__name__})", flush=True)
            failed = True
    print(f"LIVE_ERROR={'failed' if failed else 'passed'}", flush=True)
    return int(failed)


if __name__ == "__main__":
    for forwarded in (signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(forwarded, SHELL["interrupted"])
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("LIVE_ERROR=interrupted", flush=True)
        raise SystemExit(130) from None
