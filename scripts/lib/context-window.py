#!/usr/bin/env python3
"""Print the context window of the model that runs the turn.

OpenCode subtracts the compaction reserve from that model's own limit.context.
A session debug log also contains checkpoints from other models, so this does
not read context= lines from the log.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path


def main() -> int:
    if len(sys.argv) not in (2, 3):
        print("usage: context-window.py <model-id> [cache-file]", file=sys.stderr)
        return 2
    root = Path(__file__).resolve().parents[2]
    script = root / "scripts" / "lib" / "model-context-limit.ts"
    completed = subprocess.run(
        ["bun", str(script), sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else ""],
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
