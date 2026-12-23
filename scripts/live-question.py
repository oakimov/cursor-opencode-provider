#!/usr/bin/env python3
"""Ask for a choice through each OpenCode major's native question flow and
check that the explanation before it is visible text, traced to its wire block."""

import base64
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import shlex
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


SCRIPTS = Path(__file__).resolve().parent
FIXTURES = SCRIPTS.parent / "eval" / "narration"
SHELL = runpy.run_path(str(SCRIPTS / "live-shell.py"))
PROMPT = ("get_setting() in loader.py re-reads settings.json on every call. I'd like to cache it. "
          "Have a look and ask me which way I want it done before you change anything.")
DEFAULT_MODEL = "cursor/claude-opus-5-5"
DEFAULT_VARIANT = "High"
EDIT_TOOLS = ("edit", "write", "apply_patch", "patch", "multiedit")
WIRE_KINDS = ("marked", "unmarked", "negative", "text", "question")
SOURCES = {"marked": "marked", "unmarked": "fallback", "text": "text-control"}
RESULTS = ("marked", "fallback", "text-control", "failed", "inconclusive")
# A shorter block, such as "Done.", can also occur by chance in a longer part.
MIN_TRACKED = 24
DAEMON_API = "/api/experimental/persistent-pty"
BOOT_TIMEOUT = 35
TURN_TIMEOUT = 180


# The shared transcript reader catches this type.
Failure = SHELL["Failure"]


def require(condition, message):
    if not condition:
        raise Failure(message)


def wait_for(check, seconds, message):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.5)
    raise Failure(message)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


# Same normalization as digest() in scripts/narration-eval.mjs.
def normalized(text):
    return re.sub(r"[\t\n\v\f\r ]+", " ", text).strip(" ")


def digest(text):
    return hashlib.sha256(normalized(text).encode()).hexdigest()[:16]


def contains(text, value, size):
    """True if the normalized text holds the block with this digest and length, also when the
    host joined it to its neighbours."""
    flat = normalized(text)
    return any(hashlib.sha256(flat[i:i + size].encode()).hexdigest()[:16] == value
               for i in range(len(flat) - size + 1))


FORWARDED = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)


@contextlib.contextmanager
def defer_interrupts():
    """Finish taking or releasing ownership before acting on cancellation."""
    pending = False

    def remember(_signum, _frame):
        nonlocal pending
        pending = True

    previous = {sig: signal.signal(sig, remember) for sig in FORWARDED}
    try:
        yield
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
    if pending:
        raise KeyboardInterrupt


