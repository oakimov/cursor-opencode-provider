#!/usr/bin/env python3
"""Print the context window of the model that runs the turn.

OpenCode subtracts the compaction reserve from that model's own limit.context.
A session debug log also contains checkpoints from other models, so this does
not read context= lines from the log.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path


def resolve_bun() -> str:
    """Find bun even when PATH dropped the directory that also holds opencode.

    Compaction harness tests strip PATH entries that contain `opencode` /
    `opencode1`. On some installs those share a bin dir with bun, so a bare
    `bun` lookup fails even though bun is installed.
    """
    explicit = os.environ.get("BUN")
    if explicit:
        return explicit
    which = shutil.which("bun")
    if which:
        return which
    # The isolate sandbox mounts the bun binary here and does not mount the
    # reviewer home. A dropped PATH cannot see that file through `which`.
    sandbox = Path("/opt/tools/bun")
    if sandbox.is_file() and os.access(sandbox, os.X_OK):
        return str(sandbox)
    for candidate in (
        Path.home() / ".bun" / "bin" / "bun",
        Path("/opt/local/bin/bun"),
        Path("/opt/homebrew/bin/bun"),
        Path("/usr/local/bin/bun"),
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return "bun"


def main() -> int:
    if len(sys.argv) not in (2, 3):
        print("usage: context-window.py <model-id> [cache-file]", file=sys.stderr)
        return 2
    root = Path(__file__).resolve().parents[2]
    script = root / "scripts" / "lib" / "model-context-limit.ts"
    completed = subprocess.run(
        [resolve_bun(), str(script), sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else ""],
        check=False,
        capture_output=True,
        text=True,
    )
    limit = completed.stdout.strip()
    if completed.returncode != 0 or not limit.isdigit():
        print("context window unavailable", file=sys.stderr)
        return 1
    print(limit)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
