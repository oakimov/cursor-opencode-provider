#!/usr/bin/env python3
"""Copy standard input to standard output and keep a copy in a file.

    some-check 2>&1 | python3 scripts/lib/keep_output.py LOG

The copy has credentials stripped with the patterns in secret-patterns.json,
which redact.ts shares. It keeps the start and the end of a longer output, so a
check cannot fill the disk. Interrupt and terminate are left to the check: this
process ends when its input does.
"""
from __future__ import annotations

import codecs
import collections
import html
import json
import os
import re
import shutil
import signal
import sys
from pathlib import Path

REDACTED = "[redacted]"
KEEP_HEAD = 8 * 1024 * 1024
KEEP_TAIL = 8 * 1024 * 1024
# A longer line is read and saved in parts, so output without a newline stays
# bounded too. No part ends inside a credential of up to CREDENTIAL_LIMIT.
LINE_LIMIT = 64 * 1024
CREDENTIAL_LIMIT = 16 * 1024

_patterns = json.loads((Path(__file__).resolve().parent / "secret-patterns.json").read_text())
_tokens = [re.compile(source, re.ASCII) for source in _patterns["tokens"]]
_key_start = re.compile(_patterns["keyStart"], re.ASCII)
_key_body = re.compile(_patterns["keyBody"], re.ASCII)
_key_end = re.compile(_patterns["keyEnd"], re.ASCII)
_secret_name = re.compile(_patterns["environmentNames"], re.ASCII | re.IGNORECASE)


def names_secret(name: str) -> bool:
    """Whether an environment variable of this name can hold a credential."""
    return bool(_secret_name.search(name))


class Redactor:
    """Strips credentials from one line at a time, without its line ending."""

    def __init__(self, environment=None):
        values = set()
        for name, value in (os.environ if environment is None else environment).items():
            if not value or not names_secret(name):
                continue
            for part in [value, *re.split(r"\r?\n|\\n", value)]:
                part = part.strip()
                if len(part) >= _patterns["environmentMinimum"]:
                    # Also as JSON and XML write it.
                    values |= {part, json.dumps(part, ensure_ascii=False)[1:-1], html.escape(part).replace("&#x27;", "&apos;")}
        self._values = sorted(values, key=len, reverse=True)
        self.longest = max([CREDENTIAL_LIMIT, *map(len, values)])
        self._in_key = False

    def line(self, line: str) -> str:
        if self._in_key:
            if _key_body.search(line):
                return REDACTED
            self._in_key = False
            line = _key_end.sub(REDACTED, line)
        for value in self._values:
            line = line.replace(value, REDACTED)
        for token in _tokens:
            line = token.sub(REDACTED, line)
        if _key_start.search(line):
            self._in_key = True
            line = _key_start.sub(REDACTED, line)
        return line

    def cut(self, text: str) -> int:
        """Where the unfinished line `text` can be cut without dividing a credential.

        What follows the cut is long enough to show whether one starts before it.
        0 when one fills everything before it.
        """
        spans = []

        def mask(found: re.Match) -> str:
            spans.append(found.span())
            return "\0" * len(found[0])
        # The same order as `line`, on a text that keeps its positions.
        for value in self._values:
            text = re.sub(re.escape(value), mask, text)
        for pattern in (*_tokens, _key_start):
            text = pattern.sub(mask, text)
        cut = len(text) - self.longest
        for start, end in sorted(spans, reverse=True):
            if start < cut < end:
                cut = start
        return cut

    def text(self, text: str) -> str:
        return "\n".join(self.line(line) for line in text.split("\n"))