def host_version(binary, env):
    """The host's own --version line for the private log, or unknown."""
    try:
        result = subprocess.run([binary, "--version"], env=env, stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    lines = [line.strip() for line in result.stdout.splitlines() if line.strip()]
    return lines[0] if result.returncode == 0 and lines else "unknown"


class Server:
    def __init__(self, major, binary, tree, root, key, model, variant):
        self.major = major
        self.binary = binary
        self.tree = tree
        self.root = root
        self.model = model
        self.variant = variant
        self.process = None
        self.sessions = []
        self.base = ""
        self.password = secrets.token_urlsafe(24)
        self.workspace = root / "work"
        shutil.copytree(FIXTURES, self.workspace)
        self.evidence = root / "wire"
        self.evidence.touch()
        home = root / "home"
        home.mkdir()
        self.env = {
            "HOME": str(home), "PATH": os.environ["PATH"], "LANG": "C",
            "SHELL": shutil.which("bash") or "/bin/bash",
            "OPENCODE_CONFIG_ROOT": str(tree), "OPENCODE_REVIEW_HOME": str(root),
            "OPENCODE_DISABLE_PROJECT_CONFIG": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1",
            "OPENCODE_DISABLE_AUTOUPDATE": "1", "OPENCODE_DISABLE_LSP_DOWNLOAD": "1",
        }
        subprocess.run(["bash", str(SCRIPTS / "configure-opencode.sh")], env=self.env,
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        env_name = "env-opencode1" if major == 1 else "env"
        for line in (root / env_name).read_text(encoding="utf-8").splitlines():
            name, value = line.removeprefix("export ").split("=", 1)
            self.env[name] = shlex.split(value)[0]
        self.env["CURSOR_API_KEY"] = key
        if major == 2:
            self.env["OPENCODE_PTY_SOCKET_DIR"] = str(root)
        else:
            self.env["OPENCODE_SERVER_PASSWORD"] = self.password
            self.env["OPENCODE_AUTH_CONTENT"] = json.dumps({
                "cursor": {"type": "api", "key": key, "metadata": {"apiKey": key}},
            })
        config = Path(self.env["OPENCODE_CONFIG_DIR"]) / "opencode.json"
        data = json.loads(config.read_text(encoding="utf-8"))
        # Look, ask, then edit inside the workspace. No shell, web or subagents.
        data["permission"] = {"*": "deny", **{name: "allow" for name in (
            "read", "glob", "grep", "list", "question", "edit")}}
        config.write_text(json.dumps(data), encoding="utf-8")
        node = shutil.which("node")
        require(node, "node is required to install the wire observer")
        subprocess.run([node, str(SCRIPTS / "narration-eval.mjs"), "instrument-question", self.env["OPENCODE_CONFIG_DIR"],
                        str(major), str(tree), str(self.evidence)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)

    def request(self, method, route, data=None, timeout=10):
        require(route.startswith("/") and not route.startswith("//"), "Invalid review API route")
        credential = base64.b64encode(f"opencode:{self.password}".encode()).decode()
        request = urllib.request.Request(
            self.base + route, method=method,
            headers={"Authorization": f"Basic {credential}", "Content-Type": "application/json"},
            data=None if data is None else json.dumps(data).encode(),
        )
        try:
            with HTTP.open(request, timeout=timeout) as response:
                body = response.read()
        except urllib.error.HTTPError as error:
            error.close()
            raise Failure(f"Native API returned HTTP {error.code} for {method}") from None
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            operation = re.sub(r"/(?:ses|que|frm)_[^/?]+", "/<id>", route).split("?", 1)[0]
            raise Failure(f"Native API did not answer {method} {operation}") from None
        return json.loads(body) if body else None

    def start(self):
        self.stdout = self.root / "server.out"
        self.stderr = self.root / "server.err"
        port = 0
        if self.major == 1:
            # Classic treats --port 0 as a request to try its default port first.
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
        command = [self.binary, "serve", "--hostname", "127.0.0.1", "--port", str(port), "--print-logs"]
        if self.major == 2:
            command.append("--service")
        with self.stdout.open("wb") as output, self.stderr.open("wb") as errors, defer_interrupts():
            self.process = subprocess.Popen(command, cwd=self.workspace, env=self.env, stdin=subprocess.DEVNULL,
                                            stdout=output, stderr=errors, start_new_session=True)

        def listen():
            require(self.process.poll() is None, "OpenCode exited during server startup")
            output = self.stdout.read_text(encoding="utf-8", errors="replace")
            return re.search(r"server listening on http://127\.0\.0\.1:(\d+)", output)

        match = wait_for(listen, BOOT_TIMEOUT, "OpenCode did not start listening")
        self.base = f"http://127.0.0.1:{match[1]}"
        if self.major == 2:
            # The poll returns where the password is, so the shared wait_for never carries the secret.
            def registered(file):
                with contextlib.suppress(OSError, ValueError):
                    registration = json.loads(file.read_text(encoding="utf-8"))
                    if str(registration.get("url", "")).rstrip("/") == self.base:
                        return registration
                return None

            def registration_file():
                return next((file for file in Path(self.env["XDG_STATE_HOME"]).rglob("service*.json")
                             if (registered(file) or {}).get("password")), None)

            found = wait_for(registration_file, BOOT_TIMEOUT, "Managed service registration missing")
            self.password = (registered(found) or {}).get("password")
            require(self.password, "Managed service registration missing")

    def prove_plugin(self):
        plugin = self.env["CURSOR_REVIEW_PLUGIN_PATH"]
        marker = f"CURSOR_REVIEW_PLUGIN={plugin} version={self.env['CURSOR_REVIEW_PLUGIN_VERSION']}"
        init = f"CURSOR_REVIEW_PLUGIN_INIT count=1 path={plugin}"
        logs = [file.read_text(encoding="utf-8", errors="replace") for file in (self.stdout, self.stderr)]
        # OpenCode can echo the same diagnostic on both streams. A different
        # path or count on either stream is a separate initialization.
        def once(prefix, expected):
            return any(expected in log for log in logs) and all(
                log.count(prefix) == len(re.findall(re.escape(expected) + r"(?=\s|$)", log)) <= 1
                for log in logs)

        require(once("CURSOR_REVIEW_PLUGIN=", marker) and once("CURSOR_REVIEW_PLUGIN_INIT ", init),
                "Checkout's Cursor plugin did not initialize exactly once")
        if not getattr(self, "plugin_logged", False):
            self.plugin_logged = True
            print(f"OPENCODE_VERSION major={self.major} {host_version(self.binary, self.env)}", flush=True)
            print(f"PLUGIN_LOADED major={self.major} {marker} init=1", flush=True)

    def cleanup(self):
        if self.process is None:
            return
        try:
            if self.major == 2 and self.process.poll() is None and self.base:
                # The daemon can close the connection before its reply is complete.
                with contextlib.suppress(Failure, OSError, ValueError, http.client.HTTPException):
                    self.request("POST", f"{DAEMON_API}/shutdown", timeout=2)
        finally:
            self.stop_processes()

    def stop_processes(self):
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(self.process.pid, signal.SIGTERM)
        with contextlib.suppress(subprocess.TimeoutExpired):
            self.process.wait(timeout=2)
        # The leader can exit on TERM while other members of its group keep running.
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(self.process.pid, signal.SIGKILL)
        self.process.wait(timeout=2)

        # Wait for the group too. The 2.x daemon can be outside it, identified
        # by its private runtime directory. Zombies can no longer write.
        def remaining():
            table = subprocess.check_output(["ps", "-axww", "-o", "pid=,pgid=,stat=,command="],
                                            text=True, errors="replace", timeout=2)
            owned = []
            for line in table.splitlines():
                row = line.split(None, 3)
                if len(row) < 3 or not row[0].isdigit() or not row[1].isdigit() or row[2].startswith("Z"):
                    continue
                pid, pgid = int(row[0]), int(row[1])
                daemon = self.major == 2 and len(row) == 4 and f"--runtime-dir {self.root}/" in row[3]
                if pgid == self.process.pid or daemon:
                    owned.append(pid)
            return owned

        for sig in (signal.SIGTERM, signal.SIGKILL):
            processes = remaining()
            if not processes:
                return
            for pid in processes:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, sig)
            if sig == signal.SIGTERM:
                time.sleep(0.2)
        wait_for(lambda: not remaining(), 3, "Owned OpenCode processes survived cleanup")

    def create_session(self):
        provider, model = self.model.split("/", 1)
        if self.major == 2:
            ref = {"providerID": provider, "id": model, **({"variant": self.variant} if self.variant else {})}
            # A managed service's default session directory is not its working directory.
            return self.request("POST", "/api/session", {
                "title": "Narration before a question", "model": ref, "agent": "build",
                "location": {"directory": str(self.workspace)},
            })["data"]["id"]
        return self.request("POST", "/session", {"title": "Narration before a question"}, timeout=BOOT_TIMEOUT)["id"]

    def prompt(self, session):
        if self.major == 2:
            self.request("POST", f"/api/session/{session}/prompt", {"text": PROMPT})
            return
        provider, model = self.model.split("/", 1)
        self.request("POST", f"/session/{session}/prompt_async", {
            "model": {"providerID": provider, "modelID": model},
            **({"variant": self.variant} if self.variant else {}),
            "parts": [{"type": "text", "text": PROMPT}],
        }, timeout=BOOT_TIMEOUT)

    def messages(self, session):
        path = f"/session/{session}/message"
        if self.major == 2:
            return self.request("GET", "/api" + path + "?order=asc&limit=200")["data"]
        return self.request("GET", path)

    def pending(self, session):
        if self.major == 2:
            return self.request("GET", f"/api/session/{session}/form")["data"]
        return [request for request in self.request("GET", "/question") if request.get("sessionID") == session]

    def answer(self, session, request):
        """Pick the first option of every question. Returns the chosen labels."""
        if self.major == 1:
            labels = []
            for question in request.get("questions", []):
                options = question.get("options") or []
                require(options, "A question offered no options")
                labels.append([options[0]["label"]])
            require(labels, "The question request held no questions")
            self.request("POST", f"/question/{request['id']}/reply", {"answers": labels})
            return labels
        labels, answer = [], {}
        for field in request.get("fields", []):
            options = field.get("options") or []
            if not options:
                require(not field.get("required"), "A required form field offered no options")
                continue
            first = options[0]
            answer[field["key"]] = [first["value"]] if field.get("type") == "multiselect" else first["value"]
            labels.append([first["label"]])
        require(labels, "The form offered no options")
        self.request("POST", f"/api/session/{session}/form/{request['id']}/reply", {"answer": answer})
        return labels


def finished_after(major, messages, start):
    """True once the turn ends after messages[start]. A failed turn raises."""
    for message in messages[start + 1:]:
        if major == 2:
            if message.get("type") == "idle":
                require(message.get("outcome") == "succeeded", "The turn ended without success")
                return True
            continue
        info = message.get("info", {})
        if info.get("role") != "assistant":
            continue
        require(not info.get("error"), "The turn ended with a host error")
        if info.get("finish") == "stop":
            return True
    return False


def host_parts(major, messages):
    """Assistant text, reasoning and tool parts in host order, with the message index."""
    parts = []
    for index, message in enumerate(messages):
        if major == 2:
            if message.get("type") != "assistant":
                continue
            items, name = message.get("content") or [], "name"
        else:
            if message.get("info", {}).get("role") != "assistant":
                continue
            items, name = message.get("parts") or [], "tool"
        for item in items:
            kind = item.get("type")
            if kind in ("text", "reasoning") and not item.get("synthetic") and not item.get("ignored"):
                parts.append({"kind": kind, "text": item.get("text") or "", "message": index})
            elif kind == "tool":
                state = item.get("state") or {}
                parts.append({"kind": "tool", "tool": item.get(name), "status": state.get("status"),
                              "answers": (state.get("metadata") or {}).get("answers"), "message": index})
    return parts


def read_wire(path):
    """(kind, value, size) per observed block: its digest and normalized length, or a question's path."""
    entries = []
    for line in path.read_text(encoding="utf-8").splitlines():
        kind, _, rest = line.partition(" ")
        if kind == "question" and rest in ("ask", "tool"):
            entries.append((kind, rest, None))
        elif kind in WIRE_KINDS and kind != "question" and re.fullmatch(r"[0-9a-f]{16} \d+", rest):
            value, size = rest.split(" ")
            entries.append((kind, value, int(size)))
        else:
            entries.append(("invalid", None, None))
    return entries


def explanations(parts, asked):
    start = asked
    while start > 0 and parts[start - 1]["kind"] != "tool":
        start -= 1
    return [normalized(part["text"]) for part in parts[start:asked]
            if part["kind"] == "text" and normalized(part["text"])]


def grade(parts, wire, labels, untouched, changed, pending):
    """(result, reason) for one run. Reasoning parts count as hidden."""
    questions = [index for index, part in enumerate(parts) if part["kind"] == "tool" and part["tool"] == "question"]
    if not questions:
        return "failed", "no-question"
    asked = questions[0]
    question = parts[asked]
    if question["status"] != "completed":
        return "failed", "question-failed"
    if question["answers"] != labels:
        return "failed", "answer-not-delivered"
    edits = [index for index, part in enumerate(parts) if part["kind"] == "tool" and part["tool"] in EDIT_TOOLS]
    # An edit in the question's own step runs while the question waits.
    step = question.get("message")
    if any(part["kind"] == "tool" and part["tool"] in EDIT_TOOLS for part in pending):
        return "failed", "edited-before-answer"
    if not untouched or any(index < asked or (step is not None and parts[index].get("message") == step)
                            for index in edits):
        return "failed", "edited-before-answer"
    if not changed or not any(parts[index]["status"] == "completed" for index in edits if index > asked):
        return "failed", "not-implemented"
    shown = explanations(parts, asked)
    queries = [index for index, (kind, *_) in enumerate(wire) if kind == "question"]
    if not queries or any(kind == "invalid" for kind, *_ in wire):
        return "inconclusive", "wire-unreadable"

    def found(kind, where):
        texts = {part["text"] for part in parts + pending if part["kind"] == where}
        # A block of another Run, such as a title, is in no part of this session.
        return any(entry == kind and size >= MIN_TRACKED and any(contains(text, value, size) for text in texts)
                   for entry, value, size in wire)

    if found("marked", "reasoning"):
        return "failed", "hidden-marked"
    if found("negative", "text"):
        return "failed", "negative-shown"
    if len(shown) != 1:
        return "failed", "split-explanation" if shown else "no-explanation"
    note = shown[0]
    # A final transcript can backfill the explanation after the reply.
    waiting = next((i for i, part in enumerate(pending)
                    if part["kind"] == "tool" and part["tool"] == "question"), len(pending))
    if explanations(pending, waiting) != shown:
        return "failed", "not-visible-before-answer"
    for snapshot in (pending, parts):
        if sum(note in normalized(part["text"]) for part in snapshot if part["kind"] == "text") != 1:
            return "failed", "repeated"
        if any(note in normalized(part["text"]) for part in snapshot if part["kind"] == "reasoning"):
            return "failed", "also-in-reasoning"
    fingerprint = digest(note)
    sources = [(index, kind) for index, (kind, value, _) in enumerate(wire) if value == fingerprint]
    if len(sources) != 1:
        return "inconclusive", "wire-unmatched" if not sources else "wire-ambiguous"
    index, kind = sources[0]
    if wire[index][2] != len(note):
        return "inconclusive", "wire-unreadable"
    if index > queries[0]:
        return "failed", "after-question"
    if kind == "negative":
        return "failed", "negative-shown"
    return SOURCES[kind], "-"


def shape(parts):
    names = {"text": "T", "reasoning": "R"}
    return ",".join(names.get(part["kind"]) or str(part["tool"]) for part in parts) or "-"


def keep_run(server, keep, record):
    """Save what a run left, failed runs included. A transcript that cannot be read is left out."""
    keep.mkdir(mode=0o700, parents=True)
    session, transcript = record.pop("session", None), record.pop("transcript", None)
    if transcript is None and session:
        with contextlib.suppress(Failure, OSError, ValueError, KeyError, TypeError):
            transcript = server.messages(session)
    if transcript is not None:
        (keep / "messages.json").write_text(json.dumps(transcript, indent=1), encoding="utf-8")
    shutil.copy(server.evidence, keep / "wire")
    loader = server.workspace / "loader.py"
    if loader.is_file() and not loader.is_symlink():
        shutil.copy(loader, keep / "loader.py")
    (keep / "answers.json").write_text(json.dumps(record, indent=1), encoding="utf-8")


def run_once(server, keep):
    record = {}
    try:
        return question_turn(server, record)
    finally:
        if keep:
            keep_run(server, keep, record)


def question_turn(server, record):
    session = record["session"] = server.create_session()
    server.sessions = [("question", session)]
    original = (server.workspace / "loader.py").read_bytes()
    server.prompt(session)

    def asked():
        found = server.pending(session)
        if found:
            return found
        require(not finished_after(server.major, server.messages(session), -1),
                "The turn ended without a question")
        return None

    request = wait_for(asked, TURN_TIMEOUT, "No question within the turn deadline")[0]
    server.prove_plugin()
    pending = host_parts(server.major, server.messages(session))
    untouched = record["untouched"] = (server.workspace / "loader.py").read_bytes() == original
    labels = record["labels"] = server.answer(session, request)
    answered = {request["id"]}

    def settled():
        transcript = server.messages(session)
        questions = [part["message"] for part in host_parts(server.major, transcript)
                     if part["kind"] == "tool" and part["tool"] == "question"]
        # Later questions only need an answer so the turn can finish. The first one is graded.
        later = [found for found in server.pending(session) if found["id"] not in answered]
        for found in later:
            server.answer(session, found)
            answered.add(found["id"])
        return transcript if questions and not later and finished_after(server.major, transcript, questions[0]) else None

    transcript = record["transcript"] = wait_for(settled, TURN_TIMEOUT, "The turn did not finish after the answer")
    # The answer can trigger another provider step. Check its setup too.
    server.prove_plugin()
    changed = record["changed"] = (server.workspace / "loader.py").read_bytes() != original
    parts = host_parts(server.major, transcript)
    wire = read_wire(server.evidence)
    result, reason = grade(parts, wire, labels, untouched, changed, pending)
    return result, reason, ",".join(value if kind == "question" else kind for kind, value, _ in wire) or "-", shape(parts)


@defer_interrupts()
def release(server, directory):
    # Do not release files while a writer may still be alive.
    if server is not None:
        server.cleanup()
    shutil.rmtree(directory)


def main():
    key = os.environ.get("CURSOR_API_KEY")
    if not key:
        print("NARRATION_QUESTION=skipped (no credential)")
        return 0
    tree = Path(os.environ.get("OPENCODE_CONFIG_ROOT") or SCRIPTS.parent).resolve()
    model = os.environ.get("OPENCODE_LIVE_MODEL") or DEFAULT_MODEL
    variant = os.environ.get("OPENCODE_LIVE_VARIANT") or (DEFAULT_VARIANT if model == DEFAULT_MODEL else "")
    if not re.fullmatch(r"cursor/[\w.-]+", model):
        print("NARRATION_QUESTION=failed (select a Cursor model)", flush=True)
        return 1
    runs = os.environ.get("NARRATION_QUESTION_RUNS") or "1"
    if not re.fullmatch(r"[0-9]+", runs) or int(runs) < 1:
        print("NARRATION_QUESTION=failed (NARRATION_QUESTION_RUNS must be a positive integer)", flush=True)
        return 1
    out = os.environ.get("NARRATION_QUESTION_OUT")
    if out and Path(out).exists() and (not Path(out).is_dir() or any(Path(out).iterdir())):
        print("NARRATION_QUESTION=failed (NARRATION_QUESTION_OUT must be a new or empty directory)", flush=True)
        return 1
    # The 2.x process daemon puts a Unix socket under the run root.
    scratch = os.environ.get("OPENCODE_REVIEW_SHELL_TMP") or "/tmp"
    failed = False
    records = []
    for major, name in ((2, "opencode"), (1, "opencode1")):
        counts = dict.fromkeys(RESULTS, 0)
        binary = shutil.which(name)
        for run in range(1, int(runs) + 1):
            detail = ""
            try:
                require(binary, f"OpenCode {major}.x binary is unavailable")
                server = None
                directory = tempfile.mkdtemp(prefix="", dir=scratch)
                try:
                    server = Server(major, binary, tree, Path(directory).resolve(), key, model, variant)
                    server.start()
                    keep = Path(out) / f"opencode{major}-run{run}" if out else None
                    result, reason, wire, host = run_once(server, keep)
                    detail = f" wire={wire} host={host}"
                finally:
                    try:
                        # Also after a failed run: its calls were made.
                        if server is not None:
                            records.extend(SHELL["model_records"](server, "live-question", run, "turn"))
                    finally:
                        release(server, directory)
            except Failure as error:
                result, reason = "failed", str(error)
            except (OSError, ValueError, KeyError, TypeError, IndexError,
                    http.client.HTTPException, subprocess.SubprocessError) as error:
                # Requests and process logs can contain credentials.
                result, reason = "failed", type(error).__name__
            counts[result] += 1
            failed = failed or result in ("failed", "inconclusive")
            print(f"NARRATION_QUESTION_RUN major={major} run={run} result={result} reason={reason!r}{detail}",
                  flush=True)
        print(f"NARRATION_QUESTION_{major} model={model}{'#' + variant if variant else ''} runs={runs} "
              + " ".join(f"{result}={count}" for result, count in counts.items()), flush=True)
    for line in SHELL["MODEL_STATS"]["report_lines"](records):
        print(line, flush=True)
    print(f"NARRATION_QUESTION={'failed' if failed else 'passed'}", flush=True)
    return int(failed)


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    for forwarded in FORWARDED:
        signal.signal(forwarded, interrupted)
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("NARRATION_QUESTION=interrupted", flush=True)
        raise SystemExit(130) from None
