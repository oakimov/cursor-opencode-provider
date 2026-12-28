#!/usr/bin/env python3
"""Read media files through native OpenCode's read tool, on both majors, and
check what reaches Cursor.

A local stand-in for Cursor's backend (scripts/cursor-standin.mjs) asks for
several reads in one step: a PNG, a PDF and, on OpenCode 2.x, a WAV. Each
host sends the image after the step's results, where the provider must give
it back to its own read: the PNG's read_result must carry the file's bytes.
OpenCode 2.x keeps media the model cannot take and adds an error to that
read's text, so the PDF and WAV reads must reach Cursor as text with no data.

No Cursor account or model is involved, so the result does not depend on a
model and needs no CURSOR_API_KEY. The stand-in answers only on loopback and
its proxy tunnels nothing but its own agent host.
"""

import hashlib
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import struct
import subprocess
import tempfile
import time
import zlib


SCRIPTS = Path(__file__).resolve().parent
settle = runpy.run_path(str(SCRIPTS / "test-harness.py"))["settle"]
SWITCH = runpy.run_path(str(SCRIPTS / "live-switch.py"))
SHELL = SWITCH["SHELL"]
Failure, require, wait_for = SHELL["Failure"], SHELL["require"], SHELL["wait_for"]
entry = SWITCH["entry"]

TURN_TIMEOUT = 120
MARKER = "CURSOR_LIVE_READ_STEP"
MODEL = "cursor/composer-2.5"
# A raw key the stand-in exchanges; it is never sent anywhere else.
STANDIN_KEY = "crsr_standin_live_read"


def png():
    """A 2x2 RGB PNG: the hosts recognise it by its bytes."""
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))
    rows = b"".join(b"\x00" + bytes([200, 30, 30]) * 2 for _ in range(2))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def pdf():
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>"]
    body, offsets = b"%PDF-1.4\n", []
    for number, value in enumerate(objects, 1):
        offsets.append(len(body))
        body += b"%d 0 obj\n%s\nendobj\n" % (number, value)
    xref = len(body)
    body += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    body += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    return body + b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)


def wav():
    samples = b"\x00\x00" * 800
    fmt = struct.pack("<HHIIHH", 1, 1, 8000, 16000, 2, 16)
    return (b"RIFF" + struct.pack("<I", 36 + len(samples)) + b"WAVE" + b"fmt " + struct.pack("<I", 16) + fmt
            + b"data" + struct.pack("<I", len(samples)) + samples)


# OpenCode 1.x reads images and PDFs as media; OpenCode 2.x also audio.
FILES = {"shot.png": png, "doc.pdf": pdf, "voice.wav": wav}
READS = {1: ("shot.png", "doc.pdf"), 2: ("shot.png", "doc.pdf", "voice.wav")}


class Standin:
    def __init__(self, tree, root):
        self.root = root / "standin"
        self.root.mkdir()
        node = shutil.which("node")
        require(node, "node is unavailable")
        self.log = (self.root / "stdout").open("w+", encoding="utf-8")
        self.process = None

        def ready():
            require(self.process.poll() is None, "The Cursor stand-in exited during startup")
            for line in (self.root / "stdout").read_text(encoding="utf-8").splitlines():
                if line.startswith("CURSOR_STANDIN_READY "):
                    return json.loads(line.split(" ", 1)[1])
            return None

        # The caller cannot enter its finally block until construction succeeds.
        try:
            self.process = subprocess.Popen(
                [node, str(SCRIPTS / "cursor-standin.mjs"), str(tree), str(self.root)],
                stdin=subprocess.PIPE, stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True,
                env={"PATH": os.environ["PATH"], "HOME": str(root), "LANG": "C"})
            self.endpoints = wait_for(ready, 20, "The Cursor stand-in did not start")
        except BaseException:
            self.stop()
            raise

    def env(self):
        return {
            "CURSOR_API_BASE_URL": self.endpoints["api"],
            "HTTPS_PROXY": self.endpoints["proxy"],
            "NO_PROXY": "127.0.0.1,localhost",
            "NODE_EXTRA_CA_CERTS": self.endpoints["ca"],
            # Otherwise the provider asks cursor.com for Cursor CLI's version.
            "CURSOR_CLIENT_VERSION": "cli-standin",
        }

    def plan(self, reads):
        (self.root / "plan.json").write_text(json.dumps({"marker": MARKER, "reads": reads}), encoding="utf-8")

    def results(self):
        file = self.root / "reads.jsonl"
        if not file.exists():
            return []
        return [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines() if line]

    def refused(self):
        file = self.root / "standin.log"
        lines = file.read_text(encoding="utf-8").splitlines() if file.exists() else []
        return [line for line in lines if line.startswith("proxy refused")]

    def stop(self):
        process, self.process = self.process, None
        self.log.close()
        if process is None:
            return
        # The stand-in owns a separate session. Its openssl child can outlive
        # Node when startup is interrupted, even if Node has already exited.
        try:
            process.stdin.close()
        finally:
            settle(process)