class Keeper:
    """Writes a bounded, redacted copy of an output to a file.

    A file that cannot be written ends the copy, not the output: `error` has the
    reason, which is also printed once.
    """

    def __init__(self, path, environment=None, head=KEEP_HEAD, tail=KEEP_TAIL):
        self.error: OSError | None = None
        self._redact = Redactor(environment)
        self._file = None
        self._room = head
        self._tail = collections.deque()
        self._tail_size = 0
        self._tail_limit = tail
        self._dropped = 0
        # A read can end inside a character as well as inside a line.
        self._decode = codecs.getincrementaldecoder("utf-8")("replace").decode
        self._line = ""
        self._skipping = False
        self._attempt(lambda: self._open(Path(path)))

    def write(self, data: bytes) -> None:
        """Take a line, or a part of one that does not end in a newline yet."""
        self._attempt(lambda: self._take(data))

    def close(self) -> None:
        self._attempt(self._finish)
        if self._file is not None:
            try:
                self._file.close()
            except OSError as error:
                self._fail(error)

    def _attempt(self, step) -> None:
        if self.error is not None:
            return
        try:
            step()
        except OSError as error:
            self._fail(error)

    def _fail(self, error: OSError) -> None:
        if self.error is None:
            self.error = error
            print(f"The saved copy of this output is incomplete: {error}", file=sys.stderr, flush=True)

    def _open(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self._file = open(path, "w", encoding="utf-8", newline="\n")

    def _take(self, data: bytes) -> None:
        self._line += self._decode(data)
        if self._line.endswith("\n"):
            self._end_line()
        elif self._skipping:
            self._line = ""
        elif len(self._line) >= LINE_LIMIT + self._redact.longest:
            cut = self._redact.cut(self._line)
            part = self._redact.line(self._line[:cut] if cut else self._line)
            self._line = self._line[cut:] if cut else ""
            # A credential without an end in sight: the rest of it would not be recognized.
            self._skipping = not cut
            self._save(part if cut else REDACTED)

    def _end_line(self) -> None:
        self._save(("" if self._skipping else self._redact.line(self._line.rstrip("\r\n"))) + "\n")
        self._line, self._skipping = "", False

    def _save(self, text: str) -> None:
        if self._room > 0:
            self._room -= len(text)
            self._file.write(text)
            self._file.flush()
            return
        self._tail.append(text)
        self._tail_size += len(text)
        while self._tail_size > self._tail_limit:
            removed = len(self._tail.popleft())
            self._tail_size -= removed
            self._dropped += removed

    def _finish(self) -> None:
        self._line += self._decode(b"", True)
        if self._line or self._skipping:
            self._end_line()
        if self._dropped:
            self._file.write(f"\n[{self._dropped} characters left out here]\n\n")
        self._file.writelines(self._tail)
        self._tail.clear()
        self._file.flush()


def copy(source, target, keeper: Keeper) -> None:
    """Copy until the input ends.

    Neither a closed target nor a failed copy stops the other: with no reader,
    whatever writes the input would be killed.
    """
    try:
        while line := source.readline(LINE_LIMIT):
            keeper.write(line)
            if target is not None:
                try:
                    target.write(line)
                    target.flush()
                except (OSError, ValueError):
                    target = None
    finally:
        keeper.close()


def rotate(results: Path, pattern: str, limit: int) -> None:
    """Only retire completed runs with names generated by this harness."""
    completed = []
    for path in results.iterdir():
        if not re.fullmatch(pattern, path.name) or path.is_symlink() or not path.is_dir():
            continue
        try:
            if (path / ".completed").is_file():
                completed.append((path.stat().st_mtime_ns, path))
        except FileNotFoundError:
            continue  # Another run just finished its cleanup.
    for _, old in sorted(completed)[:-limit]:
        shutil.rmtree(old, ignore_errors=True)


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[0] == "--rotate":
        rotate(Path(argv[1]), r"check-(?:[0-9]+|sandbox)-[0-9a-f]{12}-[0-9]{8}T[0-9]{6}Z-[0-9]+", 10)
        return 0
    if len(argv) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), signal.SIG_IGN)
    keeper = Keeper(argv[0])
    copy(sys.stdin.buffer, sys.stdout.buffer, keeper)
    return 1 if keeper.error else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
