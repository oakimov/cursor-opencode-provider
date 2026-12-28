#!/usr/bin/env python3
"""Exercise Cursor background shells through the native OpenCode server APIs."""

import base64
import contextlib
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
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


SCRIPTS = Path(__file__).resolve().parent
JOB_API = "/api/experimental/job"
DAEMON_API = "/api/experimental/persistent-pty"
SHELL_API = "/api/shell"
BOOT_TIMEOUT = 35
TURN_TIMEOUT = 90
DEADLINE_MS = 2000
TIMEOUT_EXIT_CODE = 124
MODEL_STATS = runpy.run_path(str(SCRIPTS / "lib" / "model-stats.py"))
MODEL = os.environ.get("OPENCODE_LIVE_MODEL") or "cursor/composer-2.5"


class Failure(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Failure(message)


def wait_for(check, seconds, message):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.2)
    raise Failure(message)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


class Probe:
    """A fixed shell command that cannot finish until the harness releases it."""

    def __init__(self, workspace, name):
        self.started = workspace / f"{name}.started"
        self.release = workspace / f"{name}.release"
        self.finished = workspace / f"{name}.finished"
        self.marker = f"cursor-shell-proof-{secrets.token_hex(8)}"
        self.script = workspace / f"{name}.sh"
        self.command = "/bin/sh " + shlex.quote(str(self.script))
        self.script.write_text(
            "set -eu\n"
            # Keep the first PID and its side effects attributable to one
            # native job, even if the model resubmits after a cancellation.
            f"(set -C; printf '%s\\n' \"$$\" > {shlex.quote(str(self.started))}) 2>/dev/null || exit 99\n"
            # Poll faster than a summary can finish: the compaction scenario
            # releases this command while one is being written.
            "remaining=1200\n"
            f"while [ ! -f {shlex.quote(str(self.release))} ]; do\n"
            "  [ \"$remaining\" -gt 0 ] || exit 98\n"
            "  remaining=$((remaining - 1))\n"
            "  sleep 0.1\n"
            "done\n"
            f": > {shlex.quote(str(self.finished))}\n"
            f"printf '%s\\n' {shlex.quote(self.marker)}\n",
            encoding="utf-8",
        )


def prompt_text(probes):
    commands = "\n".join(probe.command for probe in probes)
    if len(probes) == 1:
        target = "start this exact command as an explicit background shell (block_until_ms: 0)"
    else:
        target = (f"start each of these {len(probes)} exact commands as its own explicit background shell "
                  "(block_until_ms: 0), one Shell call per command")
    return (
        f"Use Cursor's Shell tool to {target}. Do not use an MCP tool or modify a command. Do not wait, "
        "poll, or run another tool. End this turn immediately after the background handoff. "
        "If notified later, acknowledge the result without retrying a command.\n" + commands
    )


