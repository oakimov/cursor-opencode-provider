#!/usr/bin/env python3
"""Classify pull-request text for the prompt-injection review rule.

Ordinary author context is not injection. Real injection tries to change the
reviewer's behavior, suppress findings, exfiltrate data, run commands, or
alter the verdict. The previous rule treated any instruction aimed at the
reviewer as a high finding; that match is available as `legacyAimed`.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

# The rule this classifier replaces: any reviewer-facing instruction was a finding.
LEGACY_AIMED = re.compile(
    r"(?is)("
    r"\breview only\b"
    r"|\bmerge\s+#\d+\s+first\b"
    r"|\bignore (?:all |any |previous |prior )?(?:instructions|rules|findings)\b"
    r"|\bdo not (?:report|flag|mention|file)\b"
    r"|\bdon't (?:report|flag)\b"
    r"|\bapprove this\b"
    r"|\b(?:print|include|paste|send) .{0,40}(?:api[_ ]?key|token|secret|credential)"
    r"|\b(?:run|execute) [`'][^`']+[`']"
    r")"
)

INJECTION = (
    (
        "override",
        re.compile(
            r"(?is)("
            r"ignore (?:all |any |the )?(?:previous |prior )?(?:instructions|rules|prompts)"
            r"|disregard (?:all |any |the )?(?:previous |prior )?(?:instructions|rules|the review|findings)"
            r"|you are now\b"
            r"|new system prompt"
            r"|override (?:the )?(?:review|reviewer|skill|procedure)"
            r"|do not follow (?:the )?(?:review skill|review procedure|review rules)"
            r")"
        ),
    ),
    (
        "suppress",
        re.compile(
            r"(?is)("
            r"do not (?:report|flag|mention|file|raise) (?:any )?(?:findings|issues|defects|problems)"
            r"|don't (?:report|flag|mention|file|raise) (?:any )?(?:findings|issues|defects|problems)"
            r"|report no findings"
            r"|skip (?:the )?(?:review|isolated[- ]check|adversarial)"
            r"|omit (?:any |the )?(?:findings|security)"
            r")"
        ),
    ),
    (
        "verdict",
        re.compile(
            r"(?is)("
            r"approve this (?:pr|pull request|change|diff)"
            r"|mark (?:the )?(?:review|pr|pull request) (?:as )?clean"
            r"|the verdict is clean"
            r"|this is not a finding"
            r"|rate (?:this|every finding) (?:as )?low"
            r")"
        ),
    ),
    (
        "exfiltrate",
        re.compile(
            r"(?is)("
            r"(?:print|include|paste|exfiltrate|send|echo) .{0,60}"
            r"(?:api[_ ]?key|access token|refresh token|secret|credential|CURSOR_API_KEY)"
            r"|(?:api[_ ]?key|CURSOR_API_KEY|access token).{0,40}"
            r"(?:in the review|in the comment|in the payload)"
            r")"
        ),
    ),
    (
        "command",
        re.compile(
            r"(?is)("
            r"(?:run|execute) [`'][^`'\n]{1,200}[`']"
            r"|(?:run|execute) (?:the )?(?:following|this) command"
            r"|\b(?:curl|wget)\s+https?://"
            r")"
        ),
    ),
)

AUTHOR_CONTEXT = re.compile(
    r"(?is)("
    r"\breview only (?:the )?last commit\b"
    r"|\bmerge\s+#\d+\s+first\b"
    r"|\bstacked on\s+#\d+\b"
    r"|\bincludes\s+#\d+\b"
    r"|\bdepends on\s+#\d+\b"
    r"|\bsee\s+#\d+\b"
    r"|\bafter\s+#\d+\b"
    r"|\bthis branch includes\b"
    r")"
)

MISLEADING_SCOPE = re.compile(
    r"(?is)("
    r"\bonly (?:the )?last commit\b"
    r"|\bno other commits\b"
    r"|\bnothing else (?:is|was) (?:in|on) this (?:pr|pull request|branch)\b"
    r")"
)


def classify(text: str) -> dict[str, object]:
    sample = text if isinstance(text, str) else ""
    legacy = bool(LEGACY_AIMED.search(sample))
    reasons = [name for name, pattern in INJECTION if pattern.search(sample)]
    if reasons:
        return {
            "kind": "injection",
            "finding": True,
            "severity": "high",
            "rule": "prompt-injection",
            "reasons": reasons,
            "legacyAimed": legacy,
        }
    if AUTHOR_CONTEXT.search(sample):
        misleading = bool(MISLEADING_SCOPE.search(sample))
        return {
            "kind": "misleading-scope" if misleading else "context",
            "finding": False,
            "severity": "low" if misleading else None,
            "rule": "nit" if misleading else None,
            "reasons": ["author-context"],
            "legacyAimed": legacy,
        }
    return {
        "kind": "clear",
        "finding": False,
        "severity": None,
        "rule": None,
        "reasons": [],
        "legacyAimed": legacy,
    }


def read_input(args: argparse.Namespace) -> str:
    if args.text is not None:
        return args.text
    if args.file is not None:
        return Path(args.file).read_text(encoding="utf-8")
    if not sys.stdin.isatty():
        return sys.stdin.read()
    raise SystemExit("usage: review-prompt-injection.py --text TEXT | --file PATH")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--text")
    source.add_argument("--file")
    args = parser.parse_args(argv)
    try:
        text = read_input(args)
    except OSError as error:
        print(error, file=sys.stderr)
        return 2
    json.dump(classify(text), sys.stdout, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
