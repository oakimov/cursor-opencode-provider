#!/usr/bin/env python3
"""Generate two different images under one name through native OpenCode, on both majors.

Cursor writes a generated image to the name it chose. The first image keeps that
name. The second, with other bytes, is saved beside it as `<name>-<hash12><ext>`:
the first file is not overwritten, and Cursor is told where the second one went.

The run's root is reached through a symlink. Each receipt must name the saved
file in that form, the one the host's paths use, never its resolved realpath.
"""

import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import signal
import subprocess
import tempfile
import time


SCRIPTS = Path(__file__).resolve().parent
SWITCH = runpy.run_path(str(SCRIPTS / "live-switch.py"))
SHELL = SWITCH["SHELL"]
MODEL_STATS = SHELL["MODEL_STATS"]
Failure, require, wait_for = SHELL["Failure"], SHELL["require"], SHELL["wait_for"]
entry = SWITCH["entry"]

TURN_TIMEOUT = 240
NAME = "review-marker.png"
FIRST = (
    f"Use your image generation tool once to create a small image of a plain red circle on a white "
    f"background, saved as {NAME}. Use no other tool. Then reply with exactly: first"
)
SECOND = (
    f"Use your image generation tool once to create a small image of a plain blue square on a white "
    f"background, saved as {NAME} again. Use no other tool. Then reply with only the full path the "
    f"image was saved to, as the tool reported it."
)
SAVED = re.compile(r'image save: wrote path="((?:[^"\\]|\\.)*)"')
REPORTED = re.compile(r'image save: reported path="((?:[^"\\]|\\.)*)"')
TITLE = re.compile(r'image save: tool title="((?:[^"\\]|\\.)*)"')


class Server(SHELL["Server"]):
    def __init__(self, major, binary, tree, root, key, model):
        # Generated images land under the host cache, which is reached through
        # a link; the workspace is not. A reported path that switches to the
        # realpath, or is relative to the workspace's realpath, then names
        # another form of the file or another file.
        for cache in (root / "cache", root / "opencode1" / "cache"):
            real = root / "linked" / cache.relative_to(root)
            real.mkdir(parents=True)
            cache.parent.mkdir(parents=True, exist_ok=True)
            cache.symlink_to(real, target_is_directory=True)
        super().__init__(major, binary, tree, root, key, model)
        config = Path(self.env["OPENCODE_CONFIG_DIR"]) / "opencode.json"
        data = json.loads(config.read_text(encoding="utf-8"))
        # Saving a generated image asks for the project assets folder, outside
        # the workspace, and for the edit. Everything else stays denied.
        data["permission"] = {"*": "deny", "cursor_image_save": "allow", "edit": "allow",
                              "external_directory": "allow"}
        config.write_text(json.dumps(data), encoding="utf-8")

    def new_session(self):
        title = "Generated images under one name"
        if self.major == 2:
            provider, model = self.model.split("/", 1)
            session = self.request("POST", "/api/session", {
                "title": title, "model": {"providerID": provider, "id": model}, "agent": "build",
                "location": {"directory": str(self.workspace)},
            })["data"]["id"]
        else:
            session = self.request("POST", "/session", {"title": title}, timeout=SHELL["BOOT_TIMEOUT"])["id"]
        self.sessions.append(("same-name", session))
        return session

    def ask(self, session, text):
        """Run one whole turn and return its last assistant message."""
        provider, name = self.model.split("/", 1)
        if self.major == 2:
            self.request("POST", f"/api/session/{session}/prompt", {"text": text})
            self.request("POST", f"/api/experimental/session/{session}/wait", {}, timeout=TURN_TIMEOUT)
        else:
            self.request("POST", f"/session/{session}/message", {
                "model": {"providerID": provider, "modelID": name}, "parts": [{"type": "text", "text": text}],
            }, timeout=TURN_TIMEOUT)
        answers = [entry(self.major, message) for message in self.messages(session)]
        answers = [answer for answer in answers if answer["kind"] == "assistant"]
        require(answers, "The turn produced no answer")
        require(not answers[-1]["error"], "The turn ended in an error")
        return answers[-1]

    def saved(self, start):
        return [json.loads(f'"{path}"') for path in SAVED.findall(self.trace_since(start))]

    def receipt(self, start, saved):
        """The one path the provider reported to Cursor for this save, in the run's own form."""
        reported = [json.loads(f'"{path}"') for path in REPORTED.findall(self.trace_since(start))]
        require(len(reported) == 1, f"The provider reported {len(reported)} saved paths to Cursor, not one")
        receipt = reported[0]
        # Resolve both: the write trace may name either form of the same file.
        require(os.path.realpath(receipt) == os.path.realpath(saved), "The path reported to Cursor is not the saved file")
        require(receipt != os.path.realpath(receipt),
                "The path reported to Cursor is the resolved realpath, not the form the host named")
        # The host tool shows the same file in the same form: absolute, or
        # relative to the workspace as the host names it.
        titles = [json.loads(f'"{title}"') for title in TITLE.findall(self.trace_since(start))]
        require(len(titles) == 1, f"The save tool returned {len(titles)} titles, not one")
        require(os.path.normpath(os.path.join(str(self.workspace), titles[0])) == receipt,
                "The save tool's title does not name the file Cursor was told about")
        return receipt


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def same_name(server):
    session = server.new_session()
    start = server.trace_size()
    server.ask(session, FIRST)
    server.prove_plugin()
    first = server.saved(start)
    require(len(first) == 1, f"Cursor saved {len(first)} images for the first request, not one")
    original = Path(first[0])
    require(original.is_file(), "The first image is not on disk")
    named = Path(server.receipt(start, original))
    before = digest(original)
    print(f"LIVE_IMAGE_{server.major}_FIRST=passed name={original.name}", flush=True)

    start = server.trace_size()
    answer = server.ask(session, SECOND)
    second = server.saved(start)
    require(len(second) == 1, f"Cursor saved {len(second)} images for the second request, not one")
    beside = Path(second[0])
    require(beside.parent == original.parent, "The second image was saved in another folder")
    receipt = server.receipt(start, beside)
    require(Path(receipt).parent == named.parent, "Cursor was told of another folder for the second image")
    if beside == original:
        raise Failure("The second image replaced the first one under the same name")
    pattern = re.escape(original.stem) + r"-[0-9a-f]{12}(?:-\d+)?" + re.escape(original.suffix)
    require(re.fullmatch(pattern, beside.name),
            f"Cursor named the second image {beside.name}; this scenario needs a second image under the first one's name")
    require(digest(original) == before, "The first image changed when the second one was saved")
    require(beside.is_file() and digest(beside) != before, "The second image is missing or holds the first one's bytes")
    # The receipt reached the model: it names the full path the second image took.
    require(receipt in answer["text"], "Cursor did not report the full path the second image was saved to")
    print(f"LIVE_IMAGE_{server.major}_SAME_NAME=passed", flush=True)