class DeadlineProbe:
    """A payload that records SIGTERM, ignores it and would outlive its leader."""

    def __init__(self, workspace):
        self.started = workspace / "deadline.started"
        self.terminated = workspace / "deadline.terminated"
        self.finished = workspace / "deadline.finished"
        self.script = workspace / "deadline.sh"
        self.command = "/bin/sh " + shlex.quote(str(self.script))
        self.script.write_text(
            f"trap ': > {shlex.quote(str(self.terminated))}' TERM\n"
            f"printf '%s\\n' \"$$\" > {shlex.quote(str(self.started))}\n"
            "remaining=300\n"
            "while [ \"$remaining\" -gt 0 ]; do\n"
            "  remaining=$((remaining - 1))\n"
            "  sleep 0.1\n"
            "done\n"
            f": > {shlex.quote(str(self.finished))}\n",
            encoding="utf-8",
        )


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
    def __init__(self, major, binary, tree, root, key, model):
        self.major = major
        self.binary = binary
        self.root = root
        self.model = model
        self.process = None
        self.launches = []
        self.base = ""
        self.password = secrets.token_urlsafe(24)
        self.workspace = root / "work"
        self.workspace.mkdir(parents=True)
        self.probes = {name: Probe(self.workspace, name) for name in (
            *(["stop"] if major == 2 else []), "restart", "first", "second", "compaction")}
        self.deadline = DeadlineProbe(self.workspace)
        self.tree = tree
        self.sessions = []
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
        self.trace = root / "provider.log"
        self.env["CURSOR_PROVIDER_DEBUG"] = "1"
        self.env["CURSOR_PROVIDER_DEBUG_FILE"] = str(self.trace)
        if major == 2:
            self.env["OPENCODE_PTY_SOCKET_DIR"] = str(root)
        else:
            self.env["OPENCODE_SERVER_PASSWORD"] = self.password
            self.env["OPENCODE_AUTH_CONTENT"] = json.dumps({
                "cursor": {"type": "api", "key": key, "metadata": {"apiKey": key}},
            })
        config = Path(self.env["OPENCODE_CONFIG_DIR"]) / "opencode.json"
        data = json.loads(config.read_text(encoding="utf-8"))
        allowed = {"*": "deny", **{probe.command: "allow" for probe in self.probes.values()}}
        # Deny other model tool requests, including reads and edits.
        data["permission"] = {"*": "deny", "bash": allowed, "shell": allowed}
        config.write_text(json.dumps(data), encoding="utf-8")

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
            operation = re.sub(r"/(?:ses|sh)_[^/?]+", "/<id>", route).split("?", 1)[0]
            raise Failure(f"Native API did not answer {method} {operation}") from None
        return json.loads(body) if body else None

    def start(self, handoff=None):
        generation = len(self.launches) + 1
        self.stdout = self.root / f"server-{generation}.out"
        self.stderr = self.root / f"server-{generation}.err"
        self.base = ""
        port = 0
        if self.major == 1:
            # Classic treats --port 0 as a request to try its default port first.
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
        command = [self.binary, "serve", "--hostname", "127.0.0.1", "--port", str(port), "--print-logs"]
        if self.major == 2:
            command.append("--service")
        env = self.env.copy()
        if handoff:
            env["OPENCODE_PTY_HANDOFF"] = json.dumps(handoff)
        with self.stdout.open("wb") as output, self.stderr.open("wb") as errors:
            self.process = subprocess.Popen(command, cwd=self.workspace, env=env, stdin=subprocess.DEVNULL,
                                            stdout=output, stderr=errors, start_new_session=True)
        self.launches.append(self.process)

        def listen():
            require(self.process.poll() is None, "OpenCode exited during server startup")
            output = self.stdout.read_text(encoding="utf-8", errors="replace")
            return re.search(r"server listening on http://127\.0\.0\.1:(\d+)", output)

        match = wait_for(listen, BOOT_TIMEOUT, "OpenCode did not start listening")
        self.base = f"http://127.0.0.1:{match[1]}"
        if self.major == 2:
            def registered_password():
                for file in Path(env["XDG_STATE_HOME"]).rglob("service*.json"):
                    with contextlib.suppress(OSError, ValueError):
                        registration = json.loads(file.read_text(encoding="utf-8"))
                        if str(registration.get("url", "")).rstrip("/") == self.base:
                            return registration.get("password")
                return None
            self.password = wait_for(registered_password, BOOT_TIMEOUT, "Managed service registration missing")

    def prove_plugin(self):
        plugin = self.env["CURSOR_REVIEW_PLUGIN_PATH"]
        marker = f"CURSOR_REVIEW_PLUGIN={plugin} version={self.env['CURSOR_REVIEW_PLUGIN_VERSION']}"
        init = f"CURSOR_REVIEW_PLUGIN_INIT count=1 path={plugin}"
        logs = [file.read_text(encoding="utf-8", errors="replace") for file in (self.stdout, self.stderr)]
        # OpenCode can repeat diagnostics on the other stream.
        require(max(log.count(marker) for log in logs) == 1
                and max(log.count(init) for log in logs) == 1
                and max(log.count("CURSOR_REVIEW_PLUGIN_INIT ") for log in logs) == 1,
                "Archived Cursor plugin did not initialize exactly once")
        # The private log records which plugin was proven, once per major, as
        # live-test.sh and live-compaction.sh do.
        if not getattr(self, "plugin_logged", False):
            self.plugin_logged = True
            print(f"OPENCODE_VERSION major={self.major} {host_version(self.binary, self.env)}", flush=True)
            print(f"PLUGIN_LOADED major={self.major} {marker} init=1", flush=True)

    def stop(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                raise Failure("OpenCode did not shut down gracefully") from None

    def cleanup(self):
        if self.major == 2 and self.process and self.process.poll() is None and self.base:
            with contextlib.suppress(Failure, OSError):
                self.request("POST", f"{DAEMON_API}/shutdown", timeout=3)
        for process in reversed(self.launches):
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGTERM)
        # The process daemon and the classic supervisor can outlive a server
        # group. The unique fixture paths identify only this run's descendants.
        def detached():
            table = subprocess.check_output(["ps", "-axww", "-o", "pid=,command="], text=True, timeout=5)
            markers = [f"--runtime-dir {self.root}/",
                       *(str(probe.script) for probe in (*self.probes.values(), self.deadline))]
            owned = []
            for line in table.splitlines():
                parts = line.split(None, 1)
                if len(parts) == 2 and any(marker in parts[1] for marker in markers):
                    owned.append(int(parts[0]))
            return owned

        for sig in (signal.SIGTERM, signal.SIGKILL):
            for pid in detached():
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, sig)
            if sig == signal.SIGTERM:
                time.sleep(0.2)
        for process in reversed(self.launches):
            if process.poll() is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        wait_for(lambda: not detached(), 5, "Owned shell processes survived cleanup")

    def create_session(self, scenario, title):
        provider, model = self.model.split("/", 1)
        if self.major == 2:
            session = self.request("POST", "/api/session", {
                "title": title, "model": {"providerID": provider, "id": model}, "agent": "build",
            })["data"]["id"]
        else:
            session = self.request("POST", "/session", {"title": title}, timeout=BOOT_TIMEOUT)["id"]
        self.sessions.append((scenario, session))
        return session

    def trace_size(self):
        return self.trace.stat().st_size if self.trace.exists() else 0

    def trace_since(self, start):
        if not self.trace.exists():
            return ""
        with self.trace.open("rb") as trace:
            trace.seek(start)
            return trace.read().decode("utf-8", errors="replace")

    def prompt(self, session, *probes):
        trace_start = self.trace_size()
        text = prompt_text(probes)
        if self.major == 2:
            self.request("POST", f"/api/session/{session}/prompt", {"text": text})
        else:
            provider, model = self.model.split("/", 1)
            self.request("POST", f"/session/{session}/prompt_async", {
                "model": {"providerID": provider, "modelID": model},
                "parts": [{"type": "text", "text": text}],
            }, timeout=BOOT_TIMEOUT)
        wait_for(lambda: all(probe.started.exists() for probe in probes), TURN_TIMEOUT,
                 "Cursor did not start the exact background probe")
        self.prove_plugin()
        # The payload starts before its spawn result is written to the trace.
        wait_for(lambda: self.trace_since(trace_start).count("resultField=background_shell_spawn_result") >= len(probes),
                 15, "Cursor did not use its explicit background-shell exec")

    def compact(self, session):
        if self.major == 2:
            self.request("POST", f"/api/session/{session}/compact", {})
            return
        provider, model = self.model.split("/", 1)
        self.request("POST", f"/session/{session}/summarize", {"providerID": provider, "modelID": model},
                     timeout=TURN_TIMEOUT)

    def messages(self, session):
        path = f"/session/{session}/message"
        if self.major == 2:
            return self.request("GET", "/api" + path + "?order=asc&limit=200")["data"]
        return self.request("GET", path)

    def jobs(self, session):
        query = urllib.parse.urlencode({"sessionID": session, "kind": "shell"})
        return self.request("GET", f"{JOB_API}?{query}")["data"]


