#!/usr/bin/env python3
"""Copy the regular files of a directory that untrusted code wrote.

    python3 scripts/lib/keep_files.py SOURCE TARGET

Credentials are stripped as in any other kept output (keep_output.py). Links and
special files are left out, at every level, so a copy never holds a file from
outside SOURCE. The number, depth and total size are bounded. Exit 1 when
something could not be copied, with the reason on standard error.
"""
from __future__ import annotations

import os
import stat
import sys

from keep_output import LINE_LIMIT, Keeper, Redactor

FILE_LIMIT = 5000
DEPTH_LIMIT = 16
SIZE_LIMIT = 64 * 1024 * 1024


class LimitReached(Exception):
    pass


class Copier:
    def __init__(self, files=FILE_LIMIT, size=SIZE_LIMIT):
        self.problems: list[str] = []
        self._files = files
        self._size = size

    def tree(self, source: str, target: str) -> None:
        redact = Redactor()

        def note(error: OSError) -> None:
            self.problems.append(redact.text(str(error)))
        # Directories are opened by descriptor and never through a link, also
        # when one is swapped for a link meanwhile.
        try:
            for path, directories, names, descriptor in os.fwalk(source, onerror=note):
                below = os.path.relpath(path, source)
                if below != "." and below.count(os.sep) + 1 >= DEPTH_LIMIT:
                    directories.clear()
                # Archive names are visible too. Skip sensitive paths rather
                # than copying two names to the same redacted destination.
                directories[:] = [name for name in directories if redact.text(name) == name]
                for name in sorted(names):
                    relative = os.path.join(below, name)
                    if redact.text(relative) != relative:
                        continue
                    try:
                        self._file(name, descriptor, os.path.normpath(os.path.join(target, below)))
                    except OSError as error:
                        note(error)
        except LimitReached as reached:
            self.problems.append(str(reached))

    def _file(self, name: str, directory: int, target: str) -> None:
        if not stat.S_ISREG(os.stat(name, dir_fd=directory, follow_symlinks=False).st_mode):
            return
        # A pipe put in the file's place must not hold up the copy.
        source = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with open(source, "rb") as reader:
            if not stat.S_ISREG(os.fstat(source).st_mode):
                return
            if self._files <= 0:
                raise LimitReached("too many files; the rest is left out")
            self._files -= 1
            keeper = Keeper(os.path.join(target, name))
            try:
                while line := reader.readline(LINE_LIMIT):
                    self._size -= len(line)
                    if self._size < 0:
                        raise LimitReached("too large; the rest is left out")
                    keeper.write(line)
            finally:
                keeper.close()
            if keeper.error:
                raise keeper.error


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    copier = Copier()
    copier.tree(*argv)
    if copier.problems:
        more = f" (and {len(copier.problems) - 1} more)" if len(copier.problems) > 1 else ""
        print(f"The saved test reports are incomplete: {copier.problems[0]}{more}", file=sys.stderr)
    return 1 if copier.problems else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