def cursor_records(server):
    records = []
    scratch = server.root / "model-call.jsonl"
    for scenario, session in server.sessions:
        try:
            calls = SHELL["model_calls"](server.major, server.messages(session))
        except (Failure, OSError, ValueError, KeyError, TypeError, AttributeError):
            calls = [("launch", [{"type": "step_start"}])]
        for index, (role, events) in enumerate(calls, 1):
            scratch.write_text("".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")
            records.append(MODEL_STATS["build_record"](
                scratch, "live-image", scenario, 1, "turn", server.model, f"turn-{index}",
                {"major": str(server.major)}, "", str(server.major), ""))
    return records


def main():
    key = os.environ.get("CURSOR_API_KEY")
    if not key:
        print("LIVE_IMAGE=skipped (CURSOR_API_KEY is unset)")
        return 0
    tree = Path(os.environ.get("OPENCODE_CONFIG_ROOT") or SCRIPTS.parent).resolve()
    model = os.environ.get("OPENCODE_LIVE_IMAGE_MODEL") or os.environ.get("OPENCODE_LIVE_MODEL") or "cursor/composer-2.5"
    if not re.fullmatch(r"cursor/[\w.-]+", model):
        print("LIVE_IMAGE=failed (select a Cursor model)", flush=True)
        return 1
    failed = False
    records = []
    for major, name in ((1, "opencode1"), (2, "opencode")):
        started = time.monotonic()
        try:
            binary = shutil.which(name)
            require(binary, f"OpenCode {major}.x binary is unavailable")
            scratch = os.environ.get("OPENCODE_REVIEW_SHELL_TMP") or "/tmp"
            with tempfile.TemporaryDirectory(prefix="", dir=scratch) as directory:
                # A short root: the 2.x process daemon puts a Unix socket under it.
                server = Server(major, binary, tree, Path(directory).resolve(), key, model)
                try:
                    server.start()
                    same_name(server)
                finally:
                    try:
                        records.extend(cursor_records(server))
                    finally:
                        server.cleanup()
        except Failure as error:
            print(f"LIVE_IMAGE_{major}=failed ({error}) seconds={time.monotonic() - started:.0f}", flush=True)
            failed = True
        except (OSError, ValueError, KeyError, TypeError, IndexError,
                http.client.HTTPException, subprocess.SubprocessError) as error:
            # Requests and process logs can contain credentials.
            print(f"LIVE_IMAGE_{major}=failed ({type(error).__name__})", flush=True)
            failed = True
    for line in MODEL_STATS["report_lines"](records):
        print(line, flush=True)
    print(f"LIVE_IMAGE={'failed' if failed else 'passed'}", flush=True)
    return int(failed)


if __name__ == "__main__":
    for forwarded in (signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(forwarded, SHELL["interrupted"])
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("LIVE_IMAGE=interrupted", flush=True)
        raise SystemExit(130) from None
