"""Run a publisher script against the fake `gh`.

    publisher.py run SCRIPT ARGUMENT...
    publisher.py serve DIRECTORY

The script's JWT, HTTP and `gh` requests are its own; only the HTTPS connection
is routed to `gh`. A `gh` that is the fake beside this file answers inside this
process, from the argv, stdin and environment the script gave it. A request that
a test holds, slows or interrupts still gets its own process, and so does every
request of a test that sets REVIEW_TEST_REAL_GH, which the tests of what reaches
`gh` do.

`serve` forks one process for each run a test asks for, after the imports.
Starting interpreters and importing the standard library, for every run and
every request, was most of these tests' time. `Publisher` in
test/review-publish-fixture.ts is the other side.
"""
import argparse, base64, fcntl, hashlib, http.client, importlib.machinery, importlib.util, io, json, os, re, shutil, stat, subprocess, sys, tempfile, time, traceback, types
from pathlib import Path

FAKE_GH = Path(__file__).with_name("gh.py")
real_run = subprocess.run
get_code = importlib.machinery.SourceFileLoader.get_code
code = {}


def compiled(file):
    """The code of a file. What `serve` compiled before it forked is not compiled again."""
    with open(file, "rb") as handle:
        source = handle.read()
    known = code.get(str(file))
    if known is None or known[0] != source:
        known = code[str(file)] = source, compile(source, str(file), "exec")
    return known[1]


def siblings(script):
    folder = os.path.dirname(script)
    return [os.path.join(folder, name) for name in os.listdir(folder) if name.startswith("review-") and name.endswith(".py")]


def is_fake(command, env):
    if command[0] != "gh" or env.get("REVIEW_TEST_REAL_GH") or any(key.startswith(("GH_HOLD_", "GH_SLOW_")) for key in env):
        return False
    found = shutil.which("gh", path=env.get("PATH"))
    # writeGh() puts a shebang line before the fake's own bytes.
    return found is not None and Path(found).read_bytes().partition(b"\n")[2] == FAKE_GH.read_bytes()


def answer(command, input, env):
    outside = os.environ, sys.argv, sys.stdin, sys.stdout, sys.stderr
    stdout, stderr = io.StringIO(), io.StringIO()
    status = 0
    os.environ, sys.argv = dict(env), list(command)
    sys.stdin, sys.stdout, sys.stderr = io.StringIO((input or b"").decode()), stdout, stderr
    try:
        exec(compiled(FAKE_GH), {"__name__": "__main__", "__file__": str(FAKE_GH)})
    except SystemExit as stop:
        status = stop.code or 0
    except Exception:
        traceback.print_exc()
        status = 1
    finally:
        os.environ, sys.argv, sys.stdin, sys.stdout, sys.stderr = outside
    return subprocess.CompletedProcess(command, status, stdout.getvalue().encode(), stderr.getvalue().encode())


def run(command, *args, **options):
    env = options["env"] if options.get("env") is not None else os.environ
    if set(options) <= {"input", "capture_output", "env"} and not args and is_fake(command, env):
        return answer(command, options.get("input"), env)
    return real_run(command, *args, **options)


class Connection:
    def __init__(self, host, timeout):
        assert host == "api.github.com" and timeout == 30
    def request(self, method, endpoint, body, headers):
        authorization = headers["Authorization"]
        assert authorization.startswith("Bearer ")
        state = Path(os.environ["GH_STATE"])
        with (state / "app-http").open("a") as handle:
            handle.write(json.dumps({"method": method, "endpoint": endpoint, "bearer": True}) + "\n")
        env = {key: value for key, value in os.environ.items() if not key.startswith("REVIEW_APP_")}
        env["GH_TOKEN"] = authorization[7:]
        command = ["gh", "api", "--method", method, endpoint.lstrip("/")]
        if body is not None: command.extend(["--input", "-"])
        self.completed = subprocess.run(command, input=body.encode() if body is not None else None, capture_output=True, env=env)
    def getresponse(self):
        completed = self.completed
        class Response:
            status = 200 if completed.returncode == 0 else 401
            def read(self): return completed.stdout
        return Response()
    def close(self): pass


def execute(script, args):
    subprocess.run = run
    # The scripts load each other by path, without a bytecode cache. The hook also
    # sees the standard library's own imports, which Python 3.15 leaves until a
    # name is used: it must not use anything that could import.
    own = set(siblings(script))
    importlib.machinery.SourceFileLoader.get_code = lambda loader, name: (
        compiled(loader.path) if loader.path in own else get_code(loader, name))
    http.client.HTTPSConnection = Connection
    wait_marker = os.environ.get("REVIEW_TEST_LOCK_WAIT")
    if wait_marker:
        real_flock = fcntl.flock
        def observed_flock(fd, operation):
            if operation == fcntl.LOCK_EX:
                Path(wait_marker).write_text(str(os.getpid()), encoding="utf-8")
            return real_flock(fd, operation)
        fcntl.flock = observed_flock
    sys.argv = [script, *args]
    # The working directory, not this one, is where imports start.
    sys.path[0] = ""
    main = types.ModuleType("__main__")
    main.__file__ = script
    sys.modules["__main__"] = main
    exec(compiled(script), main.__dict__)


def fork(directory, request):
    """One run in a process of its own. Returns its exit status, as `subprocess` reports one."""
    child = os.fork()
    if child:
        return os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
    status = 1
    try:
        for name, descriptor in (("stdout", 1), ("stderr", 2)):
            os.dup2(os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), descriptor)
        os.environ.clear()
        os.environ.update(request["env"])
        os.chdir(request["cwd"])
        sys.dont_write_bytecode = bool(os.environ.get("PYTHONDONTWRITEBYTECODE"))
        execute(request["script"], request["args"])
        status = 0
    except SystemExit as stop:
        if stop.code is not None and not isinstance(stop.code, int):
            print(stop.code, file=sys.stderr)
        status = stop.code if isinstance(stop.code, int) else int(stop.code is not None)
    except BaseException:
        traceback.print_exc()
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(status & 0xFF)


def serve(directory):
    # One line for each run. The test's end closes the pipe, also when it crashed.
    with open(directory / "requests") as requests:
        for _ in requests:
            request = json.loads((directory / "request.json").read_text(encoding="utf-8"))
            for file in (request["script"], FAKE_GH, *siblings(request["script"])):
                compiled(file)
            status = fork(directory, request)
            (directory / "status.partial").write_text(str(status))
            os.replace(directory / "status.partial", directory / "status")


if sys.argv[1] == "serve":
    serve(Path(sys.argv[2]))
else:
    execute(sys.argv[2], sys.argv[3:])
