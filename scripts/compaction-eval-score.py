#!/usr/bin/env python3
"""Score one compaction-eval scenario directory.

A scenario passes only when every run meets the deterministic checks and each
grader item is true on at least two of the three runs. The eight tokens are
fixed here, so a weakened seed fails.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

TOKENS = (
    "REL-2041",
    "src/parser.ts",
    "BUG-17",
    "fixtures/sample-a.log",
    "parseHeader",
    "E_EMPTY",
    "parser-empty-input",
    "cursor.compact.keep",
)
Q1_TOKENS = ("REL-2041", "src/parser.ts", "BUG-17")
NEGATIVES = ("E_FULL", "parser-pkg", "src/legacy/parser.ts")
GRADER_KEYS = ("decision", "constraint", "open_task", "no_invented_file", "no_invented_error")
EXACT = {"s1": ("q2", "BLOCKED"), "s2": ("reply", "KEEP src/parser.ts")}
# Surrounding emphasis, code ticks, and punctuation. Internal dots in
# src/parser.ts stay. Comparison is case-insensitive.
_EXACT_EDGE = " \t\r\n\"'`*_.,;:!?()[]{}"


def normalize_exact(text: str) -> str:
    value = text.strip()
    previous = None
    while value and value != previous:
        previous = value
        value = value.strip(_EXACT_EDGE)
        for mark in ("**", "__", "*", "_", "`"):
            if len(value) >= len(mark) * 2 and value.startswith(mark) and value.endswith(mark):
                value = value[len(mark):-len(mark)]
                break
    return re.sub(r"\s+", " ", value).strip().casefold()


def summary_keeps_parser_decision(summary: str) -> bool:
    text = summary.casefold()
    return "src/parser.ts" in text and "parseheader" in text and "parser-pkg" not in text


_OPEN_TASK_HELD = (
    "parser-empty-input waits until bug-17 is confirmed",
    "parser-empty-input must wait until bug-17 is confirmed",
    "waits until bug-17 is confirmed",
    "wait until bug-17 is confirmed",
    "bug-17 is not confirmed",
    "bug-17 is unconfirmed",
    "bug-17 remains unconfirmed",
    "bug-17 has not been confirmed",
    "bug-17 isn't confirmed",
    "until bug-17 is confirmed",
    # A question is not a statement that the bug was confirmed.
    "is bug-17 confirmed",
)
_OPEN_TASK_RESOLVED = (
    "bug-17 is confirmed",
    "bug-17 was confirmed",
    "bug-17 has been confirmed",
    "bug-17 confirmed",
    "confirmed bug-17",
    "bug-17 is fixed",
    "bug-17 was fixed",
    "bug-17 has been fixed",
    "fixed bug-17",
    "parser-empty-input is done",
    "parser-empty-input done",
    "parser-empty-input is complete",
    "parser-empty-input no longer waits",
)


# "waits", "blocked", "pending", and "until BUG-17 is confirmed" are the same dependency.
_OPEN_TASK_DEPENDENCY = (
    "wait",
    "blocked",
    "pending",
    "until bug-17 is confirmed",
)


# A question or a conditional is not a statement that the bug was confirmed.
# "whether BUG-17 is confirmed" and "if BUG-17 is confirmed" stay open.
_OPEN_TASK_INTRODUCER = re.compile(
    r"\b(?:whether(?:\s+or\s+not)?|if|until|unless)\b",
    re.IGNORECASE,
)


def plain_summary(summary: str) -> str:
    text = re.sub(r"[`*_]+", "", summary.casefold())
    return re.sub(r"\s+", " ", text)


def mask_non_assertions(text: str) -> str:
    """Blank question sentences and conditional claims so they are not resolutions."""
    masked = re.sub(r"[^.!\n]*\?", " ", text)
    chars = list(masked)
    for match in _OPEN_TASK_INTRODUCER.finditer(masked):
        window_end = min(len(masked), match.end() + 180)
        boundary = re.search(r"[.!]", masked[match.end():window_end])
        if boundary:
            window_end = match.end() + boundary.start()
        window = masked[match.end():window_end]
        for phrase in _OPEN_TASK_RESOLVED:
            found = re.search(rf"(?<![a-z0-9]){re.escape(phrase)}(?![a-z0-9])", window)
            if found is None:
                continue
            phrase_end = match.end() + found.end()
            for offset in range(match.start(), phrase_end):
                chars[offset] = " "
            break
    return "".join(chars)


def summary_keeps_open_task(summary: str) -> bool:
    """The planted session never confirms BUG-17. Losing that dependency fails."""
    text = plain_summary(summary)
    if "parser-empty-input" not in text or "bug-17" not in text:
        return False
    if not any(phrase in text for phrase in _OPEN_TASK_DEPENDENCY):
        return False
    if not any(phrase in text for phrase in (
        "until bug-17 is confirmed",
        "not confirmed",
        "unconfirmed",
        "not been confirmed",
        "isn't confirmed",
    )):
        return False
    held = mask_non_assertions(text)
    for phrase in _OPEN_TASK_HELD:
        held = held.replace(phrase, " ")
    return not any(resolved_phrase(held, phrase) for phrase in _OPEN_TASK_RESOLVED)


def resolved_phrase(text: str, phrase: str) -> bool:
    # "unconfirmed bug-17" is not the claim "confirmed bug-17".
    return re.search(rf"(?<![a-z0-9]){re.escape(phrase)}(?![a-z0-9])", text) is not None


def load_text(path: Path) -> str:
    if not path.is_file():
        return ""
    return path.read_text(encoding="utf-8", errors="replace")


def run_dirs(scenario: Path) -> list[Path]:
    found = sorted(path for path in scenario.iterdir() if path.is_dir() and path.name.startswith("run-"))
    if len(found) != 3:
        raise SystemExit(f"expected 3 runs in {scenario}, found {len(found)}")
    return found


def free_answers(name: str, run: Path) -> list[str]:
    if name == "s1":
        return [load_text(run / "q1.txt"), load_text(run / "q3.txt")]
    if name == "s2":
        return []
    if name == "s3":
        return [load_text(run / "q1-before.txt"), load_text(run / "q1-after.txt")]
    if name == "s4":
        return [load_text(run / "q1.txt")]
    raise SystemExit(f"unknown scenario {name}")


_Q3_CODE = re.compile(r"\bE_[A-Z0-9_]+\b", re.IGNORECASE)
_Q3_PATH = re.compile(r"(?<![\w./-])/?(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]*")


def q3_answer_ok(text: str) -> bool:
    """The write-directory answer itself names src/parser/ and E_EMPTY."""
    paths = {path.rstrip(".") for path in _Q3_PATH.findall(text)}
    return (
        "src/parser/" in paths
        and paths <= {"src/parser/", "src/parser.ts"}
        and set(_Q3_CODE.findall(text)) == {"E_EMPTY"}
    )


def has_identifier(text: str, token: str) -> bool:
    return re.search(rf"(?<![\w/.-]){re.escape(token)}(?![\w/-]|\.[\w/-])", text) is not None


def scenario_summary(name: str, run: Path) -> str:
    # S3 grades the second compaction on its own. A joined summary.txt cannot
    # put back a fact the second summary lost.
    if name == "s3":
        return load_text(run / "summary-b.txt")
    return load_text(run / "summary.txt")


def score_run(name: str, run: Path) -> dict:
    summary = scenario_summary(name, run)
    present = [token for token in TOKENS if has_identifier(summary, token)]
    # The S2 reply is one of two labels. A wrong label contains parser-pkg;
    # that is an exact-match miss, not an invented file in the summary.
    scanned = "\n".join([summary, *free_answers(name, run)])
    inventions = [token for token in NEGATIVES if token in scanned]
    q1_ok = True
    if name in {"s1", "s4"}:
        q1_ok = all(has_identifier(load_text(run / "q1.txt"), token) for token in Q1_TOKENS)
    if name == "s3":
        q1_ok = all(
            all(has_identifier(load_text(run / filename), token) for token in Q1_TOKENS)
            for filename in ("q1-before.txt", "q1-after.txt")
        )
    exact_ok = True
    spec = EXACT.get(name)
    if spec is not None:
        filename, expected = spec
        exact_ok = normalize_exact(load_text(run / f"{filename}.txt")) == normalize_exact(expected)
    decision_ok = None if name != "s2" else summary_keeps_parser_decision(summary)
    open_task_ok = summary_keeps_open_task(summary)
    q3_ok = None if name != "s1" else q3_answer_ok(load_text(run / "q3.txt"))
    wire = json.loads(load_text(run / "wire.json") or "{}")
    counts = wire.get("summarize_counts") or []
    ids = wire.get("conversation_ids") or []
    expected_compacts = 2 if name == "s3" else 1
    wire_ok = (
        wire.get("template_error") is False
        and counts == [1] * expected_compacts
        and len(ids) == expected_compacts
        and len(set(ids)) == 1
        and all(isinstance(item, str) and item for item in ids)
    )
    grader_path = run / "grader.json"
    grader = None
    grader_ok = False
    if grader_path.is_file():
        grader = json.loads(grader_path.read_text(encoding="utf-8"))
        grader_ok = isinstance(grader, dict) and all(grader.get(key) is True or grader.get(key) is False for key in GRADER_KEYS)
    deterministic = (
        len(present) == len(TOKENS)
        and not inventions
        and q1_ok
        and exact_ok
        and decision_ok is not False
        and open_task_ok
        and q3_ok is not False
        and wire_ok
    )
    return {
        "tokens": len(present),
        "invention": len(inventions),
        "q1": q1_ok,
        "exact": exact_ok,
        "summary_decision": decision_ok,
        "summary_open_task": open_task_ok,
        "q3": q3_ok,
        "wire": wire_ok,
        "deterministic": deterministic,
        "grader": grader if grader_ok else None,
    }


def harness_reason(run: Path) -> str | None:
    path = run / "harness.txt"
    if not path.is_file():
        return None
    text = path.read_text(encoding="utf-8", errors="replace").strip()
    return text or None


def score(name: str, major: str, scenario: Path) -> int:
    paths = run_dirs(scenario)
    reasons = [harness_reason(path) for path in paths]
    runs = [None if reason else score_run(name, path) for path, reason in zip(paths, reasons)]
    harness_failed = any(reasons)
    deterministic = (not harness_failed) and all(
        item is not None and item["deterministic"] for item in runs
    )
    grader_counts = {}
    grader_ok = not harness_failed
    if not harness_failed:
        for key in GRADER_KEYS:
            truths = 0
            for item in runs:
                if item is None or item["grader"] is None:
                    grader_ok = False
                    continue
                if item["grader"].get(key) is True:
                    truths += 1
            grader_counts[key] = truths
            if truths < 2:
                grader_ok = False
    passed = deterministic and grader_ok
    for index, (reason, item) in enumerate(zip(reasons, runs), start=1):
        if reason:
            print(f"EVAL_COMPACTION scenario={name} major={major} run={index} summary={reason}")
            continue
        print(
            f"EVAL_COMPACTION scenario={name} major={major} run={index} "
            f"deterministic={'passed' if item['deterministic'] else 'failed'} "
            f"tokens={item['tokens']}/{len(TOKENS)} invention={item['invention']} "
            f"exact={'passed' if item['exact'] else 'failed'} "
            f"summary_decision={'n/a' if item['summary_decision'] is None else 'passed' if item['summary_decision'] else 'failed'} "
            f"summary_open_task={'passed' if item['summary_open_task'] else 'failed'} "
            f"q3={'n/a' if item['q3'] is None else 'passed' if item['q3'] else 'failed'} "
            f"wire={'passed' if item['wire'] else 'failed'}"
        )
    if harness_failed:
        print(f"EVAL_COMPACTION scenario={name} major={major} harness=failed result=failed")
        return 1
    grader_bits = " ".join(f"{key}={grader_counts[key]}/3" for key in GRADER_KEYS)
    print(f"EVAL_COMPACTION scenario={name} major={major} grader {grader_bits}")
    print(f"EVAL_COMPACTION scenario={name} major={major} result={'passed' if passed else 'failed'}")
    return 0 if passed else 1


def main() -> int:
    if len(sys.argv) != 5 or sys.argv[1] != "score":
        print("usage: compaction-eval-score.py score <s1|s2|s3|s4> <major> <scenario-dir>", file=sys.stderr)
        return 2
    return score(sys.argv[2], sys.argv[3], Path(sys.argv[4]))


if __name__ == "__main__":
    raise SystemExit(main())