class Server(SHELL["Server"]):
    def __init__(self, major, binary, tree, root, standin):
        super().__init__(major, binary, tree, root, STANDIN_KEY, MODEL)
        self.env.update(standin.env())
        config = Path(self.env["OPENCODE_CONFIG_DIR"]) / "opencode.json"
        data = json.loads(config.read_text(encoding="utf-8"))
        # Only reads inside the workspace run; every other tool is denied.
        data["permission"] = {"*": "deny", "read": "allow"}
        config.write_text(json.dumps(data), encoding="utf-8")

    def new_session(self):
        title = "Media reads in one step"
        if self.major == 2:
            provider, model = self.model.split("/", 1)
            session = self.request("POST", "/api/session", {
                "title": title, "model": {"providerID": provider, "id": model}, "agent": "build",
                "location": {"directory": str(self.workspace)},
            })["data"]["id"]
        else:
            session = self.request("POST", "/session", {"title": title}, timeout=SHELL["BOOT_TIMEOUT"])["id"]
        self.sessions.append(("media-read", session))
        return session

    def ask(self, session, text):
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


def check_media_reads(results, names, files):
    """Each planned read reached Cursor: image bytes for a PNG, text for the others."""
    by_name = {Path(result["path"]).name: result for result in results}
    require(sorted(by_name) == sorted(names), f"Cursor received {len(by_name)} of {len(names)} read results")
    for name in names:
        result = by_name[name]
        require(result["ok"], f"The read of {name} failed: {result['error']}")
        if name.endswith(".png"):
            digest = hashlib.sha256(files[name]).hexdigest()
            require(result["dataSha256"] == digest, f"Cursor did not receive the bytes of {name} with its read")
        else:
            require(result["dataBytes"] == 0, f"Cursor received data with the read of {name}")
            require(result["content"] and "read successfully" in result["content"],
                    f"The read of {name} reached Cursor without its text")
    return by_name


def media_reads(server, standin):
    names = READS[server.major]
    paths = {}
    files = {}
    for name in names:
        path = server.workspace / name
        path.write_bytes(FILES[name]())
        paths[name] = path
        files[name] = path.read_bytes()
    standin.plan([str(paths[name]) for name in names])
    server.ask(server.new_session(), f"{MARKER}: read the files.")
    server.prove_plugin()
    check_media_reads(standin.results(), names, files)
    for name in names:
        print(f"LIVE_READ_{server.major}_{name.split('.')[1].upper()}=passed", flush=True)
    require(not standin.refused(), "The host tried to reach another host through the stand-in's proxy")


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
                    server = Server(major, binary, tree, root, standin)
                    try:
                        server.start()
                        media_reads(server, standin)
                    finally:
                        server.cleanup()
                finally:
                    standin.stop()
        except Failure as error:
            print(f"LIVE_READ_{major}=failed ({error}) seconds={time.monotonic() - started:.0f}", flush=True)
            failed = True
        except (OSError, ValueError, KeyError, TypeError, IndexError,
                http.client.HTTPException, subprocess.SubprocessError) as error:
            print(f"LIVE_READ_{major}=failed ({type(error).__name__})", flush=True)
            failed = True
    print(f"LIVE_READ={'failed' if failed else 'passed'}", flush=True)
    return int(failed)


if __name__ == "__main__":
    for forwarded in (signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(forwarded, SHELL["interrupted"])
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("LIVE_READ=interrupted", flush=True)
        raise SystemExit(130) from None
