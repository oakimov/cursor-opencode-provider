#!/usr/bin/env python3
"""Copy standard input to standard output and keep a copy in a file.

    some-check 2>&1 | python3 scripts/lib/keep_output.py LOG

The copy has credentials stripped with the patterns in secret-patterns.json,
which redact.ts shares. It keeps the start and the end of a longer output, so a
check cannot fill the disk. Interrupt and terminate are left to the check: this
process ends when its input does.
"""
from __future__ import annotations

import collections
import json
import os
import re
import signal
import sys
from pathlib import Path

REDACTED = "[redacted]"
KEEP_HEAD = 8 * 1024 * 1024
KEEP_TAIL = 8 * 1024 * 1024
# A longer line is split, so output without a newline stays bounded too.
LINE_LIMIT = 64 * 1024

_patterns = json.loads((Path(__file__).resolve().parent / "secret-patterns.json").read_text())
_tokens = [re.compile(source, re.ASCII) for source in _patterns["tokens"]]
_key_start = re.compile(_patterns["keyStart"], re.ASCII)
_key_body = re.compile(_patterns["keyBody"], re.ASCII)
_key_end = re.compile(_patterns["keyEnd"], re.ASCII)
_secret_name = re.compile(_patterns["environmentNames"], re.ASCII | re.IGNORECASE)


class Redactor:
    """Strips credentials from one line at a time, without its line ending."""

    def __init__(self, environment=None):
        values = set()
        for name, value in (os.environ if environment is None else environment).items():
            if not value or not _secret_name.search(name):
                continue
            for part in [value, *re.split(r"\r?\n|\\n", value)]:
                if len(part.strip()) >= _patterns["environmentMinimum"]:
                    values.add(part.strip())
        self._values = sorted(values, key=len, reverse=True)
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

    def text(self, text: str) -> str:
        return "\n".join(self.line(line) for line in text.split("\n"))


class Keeper:
    """Writes a bounded, redacted copy of an output to a file."""

    def __init__(self, path, environment=None, head=KEEP_HEAD, tail=KEEP_TAIL):
        self._redact = Redactor(environment)
        self._file = open(path, "w", encoding="utf-8", newline="\n")
        self._room = head
        self._tail = collections.deque()
        self._tail_size = 0
        self._tail_limit = tail
        self._dropped = 0

    def write(self, line: bytes) -> None:
        text = self._redact.line(line.decode("utf-8", "replace").rstrip("\r\n")) + "\n"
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

    def close(self) -> None:
        if self._dropped:
            self._file.write(f"\n[{self._dropped} characters left out here]\n\n")
        self._file.writelines(self._tail)
        self._tail.clear()
        self._file.close()


def copy(source, target, keeper: Keeper) -> None:
    """Copy until the input ends. A closed target does not stop the kept copy."""
    try:
        while line := source.readline(LINE_LIMIT):
            keeper.write(line)
            if target is not None:
                try:
                    target.write(line)
                    target.flush()
                except (BrokenPipeError, ValueError):
                    target = None
    finally:
        keeper.close()


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), signal.SIG_IGN)
    copy(sys.stdin.buffer, sys.stdout.buffer, Keeper(argv[0]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
