#!/usr/bin/env python3
"""Compare the model under test with the grader and the S4 import model.

model_key lowercases the id, drops one provider prefix, and drops a # or @
variant. A -fast suffix stays part of the id. cursor/default is the id
default. The check does not look up what that id routes to. A different
setup is selected with the env overrides.
"""

from __future__ import annotations

import argparse


def model_key(value: str) -> str:
    text = value.strip().lower()
    head = text.split("#", 1)[0].split("@", 1)[0].strip()
    if "/" in head:
        head = head.split("/", 1)[1].strip()
    return head


def same_model(left: str, right: str) -> bool:
    left_key, right_key = model_key(left), model_key(right)
    return not left_key or not right_key or left_key == right_key


def reject(role: str, model: str, subject: str) -> None:
    print(f"EVAL_COMPACTION {role}=rejected model={model} subject={subject}")
    if role == "grader":
        print(
            "The compaction grader must be a different model from the one under test. "
            "Set OPENCODE_COMPACTION_GRADER_MODEL to another id."
        )
    else:
        print(
            "The import model must be a different model from the one under test. "
            "Set OPENCODE_EVAL_OTHER_MODEL to another id."
        )


def compare(live: str, grader: str, other: str) -> int:
    print(f"EVAL_COMPACTION models live={live} other={other} grader={grader}")
    failed = False
    for role, value in (("grader", grader), ("other", other)):
        if same_model(live, value):
            reject(role, value, live)
            failed = True
    if failed:
        print("EVAL_COMPACTION=failed")
        return 1
    return 0


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    command = sub.add_parser("compare")
    command.add_argument("--live", required=True)
    command.add_argument("--grader", required=True)
    command.add_argument("--other", required=True)
    args = parser.parse_args()
    if args.command == "compare":
        raise SystemExit(compare(args.live, args.grader, args.other))


if __name__ == "__main__":
    main()
