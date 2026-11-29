#!/usr/bin/env python3
"""Compare the model under test with the grader and the S4 import model.

`model_key` lowercases the id, drops one provider prefix, and drops a
`#` or `@` variant. A `-fast` suffix stays in that key. A catalog is what
decides that two spellings share a wire id: `serverModelName`, `idAliases`,
and `legacySlugs` from AvailableModels.

`cursor/default` is Auto. Its wire id is the catalog's `serverModelName`
for `default` (alias `auto`). When no catalog is loaded, that wire id is
unknown and is not guessed. An unknown route is not a match. An alias that
two models both claim is ambiguous and is not used as a wire id.
"""

from __future__ import annotations

import argparse
import json
import sys


def model_key(value: str) -> str:
    text = value.strip().lower()
    head = text.split("#", 1)[0].split("@", 1)[0].strip()
    if "/" in head:
        head = head.split("/", 1)[1].strip()
    return head


def provider_of(value: str) -> str:
    text = value.strip().lower().split("#", 1)[0].split("@", 1)[0].strip()
    if "/" not in text:
        return ""
    return text.split("/", 1)[0].strip()


def load_catalog(path: str) -> tuple[dict[str, str], dict[str, str | None]]:
    """Return model-name wires and alias wires. A conflicting alias is None."""
    try:
        raw = json.load(open(path, encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        print("EVAL_COMPACTION catalog=invalid")
        raise SystemExit(2)
    models = raw.get("models") if isinstance(raw, dict) else raw
    if not isinstance(models, list):
        print("EVAL_COMPACTION catalog=invalid")
        raise SystemExit(2)
    names: dict[str, str] = {}
    aliases: dict[str, str | None] = {}
    for model in models:
        if not isinstance(model, dict):
            print("EVAL_COMPACTION catalog=invalid")
            raise SystemExit(2)
        name = model.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        server = model.get("serverModelName")
        wire = server.strip().lower() if isinstance(server, str) and server.strip() else model_key(name)
        name_key = model_key(name)
        if not name_key:
            continue
        previous = names.get(name_key)
        if previous is not None and previous != wire:
            print(f"EVAL_COMPACTION catalog=invalid reason=name-conflict key={name_key}")
            raise SystemExit(2)
        names[name_key] = wire
        labels: list[str] = []
        for field in ("idAliases", "legacySlugs"):
            values = model.get(field) or []
            if not isinstance(values, list) or not all(isinstance(item, str) for item in values):
                print("EVAL_COMPACTION catalog=invalid")
                raise SystemExit(2)
            labels.extend(values)
        for label in labels:
            key = model_key(label)
            if not key or key == name_key:
                continue
            if key not in aliases:
                aliases[key] = wire
            elif aliases[key] not in (None, wire):
                aliases[key] = None
    return names, aliases


def wire_of(value: str, names: dict[str, str] | None, aliases: dict[str, str | None] | None = None) -> str:
    key = model_key(value)
    if names is not None and key in names:
        return names[key]
    if aliases is not None and key in aliases and aliases[key] is not None:
        return aliases[key]
    return key


def wire_known(value: str, names: dict[str, str] | None, aliases: dict[str, str | None] | None) -> bool:
    key = model_key(value)
    if names is None:
        return False
    if key in names:
        return True
    return aliases is not None and aliases.get(key) is not None


def reported_wire(value: str, names: dict[str, str] | None, aliases: dict[str, str | None] | None) -> str:
    if wire_ambiguous(value, names, aliases):
        return "ambiguous"
    return wire_of(value, names, aliases)


def wire_ambiguous(value: str, names: dict[str, str] | None, aliases: dict[str, str | None] | None) -> bool:
    if names is None or aliases is None:
        return False
    key = model_key(value)
    return key not in names and key in aliases and aliases[key] is None


def cursor_model(value: str) -> bool:
    return provider_of(value) in ("", "cursor")


def default_involved(*values: str) -> bool:
    return any(model_key(value) in ("default", "auto") for value in values)


def reject(role: str, model: str, subject: str, wire: str, catalog: bool) -> None:
    line = f"EVAL_COMPACTION {role}=rejected model={model} subject={subject}"
    if catalog:
        line += f" wire={wire}"
    print(line)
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


def compare(live: str, grader: str, other: str, catalog: str | None) -> int:
    names: dict[str, str] | None
    aliases: dict[str, str | None] | None
    if catalog:
        names, aliases = load_catalog(catalog)
    else:
        names, aliases = None, None
    print(f"EVAL_COMPACTION models live={live} other={other} grader={grader}")
    if default_involved(live, grader, other):
        if names is None:
            print("EVAL_COMPACTION default-wire=unknown")
        elif "default" not in names:
            print("EVAL_COMPACTION default-wire=missing")
        else:
            print(
                "EVAL_COMPACTION "
                f"default-wire={names['default']} "
                f"grader-wire={reported_wire(grader, names, aliases)} "
                f"other-wire={reported_wire(other, names, aliases)}"
            )
    failed = False
    if names is not None:
        for role, value in (("grader", grader), ("other", other), ("live", live)):
            if wire_ambiguous(value, names, aliases):
                print(f"EVAL_COMPACTION {role}-wire=ambiguous model={value}")
                continue
            if cursor_model(value) and not wire_known(value, names, aliases):
                print(f"EVAL_COMPACTION {role}=missing model={value}")
                failed = True
    for role, value in (("grader", grader), ("other", other)):
        left = wire_of(live, names, aliases)
        right = wire_of(value, names, aliases)
        if not left or not right or left == right:
            reject(role, value, live, right, names is not None)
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
    command.add_argument("--catalog")
    args = parser.parse_args()
    if args.command == "compare":
        raise SystemExit(compare(args.live, args.grader, args.other, args.catalog))


if __name__ == "__main__":
    main()