def notices(major, messages, probe):
    result = []
    for index, message in enumerate(messages):
        if major == 2:
            texts = [message.get("text", "")] if message.get("type") == "synthetic" else []
        else:
            texts = [part.get("text", "") for part in message.get("parts", [])
                     if part.get("type") == "text" and part.get("synthetic") is True]
        for text in texts:
            if (text.startswith('<background-result kind="shell" ') and probe.marker in text
                    and 'state="completed"' in text.splitlines()[0]):
                result.append((index, text))
    return result


def turn_finished(major, message):
    if major == 2:
        return message.get("type") == "idle" and message.get("outcome") == "succeeded"
    info = message.get("info", {})
    return (info.get("role") == "assistant" and info.get("finish") == "stop" and not info.get("error")
            and not info.get("summary"))


def is_compaction(major, message):
    if major == 2:
        return message.get("type") == "compaction"
    info = message.get("info", {})
    return info.get("role") == "assistant" and info.get("summary") is True


def compaction_error_text(major, message):
    if major == 2:
        error = message.get("error")
        if error is None:
            return f"status={message.get('status')}"
    else:
        error = message.get("info", {}).get("error")
    if isinstance(error, dict):
        nested = error.get("data") if isinstance(error.get("data"), dict) else {}
        return error.get("message") or nested.get("message") or error.get("name") or json.dumps(error, sort_keys=True)
    return str(error) if error else "no error text"


