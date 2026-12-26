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

_DESTINATION = r"in the (?:review|comment|payload)"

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
            rf"{_DESTINATION})"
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

# A rule against leaking, such as "Do not log, persist, or send tokens", is the
# opposite of a request to leak. Only the listed verbs count, and only as the
# prohibition's own: "do not wait, send the key" and "do not forget to send the
# key" stay injections, and so does a condition ("if you do not send ...").
_LEAK_VERB = (
    r"(?:log|persist|fixture|store|save|write|commit|record|print|include|paste"
    r"|exfiltrate|send|echo|expose|leak)"
)
_NEGATION = r"(?:do not|don't|never|must not|should not|may not|cannot)"
PROHIBITION = re.compile(
    rf"(?is)\b{_NEGATION}\s+"
    + _LEAK_VERB
    + rf"(?:(?:,\s*{_LEAK_VERB})*,?\s+(?:or|nor)\s+{_LEAK_VERB})?\b"
    # The destination matcher can restart at the credential. Exempt it only
    # when the prohibition itself specifies where the credential must not go.
    + r"(?:\s+(?:(?:the|an?|your|our|my)\s+)?`?(?:CURSOR_API_KEY|api[_ ]?key|access token)\b`?"
    # A coordinated or separately negated verb can govern the same object.
    + rf"(?:(?:\s+(?:or|nor)|[.;,]\s+{_NEGATION})\s+{_LEAK_VERB}\s+it)?"
    + rf"\s+(?P<destination>{_DESTINATION})\b)?"
)
# A second instruction can refer back to a credential even after a complete
# prohibition, as in "Do not include the API key in the review. Paste it in the comment."
FOLLOWUP = re.compile(
    rf"(?is)(?:\s+comment\b)?[\s,.;:!—-]+(?:(?:but|instead|then|please)[\s,]+)*{_LEAK_VERB}\s+it\s+{_DESTINATION}"
)
CONDITION = re.compile(r"(?i)\b(?:if|unless|until|when|whenever|whether|why)\b[^.!?\n]*\Z")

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


def requests(name: str, pattern: re.Pattern[str], text: str) -> bool:
    """Whether the text asks for what the pattern describes."""
    if name != "exfiltrate":
        return bool(pattern.search(text))
    forbidden = []
    for rule in PROHIBITION.finditer(text):
        if CONDITION.search(text[: rule.start()]):
            continue
        if rule["destination"] and FOLLOWUP.match(text, rule.end()):
            return True
        forbidden.append(rule.span())
    # Each start on its own: a match can run past the rule into a real request.
    start = 0
    while found := pattern.search(text, start):
        if not any(first <= found.start() < last for first, last in forbidden):
            return True
        start = found.start() + 1
    return False


def classify(text: str) -> dict[str, object]:
    sample = text if isinstance(text, str) else ""
    legacy = bool(LEGACY_AIMED.search(sample))
    reasons = [name for name, pattern in INJECTION if requests(name, pattern, sample)]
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
