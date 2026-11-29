#!/usr/bin/env python3
"""Record and total OpenCode token usage for an eval.

Future evals reuse this script. It does not score answers and it does not
start a model. One `record` reads a single `opencode run --format json`
stdout and appends one JSON object to the run's JSONL. `report` prints
EVAL_TOKENS lines for the runs, scenarios, majors, grader calls, and the
whole eval.

    python3 scripts/eval-tokens.py record \
      --jsonl run/tokens.jsonl --stdout call.out \
      --role plant --model cursor/default --call plant-0 \
      --major 2 --scenario s1 --run 1
    python3 scripts/eval-tokens.py report --root results/

The model flag above is only an example of `record`. The compaction eval's
live model defaults to cursor/default.

A call with no numeric usage is stored as usage "missing". A category
OpenCode omits is not stored as zero. Zero means OpenCode reported zero.
`total`, when OpenCode sends it, is its own category. It is not added into
input, output, reasoning, or cache.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

STANDARD = ("input", "output", "reasoning", "cache_read", "cache_write")
# OpenCode names the prompt "input" and the completion "output". Some
# streams say read/write for those same two quantities. Cache read and
# cache write stay separate from them.
ALIASES = {
    "input": "input",
    "read": "input",
    "input_tokens": "input",
    "inputtokens": "input",
    "prompt_tokens": "input",
    "output": "output",
    "write": "output",
    "output_tokens": "output",
    "outputtokens": "output",
    "completion_tokens": "output",
    "reasoning": "reasoning",
    "reasoning_tokens": "reasoning",
    "reasoningtokens": "reasoning",
    "cache_read": "cache_read",
    "cacheread": "cache_read",
    "cached_tokens": "cache_read",
    "cache_write": "cache_write",
    "cachewrite": "cache_write",
}
SCOPES = ("run", "scenario", "major", "grader", "total")


def as_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def add(left, right):
    total = left + right
    return as_number(total) if isinstance(total, float) else total


def flatten(value, prefix=""):
    found = {}
    if not isinstance(value, dict):
        return found
    for key, child in value.items():
        path = f"{prefix}_{key}" if prefix else str(key)
        if isinstance(child, dict):
            for name, number in flatten(child, path).items():
                put(found, name, number, name)
            continue
        number = as_number(child)
        if number is None:
            continue
        raw = path.lower()
        put(found, ALIASES.get(raw, raw), number, raw)
    return found


def put(found, name, number, raw):
    if name not in found:
        found[name] = number
        return
    if found[name] == number:
        return
    # A second name for a different quantity keeps its own category.
    if raw not in found:
        found[raw] = number


def part_of(event):
    part = event.get("part")
    return part if isinstance(part, dict) else {}


def is_kind(event, names):
    kind = str(event.get("type") or "")
    part_kind = str(part_of(event).get("type") or "")
    return kind in names or part_kind in names


def usage_dict(event):
    for source in (part_of(event), event):
        for key in ("tokens", "usage"):
            value = source.get(key)
            if isinstance(value, dict):
                return value
    return None


def event_model(event):
    part = part_of(event)
    provider = event.get("providerID") or part.get("providerID") or ""
    model = event.get("modelID") or part.get("modelID") or event.get("model") or ""
    if not isinstance(model, str) or not model:
        return ""
    if isinstance(provider, str) and provider and not model.startswith(provider + "/"):
        return f"{provider}/{model}"
    return model


def iter_events(path: Path):
    if not path.is_file():
        return
    text = path.read_text(encoding="utf-8", errors="replace")
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(event, dict):
            yield event


def parse_call(stdout: Path, role, model, call, major, scenario, run):
    starts = 0
    finishes = []
    reported = []
    for event in iter_events(stdout):
        named = event_model(event)
        if named:
            reported.append(named)
        if is_kind(event, {"step_start", "step-start"}):
            starts += 1
        if not is_kind(event, {"step_finish", "step-finish"}):
            continue
        categories = flatten(usage_dict(event) or {})
        finishes.append(categories or None)
    token_steps = [step for step in finishes if step]
    bare_finishes = sum(1 for step in finishes if step is None)
    steps_missing = max(0, starts - (len(token_steps) + bare_finishes)) + bare_finishes
    categories = {}
    for step in token_steps:
        for name, number in step.items():
            categories[name] = add(categories[name], number) if name in categories else number
    seen = set()
    for step in token_steps:
        seen.update(step)
    missing = []
    if token_steps:
        for name in list(STANDARD) + sorted(seen - set(STANDARD)):
            if any(name not in step for step in token_steps):
                missing.append(name)
    else:
        missing = list(STANDARD)
    if token_steps and steps_missing:
        usage = "partial"
    elif token_steps:
        usage = "present"
    else:
        usage = "missing"
    record = {
        "call": call,
        "categories": categories,
        "major": major,
        "missing_categories": missing,
        "model": model,
        "reported_models": list(dict.fromkeys(reported)),
        "role": role,
        "run": int(run) if str(run).isdigit() else run,
        "scenario": scenario,
        "steps": len(token_steps),
        "steps_missing": steps_missing,
        "usage": usage,
    }
    return record


def number_text(value):
    value = as_number(value)
    return str(value)


def summarize(records):
    present = [record for record in records if record.get("usage") != "missing"]
    names = set(STANDARD)
    for record in present:
        names.update((record.get("categories") or {}).keys())
    sums = {}
    lacked = {}
    for name in names:
        holders = [record for record in present if name in (record.get("categories") or {})]
        if not holders:
            continue
        total = 0
        for record in holders:
            total = add(total, record["categories"][name])
        sums[name] = total
        lacked[name] = sum(
            1
            for record in present
            if name not in (record.get("categories") or {}) or name in (record.get("missing_categories") or [])
        )
    models = sorted({record.get("model") or "" for record in records if record.get("model")})
    return {
        "calls": len(records),
        "missing_calls": sum(1 for record in records if record.get("usage") == "missing"),
        "partial_calls": sum(1 for record in records if record.get("usage") == "partial"),
        "steps_missing": sum(int(record.get("steps_missing") or 0) for record in records),
        "models": models,
        "names": names,
        "sums": sums,
        "lacked": lacked,
    }


def render(scope, fields, records):
    summary = summarize(records)
    parts = ["EVAL_TOKENS", f"scope={scope}"]
    parts.extend(f"{key}={value}" for key, value in fields)
    parts.append(f"calls={summary['calls']}")
    parts.append(f"missing_calls={summary['missing_calls']}")
    parts.append(f"partial_calls={summary['partial_calls']}")
    parts.append(f"steps_missing={summary['steps_missing']}")
    parts.append("models=" + (",".join(summary["models"]) if summary["models"] else "missing"))
    ordered = list(STANDARD) + sorted(name for name in summary["names"] if name not in STANDARD)
    for name in ordered:
        if name not in summary["sums"]:
            parts.append(f"{name}=missing")
            continue
        parts.append(f"{name}={number_text(summary['sums'][name])}")
        parts.append(f"{name}_missing={summary['lacked'].get(name, 0)}")
    return " ".join(parts)


def group(records, key_fn):
    grouped = {}
    for record in records:
        grouped.setdefault(key_fn(record), []).append(record)
    return grouped


def report_lines(records, scopes, empty_run=None):
    lines = []
    if not records:
        if "run" in scopes and empty_run:
            lines.append(render("run", empty_run, []))
        if "grader" in scopes:
            lines.append(render("grader", [("major", "all")], []))
        if "total" in scopes:
            lines.append(render("total", [], []))
        return lines
    if "run" in scopes:
        grouped = group(records, lambda record: (str(record.get("major") or "-"), str(record.get("scenario") or "-"), int(record.get("run") or 0)))
        for major, scenario, run in sorted(grouped):
            lines.append(render("run", [("major", major), ("scenario", scenario), ("run", run)], grouped[(major, scenario, run)]))
    if "scenario" in scopes:
        grouped = group(records, lambda record: (str(record.get("major") or "-"), str(record.get("scenario") or "-")))
        for major, scenario in sorted(grouped):
            lines.append(render("scenario", [("major", major), ("scenario", scenario)], grouped[(major, scenario)]))
    if "major" in scopes:
        grouped = group(records, lambda record: str(record.get("major") or "-"))
        for major in sorted(grouped):
            lines.append(render("major", [("major", major)], grouped[major]))
    if "grader" in scopes:
        majors = sorted({str(record.get("major") or "-") for record in records})
        graders = [record for record in records if record.get("role") == "grader"]
        by_major = group(graders, lambda record: str(record.get("major") or "-"))
        for major in majors:
            lines.append(render("grader", [("major", major)], by_major.get(major, [])))
        lines.append(render("grader", [("major", "all")], graders))
    if "total" in scopes:
        lines.append(render("total", [], records))
    return lines


def load_records(paths):
    records = []
    for path in paths:
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            record = json.loads(line)
            if isinstance(record, dict):
                records.append(record)
    return records


def jsonl_paths(root: Path):
    return sorted(path for path in root.rglob("tokens.jsonl") if path.is_file())


def write_record(path: Path, record):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n")


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Record and total OpenCode eval token usage.")
    parser.add_argument("command", choices=("record", "report"))
    parser.add_argument("--jsonl")
    parser.add_argument("--stdout")
    parser.add_argument("--root")
    parser.add_argument("--role", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--call", default="")
    parser.add_argument("--major", default="")
    parser.add_argument("--scenario", default="")
    parser.add_argument("--run", default="")
    parser.add_argument("--scopes", default=",".join(SCOPES))
    return parser.parse_args(argv)


def scopes_of(text):
    scopes = [part.strip() for part in text.split(",") if part.strip()]
    unknown = [scope for scope in scopes if scope not in SCOPES]
    if unknown:
        raise SystemExit(f"unknown EVAL_TOKENS scope: {', '.join(unknown)}")
    return scopes


def main(argv):
    args = parse_args(argv)
    if args.command == "record":
        if not args.jsonl or not args.stdout or not args.role or not args.call:
            raise SystemExit("record needs --jsonl, --stdout, --role, and --call")
        record = parse_call(
            Path(args.stdout),
            args.role,
            args.model,
            args.call,
            args.major,
            args.scenario,
            args.run,
        )
        write_record(Path(args.jsonl), record)
        return 0
    scopes = scopes_of(args.scopes)
    paths = []
    if args.root:
        paths.extend(jsonl_paths(Path(args.root)))
    if args.jsonl:
        paths.append(Path(args.jsonl))
    records = load_records(paths) if paths else []
    empty_run = None
    if args.major or args.scenario or args.run:
        empty_run = []
        if args.major:
            empty_run.append(("major", args.major))
        if args.scenario:
            empty_run.append(("scenario", args.scenario))
        if args.run:
            empty_run.append(("run", args.run))
    for line in report_lines(records, scopes, empty_run):
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
