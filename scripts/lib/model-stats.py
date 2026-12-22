#!/usr/bin/env python3
"""Record per-call model statistics from OpenCode JSON output.

Harness scripts that run OpenCode pass caller labels (script, scenario, run,
role, and any other key=value label) and the stdout of one `opencode run
--format json`. This module does not start a model and does not score the
reply. `record` appends one JSON object. `report` prints that JSONL, a
subtotal for each label, and a final total.

    python3 scripts/lib/model-stats.py record \
      --jsonl calls.jsonl --stdout call.out \
      --script live-test --scenario pong --run 1 --role reply \
      --model cursor/default --call reply --label major=2
    python3 scripts/lib/model-stats.py report --jsonl calls.jsonl

OpenCode 1.x and 2.x put usage on a step_finish event. Categories are input
(also read), output (also write), reasoning, cache_read, cache_write, and any
other numeric field. A call with no numeric usage is stored as usage "missing"
and is left out of every sum. A category OpenCode omits is not stored as zero.
Zero means OpenCode reported zero. `total` is the sum of input, output,
reasoning, cache_read, and cache_write for that call and for every subtotal.
A provider-reported total is stored as `reported_total` and is not the sum.

A compaction call stopped after the summary is written can pass --session-db
and --session-marker captured before the call. When stdout has no step_finish
usage, the latest new compaction row for that session is read. An assistant
row is never substituted.

OpenCode 2.x lets a plugin write the summary, and stores no token object when
the plugin returned none. Cursor reports no counters for its own summaries, so
those completed rows are usage "unreported": the host finished the call and has
nothing to add up. They are counted in unreported_calls, never as zero tokens
and never in missing_calls. A row that is running, failed, or has a token object
without numbers stays missing.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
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
PRIMARY = ("script", "scenario", "run", "role")
RESERVED = set(PRIMARY) | {"model", "call"}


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
    with path.open(encoding="utf-8", errors="replace") as handle:
        for line in handle:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(event, dict):
                yield event


STEP_FINISH = {"step_finish", "step-finish"}


def finish_count(path):
    return sum(is_kind(event, STEP_FINISH) for event in iter_events(path))


def wait_finish(path, before, seconds, pid):
    deadline = time.monotonic() + seconds
    while finish_count(path) <= before:
        if time.monotonic() >= deadline:
            return 1
        if pid:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return 0 if finish_count(path) > before else 1
        time.sleep(0.2)
    return 0


def parse_labels(items):
    labels = {}
    for item in items:
        if "=" not in item:
            raise SystemExit(f"MODEL_STATS label must be key=value: {item}")
        key, value = item.split("=", 1)
        key = key.strip()
        if not key or key in RESERVED:
            raise SystemExit(f"MODEL_STATS label key is reserved or empty: {key}")
        labels[key] = value
    return labels


def missing_names(categories):
    missing = [name for name in STANDARD if name not in categories]
    return missing


def computed_total(categories):
    """Sum of the five standard categories. An omitted category adds nothing."""
    total = 0
    seen = False
    for name in STANDARD:
        if name not in categories:
            continue
        seen = True
        total = add(total, categories[name])
    return total if seen else None


def store_computed_total(categories):
    computed = computed_total(categories)
    if computed is not None:
        categories["total"] = computed
    return computed


def take_reported_total(categories):
    return categories.pop("total", None)


def unreported_compaction(row):
    """True for a completed 2.x compaction the host stored without any token object."""
    return (isinstance(row, dict) and row.get("status") == "completed"
            and row.get("tokens") is None and row.get("usage") is None)


def parse_stdout(stdout: Path):
    starts = 0
    unreported = 0
    finishes = []
    reported = []
    for event in iter_events(stdout):
        named = event_model(event)
        if named:
            reported.append(named)
        if is_kind(event, {"step_start", "step-start"}):
            starts += 1
        # Only the transcript readers write this row. OpenCode's own JSON stream has no such event.
        if event.get("type") == "compaction" and unreported_compaction(event):
            unreported += 1
        if not is_kind(event, STEP_FINISH):
            continue
        categories = flatten(usage_dict(event) or {})
        finishes.append(categories or None)
    token_steps = [step for step in finishes if step]
    bare_finishes = sum(1 for step in finishes if step is None)
    steps_missing = max(0, starts - (len(token_steps) + bare_finishes)) + bare_finishes
    categories = {}
    reported_parts = []
    for step in token_steps:
        reported_value = take_reported_total(step)
        if reported_value is not None:
            reported_parts.append(reported_value)
        for name, number in step.items():
            categories[name] = add(categories[name], number) if name in categories else number
    store_computed_total(categories)
    reported_total = None
    for part in reported_parts:
        reported_total = part if reported_total is None else add(reported_total, part)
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
    elif unreported and not steps_missing:
        usage = "unreported"
    else:
        usage = "missing"
    return {
        "categories": categories,
        "missing_categories": missing,
        "reported_models": list(dict.fromkeys(reported)),
        "source": "stdout",
        "steps": len(token_steps),
        "steps_missing": steps_missing,
        "usage": usage,
        "reported_total": reported_total,
    }


def compaction_tokens(db: Path, host_major: str, session_marker: str):
    """Last compaction row only. Assistant usage is a different call."""
    if host_major != "2" or not db.is_file():
        return None, "no-compaction-row", None
    try:
        connection = sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)
    except sqlite3.Error:
        return None, "no-compaction-row", None
    try:
        try:
            session, previous = json.loads(session_marker)
            row = connection.execute(
                """select data from session_message
                   where session_id=? and type='compaction' and (? is null or seq>?)
                   order by seq desc limit 1""",
                (session, previous, previous),
            ).fetchone()
        except sqlite3.Error:
            return None, "no-compaction-row", None
    finally:
        connection.close()
    if row is None:
        return None, "no-compaction-row", None
    raw = row[0]
    try:
        data = json.loads(raw) if isinstance(raw, str) else {}
    except json.JSONDecodeError:
        return None, "no-tokens", None
    if unreported_compaction(data):
        return None, "unreported", None
    tokens = data.get("tokens") if isinstance(data, dict) else None
    if not isinstance(tokens, dict):
        usage = data.get("usage") if isinstance(data, dict) else None
        tokens = usage if isinstance(usage, dict) else None
    if not isinstance(tokens, dict):
        return None, "no-tokens", None
    categories = flatten(tokens)
    if not categories:
        return None, "no-tokens", None
    reported = take_reported_total(categories)
    if not categories:
        return None, "no-tokens", reported
    store_computed_total(categories)
    return categories, "used", reported


def apply_session(parsed, db_text, host_major, session_marker):
    if not db_text or parsed["usage"] != "missing":
        return parsed
    categories, note, reported = compaction_tokens(Path(db_text), host_major, session_marker)
    parsed["session_usage"] = note
    if note == "unreported":
        parsed["source"] = "session"
        parsed["steps_missing"] = 0
        parsed["usage"] = "unreported"
        return parsed
    if not categories:
        return parsed
    parsed["categories"] = categories
    parsed["missing_categories"] = missing_names(categories)
    parsed["source"] = "session"
    parsed["steps"] = 1
    parsed["steps_missing"] = 0
    parsed["usage"] = "partial" if parsed["missing_categories"] else "present"
    if reported is not None:
        parsed["reported_total"] = reported
    return parsed


def build_record(stdout, script, scenario, run, role, model, call, labels, session_db, host_major, session_marker):
    parsed = apply_session(parse_stdout(Path(stdout)), session_db, host_major, session_marker)
    record = {
        "call": call,
        "categories": parsed["categories"],
        "labels": labels,
        "missing_categories": parsed["missing_categories"],
        "model": model,
        "reported_models": parsed["reported_models"],
        "role": role,
        "run": str(run),
        "scenario": scenario,
        "script": script,
        "source": parsed["source"],
        "steps": parsed["steps"],
        "steps_missing": parsed["steps_missing"],
        "usage": parsed["usage"],
    }
    if "session_usage" in parsed:
        record["session_usage"] = parsed["session_usage"]
    if parsed.get("reported_total") is not None:
        record["reported_total"] = parsed["reported_total"]
    return record


def number_text(value):
    value = as_number(value)
    return str(value)


def summarize(records):
    present = [record for record in records if record.get("usage") not in ("missing", "unreported")]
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
        "unreported_calls": sum(1 for record in records if record.get("usage") == "unreported"),
        "steps_missing": sum(int(record.get("steps_missing") or 0) for record in records),
        "models": models,
        "names": names,
        "sums": sums,
        "lacked": lacked,
    }


def render(scope, fields, records):
    summary = summarize(records)
    parts = ["MODEL_STATS", f"scope={scope}"]
    parts.extend(f"{key}={value}" for key, value in fields)
    parts.append(f"calls={summary['calls']}")
    parts.append(f"missing_calls={summary['missing_calls']}")
    parts.append(f"partial_calls={summary['partial_calls']}")
    parts.append(f"unreported_calls={summary['unreported_calls']}")
    parts.append(f"steps_missing={summary['steps_missing']}")
    parts.append("models=" + (",".join(summary["models"]) if summary["models"] else "missing"))
    ordered = list(STANDARD) + sorted(
        name for name in summary["names"] if name not in STANDARD and name != "total"
    ) + ["total"]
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


def extra_keys(records):
    found = []
    seen = set()
    for record in records:
        labels = record.get("labels") or {}
        if not isinstance(labels, dict):
            continue
        for key in labels:
            if key in seen:
                continue
            seen.add(key)
            found.append(key)
    return sorted(found)


def report_lines(records):
    lines = [record_line(record) for record in records]
    for key in PRIMARY:
        grouped = group(records, lambda record, key=key: str(record.get(key) or "-"))
        for value in sorted(grouped):
            lines.append(render(key, [(key, value)], grouped[value]))
    for key in extra_keys(records):
        grouped = {}
        for record in records:
            labels = record.get("labels") or {}
            if not isinstance(labels, dict) or key not in labels:
                continue
            grouped.setdefault(str(labels[key]), []).append(record)
        for value in sorted(grouped):
            lines.append(render(key, [(key, value)], grouped[value]))
    lines.append(render("total", [], records))
    return lines


def record_line(record):
    payload = json.dumps(record, sort_keys=True, separators=(",", ":"))
    return f"MODEL_STATS record={payload}"


def load_records(paths):
    records = []
    for path in paths:
        if not path.is_file():
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            record = json.loads(line)
            if isinstance(record, dict):
                records.append(record)
    return records


def jsonl_paths(root: Path):
    return sorted(path for path in root.rglob("model-stats.jsonl") if path.is_file())


def write_record(path: Path, record):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n")


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Record OpenCode model-call statistics.")
    parser.add_argument("command", choices=("record", "report", "finish-count", "wait-finish"))
    parser.add_argument("--jsonl")
    parser.add_argument("--stdout")
    parser.add_argument("--root")
    parser.add_argument("--script", default="")
    parser.add_argument("--scenario", default="")
    parser.add_argument("--run", default="")
    parser.add_argument("--role", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--call", default="")
    parser.add_argument("--label", action="append", default=[])
    parser.add_argument("--session-db", default="")
    parser.add_argument("--host-major", default="")
    parser.add_argument("--session-marker", default="")
    parser.add_argument("--before", type=int, default=0)
    parser.add_argument("--seconds", type=float, default=0)
    parser.add_argument("--pid", type=int, default=0)
    return parser.parse_args(argv)


def main(argv):
    args = parse_args(argv)
    if args.command in ("finish-count", "wait-finish"):
        if not args.stdout:
            raise SystemExit(f"{args.command} needs --stdout")
        if args.command == "wait-finish":
            return wait_finish(Path(args.stdout), args.before, args.seconds, args.pid)
        print(finish_count(Path(args.stdout)))
        return 0
    if args.command == "record":
        if not args.jsonl or not args.stdout or not args.script or not args.role or not args.call:
            raise SystemExit("record needs --jsonl, --stdout, --script, --role, and --call")
        if args.session_db and not args.session_marker:
            raise SystemExit("--session-db needs --session-marker")
        record = build_record(
            args.stdout,
            args.script,
            args.scenario,
            args.run,
            args.role,
            args.model,
            args.call,
            parse_labels(args.label),
            args.session_db,
            args.host_major,
            args.session_marker,
        )
        write_record(Path(args.jsonl), record)
        return 0
    paths = []
    if args.root:
        paths.extend(jsonl_paths(Path(args.root)))
    if args.jsonl:
        paths.append(Path(args.jsonl))
    records = load_records(paths) if paths else []
    for line in report_lines(records):
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