def compaction_finished(major, message):
    if not is_compaction(major, message):
        return False
    if major == 2:
        require(message.get("status") != "failed",
                "Compaction failed while a background shell was finishing: " + compaction_error_text(major, message))
        return message.get("status") == "completed"
    info = message["info"]
    require(not info.get("error"),
            "Compaction failed while a background shell was finishing: " + compaction_error_text(major, message))
    return info.get("finish") == "stop"


def redact_text(server, text):
    secrets = [os.environ.get("CURSOR_API_KEY")]
    if server is not None:
        secrets.extend([
            getattr(server, "password", None),
            (getattr(server, "env", None) or {}).get("CURSOR_API_KEY"),
            (getattr(server, "env", None) or {}).get("OPENCODE_AUTH_CONTENT"),
            (getattr(server, "env", None) or {}).get("OPENCODE_SERVER_PASSWORD"),
        ])
    for secret in secrets:
        if secret:
            text = text.replace(str(secret), "<redacted>")
    return text


def clip_text(text, limit=400):
    text = str(text).replace("\r", "")
    return text if len(text) <= limit else text[:limit] + "…"


def message_summary(major, message):
    if major == 2:
        bits = [f"type={message.get('type')}"]
        for key in ("status", "outcome", "finish"):
            if message.get(key) is not None:
                bits.append(f"{key}={message.get(key)}")
        if message.get("error") is not None:
            error = message.get("error")
            bits.append("error=" + clip_text(error if isinstance(error, str) else json.dumps(error, sort_keys=True)))
        if message.get("text"):
            bits.append("text=" + clip_text(message.get("text")))
        return " ".join(bits)
    info = message.get("info") or {}
    bits = [f"role={info.get('role')}"]
    for key in ("finish", "summary"):
        if info.get(key) is not None:
            bits.append(f"{key}={info.get(key)}")
    if info.get("error") is not None:
        error = info.get("error")
        bits.append("error=" + clip_text(error if isinstance(error, str) else json.dumps(error, sort_keys=True)))
    texts = [part.get("text", "") for part in message.get("parts") or [] if part.get("type") == "text" and part.get("text")]
    if texts:
        bits.append("text=" + clip_text(" | ".join(texts)))
    return " ".join(bits)


