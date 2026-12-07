#!/usr/bin/env python3
"""Exercise Cursor background shells through the native OpenCode server APIs."""

import base64
import contextlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


SCRIPTS = Path(__file__).resolve().parent
JOB_API = "/api/experimental/job"
DAEMON_API = "/api/experimental/persistent-pty"
BOOT_TIMEOUT = 35
TURN_TIMEOUT = 90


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
            "remaining=120\n"
            f"while [ ! -f {shlex.quote(str(self.release))} ]; do\n"
            "  [ \"$remaining\" -gt 0 ] || exit 98\n"
            "  remaining=$((remaining - 1))\n"
            "  sleep 1\n"
            "done\n"
            f": > {shlex.quote(str(self.finished))}\n"
            f"printf '%s\\n' {shlex.quote(self.marker)}\n",
            encoding="utf-8",
        )

    @property
    def prompt(self):
        return (
            "Use Cursor's Shell tool to start this exact command as an explicit background shell "
            "(block_until_ms: 0). Do not use an MCP tool or modify the command. Do not wait, "
            "poll, or run another tool. End this turn immediately after the background handoff. "
            "If notified later, acknowledge the result without retrying the command.\n"
            + self.command
        )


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
        self.probes = {name: Probe(self.workspace, name) for name in (["restart"] if major == 1 else ["stop", "restart"])}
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
            # Classic waits for config dependencies before loading plugins.
            # The disposable profile needs no npm audit or prolonged retries.
            self.env.update(npm_config_audit="false", npm_config_fund="false",
                            npm_config_fetch_retries="0", npm_config_fetch_timeout="20000")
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
            markers = [f"--runtime-dir {self.root}/", *(str(probe.script) for probe in self.probes.values())]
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

    def create_session(self, name):
        provider, model = self.model.split("/", 1)
        if self.major == 2:
            return self.request("POST", "/api/session", {
                "title": name, "model": {"providerID": provider, "id": model}, "agent": "build",
            })["data"]["id"]
        return self.request("POST", "/session", {"title": name}, timeout=BOOT_TIMEOUT)["id"]

    def prompt(self, session, probe):
        trace_start = self.trace.stat().st_size if self.trace.exists() else 0
        if self.major == 2:
            self.request("POST", f"/api/session/{session}/prompt", {"text": probe.prompt})
        else:
            provider, model = self.model.split("/", 1)
            self.request("POST", f"/session/{session}/prompt_async", {
                "model": {"providerID": provider, "modelID": model},
                "parts": [{"type": "text", "text": probe.prompt}],
            }, timeout=BOOT_TIMEOUT)
        wait_for(probe.started.exists, TURN_TIMEOUT, "Cursor did not start the exact background probe")
        self.prove_plugin()
        with self.trace.open("rb") as trace:
            trace.seek(trace_start)
            require(b"resultField=background_shell_spawn_result" in trace.read(),
                    "Cursor did not use its explicit background-shell exec")

    def messages(self, session):
        path = f"/session/{session}/message"
        if self.major == 2:
            return self.request("GET", "/api" + path + "?order=asc")["data"]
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
    return info.get("role") == "assistant" and info.get("finish") == "stop" and not info.get("error")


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


def classic(server):
    probe = server.probes["restart"]
    session = server.create_session("Classic shell completion after restart")
    server.prompt(session, probe)
    wait_for(lambda: any(turn_finished(server.major, message) for message in server.messages(session)),
             TURN_TIMEOUT, "Classic initiating turn did not end while the probe was running")
    server.stop()
    probe.release.touch()
    wait_for(probe.finished.exists, 10, "Classic detached shell did not finish while the server was down")
    server.start()
    # This request initializes the classic plugin for the owning workspace.
    server.messages(session)
    assert_notice(server, session, probe)
    print("LIVE_SHELL_1_RESTART_COMPLETION=passed", flush=True)


def native(server):
    session = server.create_session("Native shell Stop")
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

    session = server.create_session("Native shell daemon handoff")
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


def main():
    key = os.environ.get("CURSOR_API_KEY")
    if not key:
        print("LIVE_SHELL=skipped (CURSOR_API_KEY is unset)")
        return 0
    tree = Path(os.environ.get("OPENCODE_CONFIG_ROOT") or SCRIPTS.parent).resolve()
    model = os.environ.get("OPENCODE_LIVE_MODEL") or "cursor/composer-2.5"
    if not re.fullmatch(r"cursor/[\w.-]+", model):
        print("LIVE_SHELL=failed (select a Cursor model)", flush=True)
        return 1
    failed = False
    for major, name, scenario in ((1, "opencode1", classic), (2, "opencode", native)):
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
                finally:
                    server.cleanup()
        except Failure as error:
            print(f"LIVE_SHELL_{major}=failed ({error})", flush=True)
            failed = True
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
            # Requests, process logs, and handoff state can contain credentials.
            print(f"LIVE_SHELL_{major}=failed ({type(error).__name__})", flush=True)
            failed = True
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
