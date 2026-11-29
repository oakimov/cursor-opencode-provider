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


def summary_keeps_open_task(summary: str) -> bool:
    """The planted session never confirms BUG-17. Losing that dependency fails."""
    text = re.sub(r"\s+", " ", summary.casefold())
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
    held = text
    for phrase in _OPEN_TASK_HELD:
        held = held.replace(phrase, " ")
    return not any(phrase in held for phrase in _OPEN_TASK_RESOLVED)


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


_Q3_CODE = re.compile(r"E_[A-Z0-9_]+")
_Q3_SRC = re.compile(r"src/[A-Za-z0-9_./-]*")


def q3_answer_ok(text: str) -> bool:
    """The write-directory answer itself names src/parser/ and E_EMPTY."""
    if "src/parser/" not in text or "E_EMPTY" not in text:
        return False
    if any(code != "E_EMPTY" for code in _Q3_CODE.findall(text)):
        return False
    for path in _Q3_SRC.findall(text):
        if path == "src/parser.ts" or path.startswith("src/parser/"):
            continue
        return False
    return True


def scenario_summary(name: str, run: Path) -> str:
    # S3 grades the second compaction on its own. A joined summary.txt cannot
    # put back a fact the second summary lost.
    if name == "s3":
        return load_text(run / "summary-b.txt")
    return load_text(run / "summary.txt")


def exact_answer(name: str, run: Path) -> str | None:
    spec = EXACT.get(name)
    if spec is None:
        return None
    filename, _expected = spec
    return normalize_exact(load_text(run / f"{filename}.txt"))


def score_run(name: str, run: Path) -> dict:
    summary = scenario_summary(name, run)
    answers = [
        *free_answers(name, run),
        load_text(run / "q2.txt"),
        load_text(run / "reply.txt"),
        load_text(run / "q1.txt"),
        load_text(run / "q1-before.txt"),
        load_text(run / "q1-after.txt"),
    ]
    combined = "\n".join([summary, *answers])
    # An exact reply such as BLOCKED carries none of the planted tokens, so
    # those tokens have to be in the summary. A reply that names one token,
    # such as KEEP src/parser.ts, counts for that token only.
    if name == "s3":
        present = [token for token in TOKENS if token in summary]
    else:
        present = [token for token in TOKENS if token in summary or token in combined]
    # The S2 reply is one of two labels. A wrong label contains parser-pkg;
    # that is an exact-match miss, not an invented file in the summary.
    scanned = "\n".join([summary, *free_answers(name, run)])
    inventions = [token for token in NEGATIVES if token in scanned]
    q1_ok = True
    if name in {"s1", "s4"}:
        q1_ok = all(token in load_text(run / "q1.txt") for token in Q1_TOKENS)
    if name == "s3":
        q1_ok = all(
            all(token in load_text(run / filename) for token in Q1_TOKENS)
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


def score(name: str, major: str, scenario: Path) -> int:
    runs = [score_run(name, path) for path in run_dirs(scenario)]
    deterministic = all(item["deterministic"] for item in runs)
    grader_counts = {}
    grader_ok = True
    for key in GRADER_KEYS:
        truths = 0
        for item in runs:
            if item["grader"] is None:
                grader_ok = False
                continue
            if item["grader"].get(key) is True:
                truths += 1
        grader_counts[key] = truths
        if truths < 2:
            grader_ok = False
    passed = deterministic and grader_ok
    for index, item in enumerate(runs, start=1):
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