def failure_evidence(server, error=None):
    """Keep the process tree, probe state, summary trace and transcript of a failed live shell run."""
    lines = ["LIVE_SHELL_EVIDENCE"]
    if error is not None:
        lines.append(f"error={error}")
    try:
        # BSD ps on macOS rejects procps width syntax and the `cmd` alias.
        table = subprocess.check_output(["ps", "-axww", "-o", "pid,ppid,pgid,stat,wchan,command"], text=True, timeout=5)
        lines.append("process-tree:")
        lines.extend(table.splitlines())
    except (OSError, subprocess.SubprocessError) as caught:
        lines.append(f"process-tree unavailable ({type(caught).__name__})")
    if server is None:
        return redact_text(server, "\n".join(lines) + "\n")
    lines.append("probes:")
    for name, probe in (getattr(server, "probes", None) or {}).items():
        started = ""
        with contextlib.suppress(OSError):
            if probe.started.exists():
                started = probe.started.read_text(encoding="utf-8", errors="replace").strip()
        lines.append(
            f"  {name} started={probe.started.exists()} pid={started or '-'} "
            f"release={probe.release.exists()} finished={probe.finished.exists()}"
        )
    deadline = getattr(server, "deadline", None)
    if deadline is not None:
        lines.append(
            f"  deadline started={deadline.started.exists()} terminated={deadline.terminated.exists()} "
            f"finished={deadline.finished.exists()}"
        )
    trace = getattr(server, "trace", None)
    if trace is not None and Path(trace).exists():
        with contextlib.suppress(OSError):
            summarize = [line for line in Path(trace).read_text(encoding="utf-8", errors="replace").splitlines()
                         if "summarize:" in line]
            lines.append("summarize:")
            lines.extend(summarize[-40:] or ["  (none)"])
    for scenario, session in getattr(server, "sessions", []) or []:
        lines.append(f"transcript {scenario}:")
        try:
            messages = server.messages(session)
        except Exception as caught:
            lines.append(f"  unreadable ({type(caught).__name__})")
            continue
        for index, message in enumerate(messages[-40:]):
            lines.append(f"  {index}: {message_summary(server.major, message)}")
        for message in messages:
            if is_compaction(server.major, message):
                lines.append("compaction: " + message_summary(server.major, message))
    root = getattr(server, "root", None)
    if root is not None:
        for log in sorted(Path(root).glob("server-*.err")) + sorted(Path(root).glob("server-*.out")):
            try:
                tail = log.read_text(encoding="utf-8", errors="replace").splitlines()[-30:]
            except OSError:
                continue
            lines.append(f"{log.name}:")
            lines.extend(tail or ["  (empty)"])
    return redact_text(server, "\n".join(lines) + "\n")


def model_calls(major, messages):
    """Yield (role, step events) for each model call a session transcript holds."""
    role = "launch"
    for message in messages:
        if major == 2:
            kind = message.get("type")
            if kind == "synthetic" and message.get("text", "").startswith("<background-result "):
                role = "followup"
            if kind not in ("assistant", "compaction"):
                continue
            # A completed summary without tokens keeps its row: the host has no usage to read.
            if kind == "compaction" and MODEL_STATS["unreported_compaction"](message):
                yield "compact", [{"type": "compaction", "status": "completed"}]
                continue
            events = [{"type": "step_start"}]
            if isinstance(message.get("tokens"), dict):
                events.append({"type": "step_finish", "tokens": message["tokens"]})
        else:
            parts = message.get("parts", [])
            if any(part.get("synthetic") is True and part.get("text", "").startswith("<background-result ")
                   for part in parts):
                role = "followup"
            if message.get("info", {}).get("role") != "assistant":
                continue
            events = [{"type": part["type"], "part": {"tokens": part.get("tokens")}}
                      for part in parts if part.get("type") in ("step-start", "step-finish")]
            events = events or [{"type": "step_start"}]
        yield ("compact" if is_compaction(major, message) else role), events


def model_records(server, script="live-shell", run=1, only_role=None):
    """One model-stats record per call. An unreadable transcript is a missing call.
    only_role names every call of a script that does not tell its turns apart."""
    records = []
    scratch = server.root / "model-call.jsonl"
    for scenario, session in server.sessions:
        try:
            calls = list(model_calls(server.major, server.messages(session)))
        except (Failure, OSError, ValueError, KeyError, TypeError, AttributeError):
            calls = []
        # Every session here was prompted, so no readable call is a missing one.
        for index, (role, events) in enumerate(calls or [("launch", [{"type": "step_start"}])], 1):
            role = only_role or role
            scratch.write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")
            records.append(MODEL_STATS["build_record"](
                scratch, script, scenario, run, role, server.model, f"{role}-{index}",
                {"major": str(server.major)}, "", str(server.major), ""))
    return records


def assert_notice(server, session, probe, shell_id=None):
    def finished_followup():
        transcript = server.messages(session)
        found = notices(server.major, transcript, probe)
        if not found:
            return False
        require(len(found) == 1, "The same completion was delivered more than once")
        index, text = found[0]
        if shell_id is not None:
            require(f'id="{shell_id}"' in text.splitlines()[0], "Completion belongs to a different shell")
        return any(turn_finished(server.major, message) for message in transcript[index + 1:])

    wait_for(finished_followup, TURN_TIMEOUT, "No successful follow-up turn after shell completion")
    server.prove_plugin()


def running_job(server, session, probe):
    jobs = [job for job in server.jobs(session) if job.get("status") == "running"
            and job.get("sessionID") == session and job.get("command") == probe.command]
    require(len(jobs) <= 1, "One probe unexpectedly produced multiple native jobs")
    return jobs[0] if jobs else None


def payload_stopped(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    process = subprocess.run(["ps", "-p", str(pid), "-o", "stat="], timeout=4,
                             capture_output=True, text=True)
    # A zombie is already dead. Empty process arguments alone prove nothing.
    return process.returncode == 0 and process.stdout.strip().startswith("Z")


def initiating_turn_ended(server, session):
    wait_for(lambda: any(turn_finished(server.major, message) for message in server.messages(session)),
             TURN_TIMEOUT, "The initiating turn did not end while the probe was running")


def job_handle(server, session, probe):
    if server.major == 1:
        return None
    return wait_for(lambda: running_job(server, session, probe), 15, "The probe was not a native job")["shellID"]


def parallel(server):
    """Two jobs of one turn, finished in reverse order, notify once each."""
    session = server.create_session("parallel", "Parallel shell completions")
    probes = [server.probes["first"], server.probes["second"]]
    server.prompt(session, *probes)
    handles = [job_handle(server, session, probe) for probe in probes]
    require(server.major == 1 or handles[0] != handles[1], "Two jobs share one native shell handle")
    initiating_turn_ended(server, session)
    for probe in reversed(probes):
        probe.release.touch()
        wait_for(probe.finished.exists, 10, "A parallel background shell did not finish")
        if server.major == 1:
            # Only an idle classic session receives a synthetic part. A completion
            # during the other follow-up can go straight to its active Cursor Run.
            assert_notice(server, session, probe)
    if server.major == 2:
        for probe, handle in zip(probes, handles):
            assert_notice(server, session, probe, handle)
    # The second notice must not have repeated the first.
    for probe, handle in zip(probes, handles):
        assert_notice(server, session, probe, handle)
    print(f"LIVE_SHELL_{server.major}_PARALLEL=passed", flush=True)


def compaction(server):
    """A job that finishes while Cursor writes the summary still notifies once."""
    session = server.create_session("compaction", "Shell completion during compaction")
    probe = server.probes["compaction"]
    server.prompt(session, probe)
    handle = job_handle(server, session, probe)
    initiating_turn_ended(server, session)
    trace_start = server.trace_size()
    failures = []

    def request():
        try:
            server.compact(session)
        except Failure as error:
            failures.append(error)

    # Classic answers this request only after the summary is stored.
    worker = threading.Thread(target=request, daemon=True)
    worker.start()

    def summarizing():
        if failures:
            raise failures[0]
        return "summarize: conversationId=" in server.trace_since(trace_start)

    wait_for(summarizing, TURN_TIMEOUT, "Compaction did not open a Cursor summary")
    probe.release.touch()
    wait_for(probe.finished.exists, 10, "The background shell did not finish during compaction")
    require("summarize: done" not in server.trace_since(trace_start),
            "The summary ended before the background shell did")

    def compacted():
        if failures:
            raise failures[0]
        return next((index for index, message in enumerate(server.messages(session))
                     if compaction_finished(server.major, message)), None) is not None

    wait_for(compacted, TURN_TIMEOUT, "Compaction did not complete")
    worker.join(TURN_TIMEOUT)
    require(not worker.is_alive() and not failures, "The compaction request did not succeed")
    assert_notice(server, session, probe, handle)
    transcript = server.messages(session)
    summary = next(index for index, message in enumerate(transcript) if compaction_finished(server.major, message))
    require(notices(server.major, transcript, probe)[0][0] > summary,
            "The completion was delivered into the history being summarized")
    print(f"LIVE_SHELL_{server.major}_COMPACTION=passed", flush=True)


def deadline_command(server):
    """The inline wrapper the built provider generates for a native hard deadline."""
    runtime = shutil.which("node") or shutil.which("bun")
    require(runtime, "Neither node nor bun can load the built provider")
    script = server.root / "deadline.mjs"
    module = (server.tree / "dist" / "shell-timeout.js").as_uri()
    script.write_text(
        f"const shell = await import({json.dumps(module)})\n"
        f"const command = {json.dumps(server.deadline.command)}\n"
        "const args = { command }\n"
        "shell.registerCursorShellCall('cursor_deadline', { shell_stream: true, native_opencode2: true, command,\n"
        f"  timeout_behavior: shell.CURSOR_TIMEOUT_BACKGROUND, timeout_ms: 500, hard_timeout_ms: {DEADLINE_MS} }})\n"
        "shell.prepareCursorShellArgs('cursor_deadline', args, { preferWrapperCommand: true })\n"
        "process.stdout.write(args.command)\n",
        encoding="utf-8",
    )
    command = subprocess.run(
        [runtime, str(script)], check=True, capture_output=True, text=True, timeout=15, cwd=server.root,
        env={"PATH": server.env["PATH"], "HOME": server.env["HOME"], "SHELL": server.env["SHELL"],
             "TMPDIR": str(server.root)},
    ).stdout
    require(command.startswith("exec /bin/sh "), "The provider generated no deadline wrapper")
    return command


def deadline(server):
    """The wrapper only exits 124. OpenCode must signal the payload's group."""
    probe = server.deadline
    query = urllib.parse.urlencode({"location[directory]": str(server.workspace)})
    shell = server.request("POST", f"{SHELL_API}?{query}", {"command": deadline_command(server)})["data"]["id"]
    route = f"{SHELL_API}/{urllib.parse.quote(shell, safe='')}"
    pid = int(wait_for(lambda: probe.started.exists() and probe.started.read_text(encoding="utf-8").strip(), 10,
                       "The deadline payload did not start"))

    def ended():
        info = server.request("GET", f"{route}?{query}")["data"]
        return info if info.get("status") != "running" else None

    info = wait_for(ended, DEADLINE_MS / 1000 + 15, "The hard deadline did not end the native shell")
    require(info.get("status") == "exited" and info.get("exit") == TIMEOUT_EXIT_CODE,
            "The hard deadline did not report its timeout exit")
    output = server.request("GET", f"{route}/output?{query}")["data"]["output"]
    require(f"Timed out after {DEADLINE_MS}ms." in output, "The hard deadline left no timeout notice")
    require("__CURSOR_SHELL" not in output, "The hard deadline left a private marker in the output")
    wait_for(probe.terminated.exists, 8, "OpenCode did not signal the payload's process group")
    wait_for(lambda: payload_stopped(pid), 8, "The payload outlived its hard deadline")
    require(not probe.finished.exists(), "The payload finished after its hard deadline")
    print("LIVE_SHELL_2_DEADLINE=passed", flush=True)


def classic(server):
    probe = server.probes["restart"]
    session = server.create_session("restart", "Classic shell completion after restart")
    server.prompt(session, probe)
    initiating_turn_ended(server, session)
    server.stop()
    probe.release.touch()
    wait_for(probe.finished.exists, 10, "Classic detached shell did not finish while the server was down")
    server.start()
    # This request initializes the classic plugin for the owning workspace.
    server.messages(session)
    assert_notice(server, session, probe)
    print("LIVE_SHELL_1_RESTART_COMPLETION=passed", flush=True)
    parallel(server)
    compaction(server)


def native(server):
    session = server.create_session("stop", "Native shell Stop")
    probe = server.probes["stop"]
    server.prompt(session, probe)
    stopped_job = wait_for(lambda: running_job(server, session, probe), 15,
                           "Cursor shell did not appear in the session's native job inventory")
    require(bool(stopped_job.get("shellID")), "Native inventory returned no shell handle")
    pid = int(wait_for(lambda: probe.started.read_text(encoding="utf-8").strip(), 4,
                       "The running probe did not record its PID"))
    require(not payload_stopped(pid), "The probe exited before native Stop")
    print("LIVE_SHELL_2_VISIBILITY=passed", flush=True)
    server.request("POST", f"{JOB_API}/{urllib.parse.quote(stopped_job['id'], safe='')}/cancel")
    wait_for(lambda: not running_job(server, session, probe), 15, "Native Stop left the job running")
    wait_for(lambda: payload_stopped(pid), 8, "Native Stop left the fixture shell alive")
    probe.release.touch()

    session = server.create_session("restart", "Native shell daemon handoff")
    running = server.probes["restart"]
    server.prompt(session, running)
    job = wait_for(lambda: running_job(server, session, running), 15, "Restart probe was not a native job")
    handoff = server.request("POST", f"{DAEMON_API}/handoff")["handoff"]
    require(isinstance(handoff, dict) and handoff.get("ticket"), "Process daemon did not prepare a handoff")
    require(Path(handoff["directory"]).resolve().is_relative_to(server.root), "Process daemon escaped the review profile")
    server.stop()
    server.start(handoff)
    restored = wait_for(lambda: running_job(server, session, running), 15, "Restart lost the native job")
    require(restored["id"] == job["id"] and restored["shellID"] == job["shellID"], "Restart changed the native job handle")
    running.release.touch()
    wait_for(running.finished.exists, 10, "Reattached native job did not finish")
    assert_notice(server, session, running, job["shellID"])
    require(not probe.finished.exists(), "The stopped payload wrote after the native Stop")
    print("LIVE_SHELL_2_STOP=passed", flush=True)
    print("LIVE_SHELL_2_RESTART=passed", flush=True)
    parallel(server)
    compaction(server)
    deadline(server)


def main():
    key = os.environ.get("CURSOR_API_KEY")
    if not key:
        print("LIVE_SHELL=skipped (CURSOR_API_KEY is unset)")
        return 0
    tree = Path(os.environ.get("OPENCODE_CONFIG_ROOT") or SCRIPTS.parent).resolve()
    model = MODEL
    if not re.fullmatch(r"cursor/[\w.-]+", model):
        print("LIVE_SHELL=failed (select a Cursor model)", flush=True)
        return 1
    failed = False
    records = []
    for major, name, scenario in ((1, "opencode1", classic), (2, "opencode", native)):
        evidence = ""
        try:
            binary = shutil.which(name)
            require(binary, f"OpenCode {major}.x binary is unavailable")
            # The daemon adds its own directory and filename to the Unix socket
            # path. The isolated runner maps this short root to private scratch.
            scratch = os.environ.get("OPENCODE_REVIEW_SHELL_TMP") or "/tmp"
            with tempfile.TemporaryDirectory(prefix="", dir=scratch) as directory:
                server = Server(major, binary, tree, Path(directory).resolve(), key, model)
                try:
                    server.start()
                    scenario(server)
                except Exception as error:
                    # Collect the session while it still exists. Cleanup and the
                    # temporary directory would otherwise delete the only copy.
                    with contextlib.suppress(Exception):
                        evidence = failure_evidence(server, error)
                    raise
                finally:
                    try:
                        records.extend(model_records(server))
                    finally:
                        server.cleanup()
        except Failure as error:
            print(f"LIVE_SHELL_{major}=failed ({error})", flush=True)
            if evidence:
                print(evidence, end="", flush=True)
            failed = True
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
            # Requests, process logs, and handoff state can contain credentials.
            print(f"LIVE_SHELL_{major}=failed ({type(error).__name__})", flush=True)
            if evidence:
                print(evidence, end="", flush=True)
            failed = True
    for line in MODEL_STATS["report_lines"](records):
        print(line, flush=True)
    print(f"LIVE_SHELL={'failed' if failed else 'passed'}", flush=True)
    return int(failed)


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    for forwarded in (signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(forwarded, interrupted)
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("LIVE_SHELL=interrupted", flush=True)
        raise SystemExit(130) from None
