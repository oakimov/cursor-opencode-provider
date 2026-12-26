#!/usr/bin/env python3
"""Show, approve, or post a pull-request review.

show prints the payload and does not call GitHub.
approve records a local approval of those exact bytes and that head.
deny records a local refusal. post with a denial, or with no approval,
does not call GitHub.
post re-reads the approval after it takes the publication lock, and again
after each read-only lookup. That read must be the same pull request,
head, identity, preview digest, and approval generation. A denial or a
different approval is not sent, even when the replacement is valid by
itself. After the reviews lookup, and immediately before it sends, post
reads the pull request again and then re-reads that pinned operation.
Without --token-env, it mints a GitHub App installation token and reads
the approval once more. The review author is that app's bot. A client
secret and the ambient gh login are not used.
--token-env NAME instead reads a GitHub personal access token (ghp_ or
github_pat_) from the environment variable NAME and uses that token for
review creation/updates and resolveReviewThread. The token value is never taken
from the command line. A moved base or head is not sent; refresh the
review and approve it again.
A push after that read can still land on the approved commit. A request
that was already sent is not cancelled. A send that does not confirm
delivery is not repeated. A confirmed review id is delivery. A later post
returns that review, or stops when it is not visible, and does not send
another. render checks a structured result and writes the COMMENT payload.
approve and post take that payload file, the same file show froze.
bind records the pull request's base and head. An incomplete result is
not published. post keeps the returned ids.
Structured re-reviews classify every open thread. Approved fixed/refuted
thread actions run only after a confirmed review, with discussion snapshots,
revision/approval checks, and resolved readback. Replies remain proposals.
An optional update target edits the existing stamped COMMENT review summary
in place, after checking its author and original body digest. The same preview
approval and delivery-recovery gates apply; updates never create a fallback post.
"""

from __future__ import annotations

import argparse
import base64
import fcntl
import hashlib
import http.client
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

MARKER = re.compile(r"<!-- cursor-review:([0-9a-f]{64}) -->")
OPERATOR_HEADING = "GitHub actions after approval (replies remain proposals):"
# Values, not the public names of settings. A sentence that names
# CURSOR_API_KEY or copilot.totalNanoAiu is a review comment, not a secret.
SECRET = re.compile(
    r"(?:crsr|grok)_[A-Za-z0-9]|gh[pousr]_[A-Za-z0-9]|github_pat_[A-Za-z0-9]|x-access-token|"
    r"AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|"
    r"sk-[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]+",
    re.IGNORECASE,
)
# Home-relative paths and any absolute path, including a Markdown label, an
# angle-bracket file URL, and a path written directly after a colon.
# A public URL is not one: the slash in https:// is followed by another
# slash, and later path segments follow a slash or a host character.
ABSOLUTE = re.compile(
    r"(?:^|[\s\"'`=(\[:<])~(?:/|[A-Za-z0-9_.-]+/)|"
    r"(?:^|[\s\"'`=(\[:<])/(?!/)[^\s\"'`<>|)\]}]+|"
    r"(?:^|[\s\"'`=(\[<])[A-Za-z]:[\\/]|"
    r"(?:^|[\s\"'`=(\[<])file://"
)
PROVEN_REJECTION = re.compile(
    r"\bHTTP\s+4\d\d\b|validation failed|resource not accessible by integration",
    re.IGNORECASE,
)
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
SESSION = re.compile(r"\bbc-[0-9a-f-]{8,}\b|\bses_[A-Za-z0-9]")
BILLING = re.compile(r"credit balance|account balance", re.IGNORECASE)
DIGEST = re.compile(r"^[0-9a-f]{64}$")
GREPTILE_ACCOUNT = re.compile(r"greptile.{0,40}(credit|token|billing|account)|"
                              r"(credit|token|billing).{0,40}greptile", re.IGNORECASE)
SHA = re.compile(r"^[0-9a-f]{40}$")
NAME = re.compile(r"^[A-Za-z0-9_.-]+$")


def load_payload(path: Path) -> tuple[bytes, dict]:
    raw = path.read_bytes()
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError) as error:
        raise SystemExit(f"Payload is not JSON: {error}") from error
    if not isinstance(payload, dict):
        raise SystemExit("Payload must be a JSON object.")
    return raw, payload


def strings_of(value: object):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield from strings_of(key)
            yield from strings_of(item)
    elif isinstance(value, list):
        for item in value:
            yield from strings_of(item)


def scan(raw: bytes, payload: dict) -> list[str]:
    problems: list[str] = []
    texts = [raw.decode("utf-8", errors="replace"), *strings_of(payload)]
    checks = (
        (SECRET, "secret or credential"),
        (ABSOLUTE, "absolute local path"),
        (EMAIL, "email address"),
        (SESSION, "session identifier"),
        (BILLING, "billing detail"),
        (GREPTILE_ACCOUNT, "Greptile account detail"),
    )
    for text in texts:
        for pattern, label in checks:
            if pattern.search(text):
                problems.append(label)
    return sorted(set(problems))


def identity_of(payload: dict) -> str:
    body = payload.get("body")
    if not isinstance(body, str):
        body = ""
    stripped = MARKER.sub("", body).strip()
    material = {
        "owner": payload.get("owner"),
        "repo": payload.get("repo"),
        "pull": payload.get("pull"),
        "base": payload.get("base"),
        "head": payload.get("head"),
        "runtime": payload.get("runtime"),
        "event": "COMMENT",
        "body": stripped,
        "comments": payload.get("comments", []),
        "result": payload.get("result"),
    }
    if "evidence" in payload:
        material["evidence"] = payload["evidence"]
    if "update" in payload:
        material["update"] = payload["update"]
    if "supersede" in payload:
        material["supersede"] = payload["supersede"]
    encoded = json.dumps(material, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


RESULT_KEYS = {
    "owner", "repo", "pull", "base", "head", "runtime", "outcome",
    "checks", "limitations", "diff", "prior", "findings", "mutations", "update", "supersede", "externalFixes",
}
FINDING_KEYS = {
    "id", "severity", "rule", "title", "explanation", "trigger",
    "consequence", "evidence", "verification", "path", "line", "side", "comment",
}
OUTCOMES = {"findings", "clean", "incomplete"}
CHECK_STATUS = {"passed", "failed", "skipped", "unavailable"}
PRIOR_STATUS = {"still_present", "fixed", "refuted", "regressed", "unverified"}
RESOLVED_STATUS = {"fixed", "refuted"}
THREAD_ID = re.compile(r"^PRRT_[A-Za-z0-9_-]+$")
EVIDENCE = {"reproduced", "source", "unverified"}
SEVERITY_LABEL = {"high": "High", "medium": "Medium", "low": "Low"}
TOKEN = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
RULES_PATH = Path(__file__).resolve().parent.parent / ".greptile" / "config.json"


def relative_path(value: object) -> bool:
    return (
        isinstance(value, str)
        and bool(value)
        and not value.startswith("/")
        and "\\" not in value
        and all(part not in ("", ".", "..") for part in value.split("/"))
    )


def rule_severity() -> dict[str, str] | None:
    try:
        data = json.loads(RULES_PATH.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None
    rules = data.get("rules") if isinstance(data, dict) else None
    if not isinstance(rules, list):
        return None
    found: dict[str, str] = {"nit": "low", "important": "medium", "blocker": "high"}
    for rule in rules:
        if not isinstance(rule, dict):
            return None
        identifier = rule.get("id")
        severity = rule.get("severity")
        if not isinstance(identifier, str) or severity not in SEVERITY_LABEL:
            return None
        found[identifier] = severity
    return found


def text_field(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def validate_update(value: object) -> list[str]:
    if not isinstance(value, dict) or set(value) != {"review", "author", "bodySha256"}:
        return ["update"]
    if any(not isinstance(value[key], int) or isinstance(value[key], bool) or value[key] < 1
           for key in ("review", "author")):
        return ["update"]
    if not isinstance(value["bodySha256"], str) or not DIGEST.fullmatch(value["bodySha256"]):
        return ["update"]
    return []


def withheld_by_failure(check: dict, checks: list) -> bool:
    """Whether a live check did not run because the revision failed its isolated check.

    That check hands over the key only when it passes, so a revision with a
    defect that fails it can never have the live evidence. Its findings can
    still be published. A failure attributed to the baseline or the environment
    is not the revision's: those have to be solved and the live check run.
    """
    return (
        check.get("withheldBy") == "isolated-check"
        and check.get("status") == "unavailable"
        and "exitCode" not in check
        and check.get("name") in (
            "live-test", "live-compaction", "live-shell", "live-switch", "live-image",
            "live-read", "live-error", "live-mcp", "narration-eval",
        )
        and any(
            isinstance(other, dict) and other.get("name") == "isolated-check"
            and other.get("status") == "failed" and other.get("exitCode") == 1 and "failure" not in other
            for other in checks
        )
    )


def validate_result(result: dict, *, require_commands: bool = False, require_inline: bool = False) -> list[str]:
    problems: list[str] = []
    extra = sorted(set(result) - RESULT_KEYS)
    if extra:
        problems.append("result.keys")
    if "update" in result:
        problems.extend(validate_update(result["update"]))
    if "supersede" in result:
        # Every re-review updates the one summary. A new head does not get a second one.
        problems.append("supersede")
    if not isinstance(result.get("owner"), str) or not NAME.fullmatch(result.get("owner", "")):
        problems.append("owner")
    if not isinstance(result.get("repo"), str) or not NAME.fullmatch(result.get("repo", "")):
        problems.append("repo")
    pull = result.get("pull")
    if not isinstance(pull, int) or isinstance(pull, bool) or pull < 1:
        problems.append("pull")
    for field in ("base", "head"):
        value = result.get(field)
        if not isinstance(value, str) or not SHA.fullmatch(value):
            problems.append(field)
    if result.get("runtime") != "linux":
        problems.append("runtime")
    outcome = result.get("outcome")
    if outcome not in OUTCOMES:
        problems.append("outcome")
    rules = rule_severity()
    if rules is None:
        problems.append("rules")
        rules = {}
    checks = result.get("checks")
    diff_status = None
    adversarial_status = None
    if not isinstance(checks, list) or not checks:
        problems.append("checks")
        checks = []
    else:
        seen: set[str] = set()
        for index, check in enumerate(checks):
            if (
                not isinstance(check, dict)
                or not {"name", "status", "detail"} <= set(check)
                or set(check) - {"name", "status", "detail", "exitCode", "failure", "withheldBy"}
            ):
                problems.append(f"checks[{index}]")
                continue
            name = check.get("name")
            if not isinstance(name, str) or not TOKEN.fullmatch(name) or name in seen:
                problems.append(f"checks[{index}].name")
            else:
                seen.add(name)
            if check.get("status") not in CHECK_STATUS:
                problems.append(f"checks[{index}].status")
            if not text_field(check.get("detail")):
                problems.append(f"checks[{index}].detail")
            if "exitCode" in check:
                code = check["exitCode"]
                if (
                    not isinstance(code, int) or isinstance(code, bool)
                    or check.get("status") == "skipped"
                    or (check.get("status") == "passed" and code != 0)
                    or (check.get("status") == "failed" and code == 0)
                ):
                    problems.append(f"checks[{index}].exitCode")
            if "failure" in check:
                failure = check["failure"]
                if (
                    not isinstance(failure, dict)
                    or set(failure) != {"cause", "evidence"}
                    or failure.get("cause") not in ("baseline", "environment")
                    or not text_field(failure.get("evidence"))
                    or check.get("status") != "failed"
                    or "exitCode" not in check
                    or name in {"diff", "adversarial"}
                ):
                    problems.append(f"checks[{index}].failure")
            if "withheldBy" in check and not withheld_by_failure(check, checks):
                problems.append(f"checks[{index}].withheldBy")
            if name == "diff":
                diff_status = check.get("status")
            if name == "adversarial":
                adversarial_status = check.get("status")
    if diff_status is None:
        problems.append("checks.diff")
    if require_commands and outcome in {"clean", "findings"}:
        isolated = [check for check in checks if isinstance(check, dict) and check.get("name") == "isolated-check"]
        if not isolated or not isinstance(isolated[0].get("exitCode"), int) or isinstance(isolated[0].get("exitCode"), bool):
            problems.append("checks.isolated-check.exitCode")
    # Passing tests is supporting evidence, not an independent review. Keep
    # the reviewer's branch/state analysis explicit in publishable results.
    if outcome in {"clean", "findings"} and adversarial_status not in {"passed", "skipped"}:
        problems.append("checks.adversarial")
    limitations = result.get("limitations")
    if not isinstance(limitations, list):
        problems.append("limitations")
    elif any(not text_field(item) for item in limitations):
        problems.append("limitations")
    anchors: set[tuple] = set()
    diff = result.get("diff")
    if not isinstance(diff, list):
        problems.append("diff")
        diff = []
    else:
        for index, anchor in enumerate(diff):
            if not isinstance(anchor, dict) or set(anchor) != {"path", "line", "side"}:
                problems.append(f"diff[{index}]")
                continue
            if not relative_path(anchor.get("path")):
                problems.append(f"diff[{index}].path")
            line = anchor.get("line")
            if not isinstance(line, int) or isinstance(line, bool) or line < 1:
                problems.append(f"diff[{index}].line")
            if anchor.get("side") not in ("LEFT", "RIGHT"):
                problems.append(f"diff[{index}].side")
            key = (anchor.get("path"), anchor.get("line"), anchor.get("side"))
            if key in anchors:
                problems.append(f"diff[{index}]")
            anchors.add(key)
    findings = result.get("findings")
    finding_ids: set[str] = set()
    signatures: set[tuple] = set()
    if not isinstance(findings, list):
        problems.append("findings")
        findings = []
    else:
        low = 0
        for index, finding in enumerate(findings):
            if not isinstance(finding, dict) or not set(finding) <= FINDING_KEYS:
                problems.append(f"findings[{index}]")
                continue
            identifier = finding.get("id")
            if not isinstance(identifier, str) or not TOKEN.fullmatch(identifier) or identifier in finding_ids:
                problems.append(f"findings[{index}].id")
            else:
                finding_ids.add(identifier)
            severity = finding.get("severity")
            rule = finding.get("rule")
            if not isinstance(rule, str) or rule not in rules:
                problems.append(f"findings[{index}].rule")
            elif severity != rules.get(rule):
                problems.append(f"findings[{index}].severity")
            if severity == "low":
                low += 1
            for field in ("title", "explanation", "trigger", "consequence"):
                if not text_field(finding.get(field)):
                    problems.append(f"findings[{index}].{field}")
            if finding.get("evidence") not in EVIDENCE:
                problems.append(f"findings[{index}].evidence")
            if "verification" in finding and not text_field(finding.get("verification")):
                problems.append(f"findings[{index}].verification")
            if "comment" in finding:
                binding = finding["comment"]
                if (not isinstance(binding, dict) or set(binding) != {"id", "author", "bodySha256", "thread", "repliesSha256"}
                        or any(type(binding.get(key)) is not int or binding[key] < 1 for key in ("id", "author"))
                        or not isinstance(binding.get("bodySha256"), str) or not DIGEST.fullmatch(binding["bodySha256"])
                        or not isinstance(binding.get("thread"), str) or not THREAD_ID.fullmatch(binding["thread"])
                        or not isinstance(binding.get("repliesSha256"), str) or not DIGEST.fullmatch(binding["repliesSha256"])
                        or not isinstance(result.get("update"), dict)
                        or binding.get("author") != result["update"].get("author")):
                    problems.append(f"findings[{index}].comment")
                if (finding.get("path"), finding.get("line"), finding.get("side")) not in anchors:
                    problems.append(f"findings[{index}].comment.anchor")
            if require_inline:
                prior = result.get("prior")
                earlier = [item for item in prior if isinstance(item, dict) and item.get("id") == identifier] if isinstance(prior, list) else []
                if (earlier and "#discussion_r" in str(earlier[0].get("source"))
                        and (finding.get("path"), finding.get("line"), finding.get("side")) in anchors):
                    binding = finding.get("comment")
                    expected = f"https://github.com/{result.get('owner')}/{result.get('repo')}/pull/{result.get('pull')}#discussion_r{binding.get('id')}" if isinstance(binding, dict) else None
                    if expected != earlier[0].get("source"):
                        problems.append(f"findings[{index}].comment.prior")
            located = "path" in finding or "line" in finding or "side" in finding
            if located and ("path" not in finding or "line" not in finding or "side" not in finding):
                problems.append(f"findings[{index}].path")
            elif located:
                if not relative_path(finding.get("path")):
                    problems.append(f"findings[{index}].path")
                line = finding.get("line")
                if not isinstance(line, int) or isinstance(line, bool) or line < 1:
                    problems.append(f"findings[{index}].line")
                if finding.get("side") not in ("LEFT", "RIGHT"):
                    problems.append(f"findings[{index}].side")
                signature = ("anchored", rule, finding.get("path"), finding.get("line"), finding.get("side"))
            else:
                signature = ("summary", rule, finding.get("title"))
            if signature in signatures:
                problems.append(f"findings[{index}]")
            signatures.add(signature)
        if low > 5:
            problems.append("nits")
    external_fixes = result.get("externalFixes", [])
    if not isinstance(external_fixes, list):
        problems.append("externalFixes")
    else:
        seen_fixes: set[tuple[str, str]] = set()
        for index, fix in enumerate(external_fixes):
            if (not isinstance(fix, dict) or set(fix) != {"finding", "revision", "detail"}
                    or not isinstance(fix.get("finding"), str) or fix["finding"] not in finding_ids
                    or not isinstance(fix.get("revision"), str) or not SHA.fullmatch(fix["revision"])
                    or fix["revision"] == result.get("head") or not text_field(fix.get("detail"))):
                problems.append(f"externalFixes[{index}]")
                continue
            pair = (fix["finding"], fix["revision"])
            if pair in seen_fixes:
                problems.append(f"externalFixes[{index}]")
            seen_fixes.add(pair)
    prior = result.get("prior")
    if not isinstance(prior, list):
        problems.append("prior")
        prior = []
    else:
        seen_prior: set[str] = set()
        for index, item in enumerate(prior):
            if not isinstance(item, dict) or set(item) != {"id", "status", "source", "note"}:
                problems.append(f"prior[{index}]")
                continue
            identifier = item.get("id")
            status = item.get("status")
            if not isinstance(identifier, str) or not TOKEN.fullmatch(identifier) or identifier in seen_prior:
                problems.append(f"prior[{index}].id")
            else:
                seen_prior.add(identifier)
            if status not in PRIOR_STATUS:
                problems.append(f"prior[{index}].status")
            if not text_field(item.get("source")) or not text_field(item.get("note")):
                problems.append(f"prior[{index}]")
            present = isinstance(identifier, str) and identifier in finding_ids
            if status in {"still_present", "regressed"} and not present:
                problems.append(f"prior[{index}].status")
            if status in {*RESOLVED_STATUS, "unverified"} and present:
                problems.append(f"prior[{index}].status")
    mutations = result.get("mutations")
    if not isinstance(mutations, list):
        problems.append("mutations")
    else:
        resolved_prior: set[str] = set()
        resolved_threads: set[str] = set()
        for index, item in enumerate(mutations):
            if not isinstance(item, dict):
                problems.append(f"mutations[{index}]")
                continue
            keys = {"action", "thread", "body", "evidence"}
            if item.get("action") == "resolve":
                keys |= {"finding", "snapshot"}
            if set(item) != keys:
                problems.append(f"mutations[{index}]")
            if item.get("action") not in {"reply", "resolve"}:
                problems.append(f"mutations[{index}].action")
            if not text_field(item.get("thread")) or not text_field(item.get("body")) or not text_field(item.get("evidence")):
                problems.append(f"mutations[{index}]")
            if item.get("action") == "resolve":
                identifier = item.get("finding")
                thread = item.get("thread")
                previous = next((old for old in prior if isinstance(old, dict) and old.get("id") == identifier), None)
                if not isinstance(identifier, str) or identifier in resolved_prior or not previous or previous.get("status") not in RESOLVED_STATUS:
                    problems.append(f"mutations[{index}].finding")
                else:
                    resolved_prior.add(identifier)
                if not isinstance(thread, str) or not THREAD_ID.fullmatch(thread) or thread in resolved_threads:
                    problems.append(f"mutations[{index}].thread")
                else:
                    resolved_threads.add(thread)
                if not isinstance(item.get("snapshot"), str) or not DIGEST.fullmatch(item["snapshot"]):
                    problems.append(f"mutations[{index}].snapshot")
        for index, item in enumerate(prior):
            if isinstance(item, dict) and item.get("status") in RESOLVED_STATUS and isinstance(item.get("source"), str):
                if "#discussion_r" in item["source"] and item.get("id") not in resolved_prior:
                    problems.append(f"prior[{index}].resolution")
    if outcome == "clean" and (
        findings
        or any(item.get("status") not in RESOLVED_STATUS for item in prior if isinstance(item, dict))
        or any(
            check.get("status") == "unavailable"
            or (check.get("status") == "failed" and "failure" not in check)
            for check in checks if isinstance(check, dict)
        )
        or diff_status != "passed"
    ):
        problems.append("outcome")
    if outcome == "findings" and (
        not findings
        or any(
            check.get("status") == "unavailable" and not withheld_by_failure(check, checks)
            for check in checks if isinstance(check, dict)
        )
        or diff_status != "passed"
    ):
        problems.append("outcome")
    if outcome == "incomplete" and diff_status is None:
        problems.append("outcome")
    return problems


def finding_text(finding: dict, *, located: bool) -> str:
    lines = [
        f"{SEVERITY_LABEL[finding['severity']]}: {finding['title'].strip()}",
        "",
        finding["explanation"].strip(),
        "",
        f"Trigger: {finding['trigger'].strip()}",
        f"Impact: {finding['consequence'].strip()}",
        f"Evidence: {finding['evidence']}",
    ]
    verification = finding.get("verification")
    if isinstance(verification, str) and verification.strip():
        lines.extend(["", f"Verify: {verification.strip()}"])
    lines.extend(["", f"Rule: {finding['rule']}"])
    if not located and finding.get("path"):
        lines.extend(["", f"Location: {finding['path']}:{finding['line']} {finding['side']}"])
    return "\n".join(lines)


def review_trailer(result: dict) -> str:
    """The closing lines every rendered summary ends with."""
    return (
        f"\n\nRuntime: {result.get('runtime')}.\n"
        f"Reviewed {result.get('owner')}/{result.get('repo')}#{result.get('pull')} at {result.get('head')}.\n"
    )


def legacy_plan_text(result: dict) -> str:
    """The publication-plan block historical public_review appended before the trailer.

    Reply and evidence text are inserted unchanged, including internal blank lines.
    """
    mutations = result.get("mutations")
    if not isinstance(mutations, list) or not mutations:
        return ""
    lines = [OPERATOR_HEADING]
    for item in mutations:
        if not isinstance(item, dict):
            return ""
        action = item.get("action")
        thread = item.get("thread")
        detail = item.get("body")
        if action not in {"reply", "resolve"} or not isinstance(thread, str) or not isinstance(detail, str):
            return ""
        lines.append(f"- {action} {thread.strip()}: {detail.strip()}")
        if action == "resolve":
            evidence = item.get("evidence")
            if not isinstance(evidence, str):
                return ""
            lines.append(f"  Evidence: {evidence.strip()}")
    return "\n".join(lines)


def legacy_public_body(result: dict, *, inline_updates: bool) -> str:
    """The summary body public_review used to emit, plan included."""
    body, _comments = public_review(result, inline_updates=inline_updates)
    plan = legacy_plan_text(result)
    trailer = review_trailer(result)
    if not plan or not body.endswith(trailer):
        return body
    return f"{body[:-len(trailer)]}\n\n{plan}{trailer}"


def strip_operator_section(body: str, result: dict | None = None) -> str:
    """Remove a historical publication plan immediately before the runtime trailer.

    The plan is the exact block built from the saved mutations, so a multiline
    reply or evidence line and every later action leave with it. A body without
    that heading, or whose plan is not that exact block, is unchanged.
    """
    if OPERATOR_HEADING not in body or not isinstance(result, dict):
        return body
    plan = legacy_plan_text(result)
    trailer = review_trailer(result)
    if not plan:
        return body
    index = body.rfind(trailer)
    block = f"\n\n{plan}"
    start = index - len(block)
    if index < 0 or start < 0 or body[start:index] != block:
        return body
    return body[:start] + body[index:]


def posted_body(payload: dict) -> str:
    """The review text that may be sent to GitHub."""
    body = payload.get("body")
    if not isinstance(body, str):
        return ""
    result = payload.get("result")
    return strip_operator_section(body, result if isinstance(result, dict) else None)


def operator_plan(result: object) -> str:
    """Human-readable publication plan for the local preview. Never sent."""
    if not isinstance(result, dict):
        return ""
    mutations = result.get("mutations")
    if not isinstance(mutations, list) or not mutations:
        return ""
    lines = ["Local publication plan (not posted):", OPERATOR_HEADING]
    for item in mutations:
        if not isinstance(item, dict):
            continue
        action = item.get("action")
        thread = item.get("thread")
        detail = item.get("body")
        if not isinstance(action, str) or not isinstance(thread, str) or not isinstance(detail, str):
            continue
        lines.append(f"- {action} {thread.strip()}: {detail.strip()}")
        evidence = item.get("evidence")
        if action == "resolve" and isinstance(evidence, str):
            lines.append(f"  Evidence: {evidence.strip()}")
    lines.append("End of local publication plan.")
    return "\n".join(lines) + "\n"


def public_review(result: dict, *, inline_updates: bool = False) -> tuple[str, list[dict]]:
    # Legacy retained previews keep their exact summary-only update format.
    anchors = set() if "update" in result and not inline_updates else {
        (item["path"], item["line"], item["side"]) for item in result["diff"]
    }
    comments: list[dict] = []
    outside: list[dict] = []
    for finding in result["findings"]:
        key = (finding.get("path"), finding.get("line"), finding.get("side"))
        if finding.get("path") and key in anchors:
            comment = {
                "path": finding["path"],
                "line": finding["line"],
                "side": finding["side"],
                "body": finding_text(finding, located=True),
            }
            if inline_updates:
                comment["finding"] = finding["id"]
                comment["body"] += f"\n\n<!-- cursor-finding:{finding['id']} -->"
                if "comment" in finding:
                    comment["update"] = finding["comment"]
            comments.append(comment)
        else:
            outside.append(finding)
    # Comments carry the finding text. The summary keeps a count and any
    # finding that has no inline comment, including one outside the diff.
    count = len(result["findings"])
    if result["outcome"] == "clean":
        opening = "No actionable findings."
    elif result["outcome"] == "findings":
        opening = "1 actionable finding." if count == 1 else f"{count} actionable findings."
    else:
        opening = "The review is incomplete."
    lines = [opening, "", "Checks:"]
    for check in result["checks"]:
        exit_code = f" (exit {check['exitCode']})" if "exitCode" in check else ""
        lines.append(f"- {check['name']}: {check['status']}{exit_code}. {check['detail'].strip()}")
        if "failure" in check:
            failure = check["failure"]
            lines.append(f"  Failure cause: {failure['cause']}. {failure['evidence'].strip()}")
        if "withheldBy" in check:
            lines.append(f"  Not run, because {check['withheldBy']} failed on this revision.")
    if result["limitations"]:
        lines.extend(["", "Limitations:"])
        lines.extend(f"- {item.strip()}" for item in result["limitations"])
    if outside:
        lines.extend(["", "Findings:" if "update" in result else "Findings outside the current diff:"])
        for finding in outside:
            lines.extend(["", finding_text(finding, located=False)])
    if result.get("externalFixes"):
        lines.extend(["", "Fixes on other revisions (outside the reviewed head):"])
        for fix in result["externalFixes"]:
            lines.append(f"- {fix['finding']} at {fix['revision']}: {fix['detail'].strip()}")
    if result["prior"]:
        lines.extend(["", "Earlier findings:"])
        for item in result["prior"]:
            lines.append(f"- {item['id']} ({item['source'].strip()}): {item['status']}. {item['note'].strip()}")
    # Mutations are the operator's publication plan. show() prints them locally.
    # They must not be part of the body GitHub receives.
    lines.extend([
        "",
        f"Runtime: {result['runtime']}.",
        f"Reviewed {result['owner']}/{result['repo']}#{result['pull']} at {result['head']}.",
    ])
    return "\n".join(lines) + "\n", comments


def inline_comments_enabled(payload: dict) -> bool:
    evidence = payload.get("evidence")
    return isinstance(evidence, dict) and evidence.get("version") == 4


def publication_matches(payload: dict, raw: bytes | None = None) -> list[str]:
    if "result" not in payload:
        return []
    result = payload.get("result")
    if not isinstance(result, dict):
        return ["result"]
    inline_updates = inline_comments_enabled(payload)
    problems = validate_result(result, require_inline=inline_updates)
    if problems:
        return problems
    if result.get("outcome") == "incomplete":
        return ["incomplete"]
    for field in ("owner", "repo", "pull", "base", "head", "runtime"):
        if payload.get(field) != result.get(field):
            problems.append(field)
    if payload.get("update") != result.get("update"):
        problems.append("update")
    if payload.get("supersede") != result.get("supersede"):
        problems.append("supersede")
    body, comments = public_review(result, inline_updates=inline_updates)
    current = payload.get("body")
    if not isinstance(current, str):
        problems.append("body")
    else:
        visible = MARKER.sub("", current).strip()
        # A retained preview approved before the plan left the summary still
        # carries that exact historical body. Accept it without rewriting the
        # approved bytes; posted_body removes the plan before GitHub sees it.
        if visible != body.strip() and not (
            raw is not None
            and visible == legacy_public_body(result, inline_updates=inline_updates).strip()
            and retained_legacy(raw, payload)
        ):
            problems.append("body")
    if payload.get("comments") != comments:
        problems.append("comments")
    return problems


def interpret_pull(current: object, pull: int) -> tuple[object, object, bool]:
    if not isinstance(current, dict):
        return None, None, False
    number = current.get("number")
    if isinstance(number, bool) or not isinstance(number, int) or number != pull:
        return None, None, False
    head_obj = current.get("head")
    base_obj = current.get("base")
    head = head_obj.get("sha") if isinstance(head_obj, dict) else None
    base = base_obj.get("sha") if isinstance(base_obj, dict) else None
    if not isinstance(head, str) or not SHA.fullmatch(head):
        return None, None, False
    if not isinstance(base, str) or not SHA.fullmatch(base):
        return None, None, False
    return head, base, True


def target_url(url: object, owner: str, repo: str, pull: int) -> bool:
    if not isinstance(url, str) or not url:
        return False
    web = f"https://github.com/{owner}/{repo}/pull/{pull}"
    api = f"https://api.github.com/repos/{owner}/{repo}/pulls/{pull}/"
    return url.startswith(web + "#") or url.startswith(web + "/") or url.startswith(api)


def review_matches(review: dict, owner: str, repo: str, pull: int) -> bool:
    review_id = review.get("id")
    if not isinstance(review_id, int) or isinstance(review_id, bool) or review_id <= 0:
        return False
    # A same-PR discussion comment is not a submitted COMMENT review.
    return (
        review.get("html_url") == f"https://github.com/{owner}/{repo}/pull/{pull}#pullrequestreview-{review_id}"
        or review.get("url") == f"https://api.github.com/repos/{owner}/{repo}/pulls/{pull}/reviews/{review_id}"
    )


def validate(payload: dict, raw: bytes | None = None) -> list[str]:
    problems: list[str] = []
    if not isinstance(payload.get("owner"), str) or not NAME.fullmatch(payload["owner"]):
        problems.append("owner")
    if not isinstance(payload.get("repo"), str) or not NAME.fullmatch(payload["repo"]):
        problems.append("repo")
    pull = payload.get("pull")
    if not isinstance(pull, int) or isinstance(pull, bool) or pull < 1:
        problems.append("pull")
    for field in ("base", "head"):
        value = payload.get(field)
        if not isinstance(value, str) or not SHA.fullmatch(value):
            problems.append(field)
    if payload.get("runtime") != "linux":
        problems.append("runtime")
    if payload.get("event") != "COMMENT":
        problems.append("event")
    problems.extend(publication_matches(payload, raw))
    if "update" in payload:
        problems.extend(validate_update(payload["update"]))
        if payload.get("comments") and not inline_comments_enabled(payload):
            problems.append("update.comments")
    if "supersede" in payload and (validate_update(payload["supersede"]) or "update" in payload):
        problems.append("supersede")
    body = payload.get("body")
    if not isinstance(body, str) or not body.strip():
        problems.append("body")
    else:
        found = MARKER.findall(body)
        if found != [identity_of(payload)]:
            problems.append("marker")
    comments = payload.get("comments")
    if not isinstance(comments, list):
        problems.append("comments")
    else:
        for index, comment in enumerate(comments):
            if not isinstance(comment, dict):
                problems.append(f"comments[{index}]")
                continue
            if not relative_path(comment.get("path")):
                problems.append(f"comments[{index}].path")
            line = comment.get("line")
            if not isinstance(line, int) or isinstance(line, bool) or line < 1:
                problems.append(f"comments[{index}].line")
            if comment.get("side") not in ("LEFT", "RIGHT"):
                problems.append(f"comments[{index}].side")
            text = comment.get("body")
            if not isinstance(text, str) or not text.strip():
                problems.append(f"comments[{index}].body")
    return problems


def refuse_scan(raw: bytes, payload: dict) -> None:
    problems = scan(raw, payload)
    if problems:
        print("Refusing payload: " + ", ".join(problems), file=sys.stderr)
        raise SystemExit(3)


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def redact_secret(text: str) -> str:
    text = re.sub(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_.-]+", "[redacted]", text)
    text = re.sub(r"\bgithub_pat_[A-Za-z0-9_]+", "[redacted]", text)
    return re.sub(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", "[redacted]", text)


# Names passed to --token-env. The named variable is removed from gh's
# environment and its value is redacted from printed errors. The publication
# credential, once chosen, is what gh receives. The set is process-local;
# post, threads, and complete-resolutions are short-lived commands.
_hidden_env: set[str] = set()
# One credential for every gh call in this process: the --token-env PAT, or
# the App installation token. None until begin_publication selects it.
_publication_token: str | None = None
_publication_required = False
_publication_is_pat = False
ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
PERSONAL_ACCESS_TOKEN = re.compile(r"^(?:ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)$")


def env_label(name: str) -> str:
    if SECRET.search(name) or re.search(r"(?:ghp|gho|ghu|ghs|ghr|github_pat)_", name, re.IGNORECASE):
        return "The --token-env variable"
    return name


def personal_access_token(token_env: str) -> str:
    """Read a PAT from the named environment variable. Never print the value."""
    if not ENV_NAME.fullmatch(token_env or ""):
        refuse_publication(
            "--token-env needs the name of an environment variable, not the token. GitHub was not called."
        )
    value = os.environ.get(token_env)
    label = env_label(token_env)
    if value is None or not value.strip():
        refuse_publication(f"{label} is missing or empty. GitHub was not called.")
    token = value.strip()
    if PERSONAL_ACCESS_TOKEN.fullmatch(token) is None:
        refuse_publication(
            f"{label} must be a GitHub personal access token (ghp_ or github_pat_). GitHub was not called."
        )
    _hidden_env.add(token_env)
    return token


def refuse_publication(message: str) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(4)


def normalize_pem(value: str) -> bytes:
    text = value.strip().lstrip("\ufeff")
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        text = text[1:-1].strip()
    text = text.replace("\r\n", "\n")
    if "\\n" in text:
        text = text.replace("\\n", "\n")
    if not text.endswith("\n"):
        text += "\n"
    return text.encode()


def read_private_key() -> bytes:
    file_name = os.environ.get("REVIEW_APP_PRIVATE_KEY_FILE", "").strip()
    inline = os.environ.get("REVIEW_APP_PRIVATE_KEY", "")
    if file_name and inline.strip():
        refuse_publication(
            "Set only one of REVIEW_APP_PRIVATE_KEY and REVIEW_APP_PRIVATE_KEY_FILE. GitHub was not called."
        )
    if file_name:
        flags = os.O_RDONLY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            descriptor = os.open(file_name, flags)
        except OSError:
            refuse_publication("The GitHub App private key file is unreadable. GitHub was not called.")
        try:
            info = os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
                refuse_publication(
                    "The GitHub App private key file must be a regular file readable only by its owner. GitHub was not called."
                )
            pem = os.read(descriptor, 64 * 1024)
            if os.read(descriptor, 1):
                refuse_publication("The GitHub App private key file is not a usable key. GitHub was not called.")
        finally:
            os.close(descriptor)
        return pem
    if inline.strip():
        return normalize_pem(inline)
    if os.environ.get("REVIEW_APP_CLIENT_SECRET", "").strip():
        refuse_publication(
            "A GitHub App client secret cannot post a review. "
            "Set REVIEW_APP_PRIVATE_KEY to the app private key. GitHub was not called."
        )
    refuse_publication(
        "Review publication needs the GitHub App private key in REVIEW_APP_PRIVATE_KEY. "
        "The agent login was not used. GitHub was not called."
    )


def sign_app_jwt(app_id: str, pem: bytes) -> str:
    now = int(time.time())
    header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = b64url(
        json.dumps({"iat": now - 60, "exp": now + 540, "iss": app_id}, separators=(",", ":")).encode()
    )
    signing = f"{header}.{payload}".encode()
    completed: subprocess.CompletedProcess[bytes] | None = None
    try:
        with tempfile.TemporaryDirectory(prefix="review-app-") as directory:
            key_path = Path(directory) / "key.pem"
            descriptor = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(descriptor, pem if pem.endswith(b"\n") else pem + b"\n")
            finally:
                os.close(descriptor)
            completed = subprocess.run(
                ["openssl", "dgst", "-sha256", "-sign", str(key_path)],
                input=signing,
                capture_output=True,
            )
    except FileNotFoundError:
        refuse_publication("openssl is required to sign the GitHub App request. GitHub was not called.")
    if completed is None or completed.returncode != 0 or not completed.stdout:
        refuse_publication("The GitHub App private key could not sign the request. GitHub was not called.")
    return signing.decode() + "." + b64url(completed.stdout)


def load_app_material() -> tuple[str, bytes]:
    app_id = os.environ.get("REVIEW_APP_ID", "").strip()
    if not re.fullmatch(r"[0-9]+", app_id):
        refuse_publication(
            "Review publication needs REVIEW_APP_ID for the GitHub App. "
            "A user token was not used. GitHub was not called."
        )
    installation = os.environ.get("REVIEW_APP_INSTALLATION_ID", "").strip()
    if installation and not re.fullmatch(r"[0-9]+", installation):
        refuse_publication("REVIEW_APP_INSTALLATION_ID is invalid. GitHub was not called.")
    if shutil.which("openssl") is None:
        refuse_publication("openssl is required to sign the GitHub App request. GitHub was not called.")
    pem = read_private_key()
    if pem.lstrip().startswith((b"ghp_", b"github_pat_", b"gho_", b"ghu_", b"ghr_", b"ghs_")):
        refuse_publication("A user or installation token cannot be the app key. GitHub was not called.")
    if b"PRIVATE KEY" not in pem:
        refuse_publication("REVIEW_APP_PRIVATE_KEY is not a GitHub App private key. GitHub was not called.")
    sign_app_jwt(app_id, pem)
    return app_id, pem


def publisher_env(token: str | None) -> dict[str, str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith("REVIEW_APP_") and key not in _hidden_env
    }
    env.pop("GH_DEBUG", None)
    env["GH_HOST"] = "github.com"
    env["GH_PROMPT_DISABLED"] = "1"
    # The publication credential and a --token-env PAT both win over ambient
    # GH_TOKEN / GITHUB_TOKEN. An empty result is not an anonymous gh login.
    if token is None:
        token = _publication_token
    if token is None:
        for name in _hidden_env:
            value = os.environ.get(name, "").strip()
            if value:
                token = value
                break
    if token is None and _publication_required:
        refuse_publication("No GitHub credential is available. GitHub was not called.")
    if token is not None:
        env["GH_TOKEN"] = token
        env["GITHUB_TOKEN"] = token
        for key, value in list(env.items()):
            if key not in {"GH_TOKEN", "GITHUB_TOKEN"} and value == token:
                del env[key]
    return env


def app_api(method: str, endpoint: str, jwt: str, payload: dict | None = None) -> tuple[int, bytes, bytes]:
    # GitHub App JWTs require Bearer, not gh's default token scheme. Keep the
    # header in memory and never forward it through a redirect or an argv value.
    connection = http.client.HTTPSConnection("api.github.com", timeout=30)
    try:
        connection.request(method, "/" + endpoint, body=json.dumps(payload) if payload is not None else None, headers={
            "Authorization": "Bearer " + jwt,
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "cursor-provider-review-publisher",
            "X-GitHub-Api-Version": "2026-03-10",
        })
        response = connection.getresponse()
        if response.status not in (200, 201):
            return 1, b"", f"GitHub App request failed (HTTP {response.status}).".encode()
        return 0, response.read(), b""
    except (OSError, http.client.HTTPException):
        return 1, b"", b"GitHub App request failed before authorization was confirmed."
    finally:
        connection.close()


def auth_info() -> None:
    source = next((name for name in ("GH_TOKEN", "GITHUB_TOKEN") if os.environ.get(name)), "gh stored credential/helper")
    json.dump({
        "host": "github.com", "read_source": source,
        "publication_source": "GitHub App installation",
        "environment": {name: bool(os.environ.get(name)) for name in (
            "REVIEW_APP_ID", "REVIEW_APP_INSTALLATION_ID", "REVIEW_APP_PRIVATE_KEY",
            "REVIEW_APP_PRIVATE_KEY_FILE", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST",
        )},
        "required_permissions": {"pull_requests": "write"},
        "permission_verification": "not checked",
    }, sys.stdout, indent=2)
    sys.stdout.write("\n")


def gh_api(
    method: str,
    endpoint: str,
    payload: dict | None = None,
    paginate: bool = False,
    token: str | None = None,
) -> tuple[int, bytes, bytes]:
    command = ["gh", "api", "--hostname", "github.com", "--method", method]
    if paginate:
        command.append("--paginate")
    command.append(endpoint)
    data = None
    if payload is not None:
        command.extend(["--input", "-"])
        data = json.dumps(payload).encode()
    completed = subprocess.run(command, input=data, capture_output=True, env=publisher_env(token))
    detail = completed.stderr.decode("utf-8", errors="replace")
    secrets = [token, os.environ.get("GH_TOKEN"), os.environ.get("GITHUB_TOKEN")]
    secrets.extend(os.environ.get(name) for name in _hidden_env)
    for value in secrets:
        if value:
            detail = detail.replace(value, "[redacted]")
    return completed.returncode, completed.stdout, redact_secret(detail).encode()


def json_object(raw: bytes) -> dict | None:
    try:
        value = json.loads(raw.decode() or "{}")
    except (UnicodeError, json.JSONDecodeError):
        return None
    return value if isinstance(value, dict) else None


def installation_token(owner: str, repo: str, app_id: str, pem: bytes) -> str:
    jwt = sign_app_jwt(app_id, pem)
    installation = os.environ.get("REVIEW_APP_INSTALLATION_ID", "").strip()
    if not installation:
        code, stdout, stderr = app_api("GET", f"repos/{owner}/{repo}/installation", jwt)
        found = json_object(stdout)
        located = found.get("id") if found else None
        if code != 0 or not isinstance(located, int) or isinstance(located, bool) or located < 1:
            print(
                "The GitHub App installation for this repository was not found. The review was not posted.",
                file=sys.stderr,
            )
            detail = redact_secret(stderr.decode("utf-8", errors="replace")).strip()
            if detail:
                print(detail, file=sys.stderr)
            raise SystemExit(4)
        installation = str(located)
    # The token stays scoped to this repository, but carries the installation's
    # granted permissions instead of a pull_requests-only downselect: GitHub
    # forbids the resolveReviewThread mutation for the downselected token even
    # though it accepts the review POST. The returned grant must still include
    # Pull requests: write for the review request itself.
    code, stdout, stderr = app_api("POST", f"app/installations/{installation}/access_tokens", jwt, {
        "repositories": [repo],
    })
    if code != 0:
        print("The GitHub App did not authorize the review. The review was not posted.", file=sys.stderr)
        detail = redact_secret(stderr.decode("utf-8", errors="replace")).strip()
        if detail:
            print(detail, file=sys.stderr)
        raise SystemExit(4)
    issued = json_object(stdout)
    token = issued.get("token") if issued else None
    if not isinstance(token, str) or re.fullmatch(r"ghs_[A-Za-z0-9_.-]+", token) is None:
        print("GitHub did not return an app installation token. The review was not posted.", file=sys.stderr)
        raise SystemExit(4)
    permissions = issued.get("permissions") if issued else None
    if not isinstance(permissions, dict) or permissions.get("pull_requests") != "write":
        refuse_publication("The installation token must grant Pull requests: write. The review was not posted.")
    return token


def decode_pages(stdout: bytes) -> list[dict]:
    # --paginate is available on the Cloud VM's bundled gh. Parse its adjacent
    # JSON page documents locally instead of depending on the newer --slurp.
    # Every page must be complete before a missing receipt can permit a send.
    raw = stdout.decode("utf-8").strip()
    if not raw:
        raise ValueError("empty page stream")
    decoder = json.JSONDecoder()
    items: list[dict] = []
    while raw:
        page, end = decoder.raw_decode(raw)
        if not isinstance(page, list) or any(not isinstance(item, dict) for item in page):
            raise ValueError("expected an array of objects")
        items.extend(page)
        raw = raw[end:].lstrip()
    return items


def gh_pages(endpoint: str) -> list[dict]:
    code, stdout, stderr = gh_api("GET", endpoint, paginate=True)
    if code != 0:
        print(stderr.decode("utf-8", errors="replace"), file=sys.stderr)
        raise SystemExit(1)
    try:
        return decode_pages(stdout)
    except (UnicodeError, ValueError):
        print("GitHub returned an invalid paginated lookup. No missing receipt can be inferred.", file=sys.stderr)
        raise SystemExit(1)


HUNK_HEADER = re.compile(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@")


def patch_anchors(path: str, patch: str, previous: str | None = None) -> set[tuple]:
    """Lines GitHub will accept as review-comment anchors in one file patch."""
    anchors: set[tuple] = set()
    old_line = new_line = None
    left = previous or path
    for raw in patch.splitlines():
        header = HUNK_HEADER.match(raw)
        if header:
            old_line = int(header.group(1))
            new_line = int(header.group(2))
            continue
        if old_line is None or new_line is None or not raw:
            continue
        marker = raw[0]
        if marker == " ":
            anchors.add((path, new_line, "RIGHT"))
            anchors.add((left, old_line, "LEFT"))
            old_line += 1
            new_line += 1
        elif marker == "+":
            anchors.add((path, new_line, "RIGHT"))
            new_line += 1
        elif marker == "-":
            anchors.add((left, old_line, "LEFT"))
            old_line += 1
    return anchors


def pull_diff_anchors(owner: str, repo: str, pull: int) -> set[tuple]:
    code, stdout, stderr = gh_api("GET", f"repos/{owner}/{repo}/pulls/{pull}/files", paginate=True)
    if code != 0:
        print("The pull request diff could not be read. No review was updated.", file=sys.stderr)
        detail = stderr.decode("utf-8", errors="replace").strip()
        if detail:
            print(detail, file=sys.stderr)
        raise SystemExit(1)
    try:
        files = decode_pages(stdout)
    except (UnicodeError, ValueError):
        print("The pull request diff could not be read. No review was updated.", file=sys.stderr)
        raise SystemExit(1)
    anchors: set[tuple] = set()
    for item in files:
        filename = item.get("filename")
        patch = item.get("patch")
        if not isinstance(filename, str) or not isinstance(patch, str):
            continue
        previous = item.get("previous_filename")
        anchors |= patch_anchors(filename, patch, previous if isinstance(previous, str) else None)
    return anchors


def require_published_diff_findings(payload: dict) -> None:
    """A located finding inside the pull diff must be a native comment, not summary text."""
    if not inline_comments_enabled(payload) or not isinstance(payload.get("result"), dict):
        return
    findings = payload["result"].get("findings")
    if not isinstance(findings, list):
        return
    comments = payload.get("comments")
    published = {
        (comment.get("path"), comment.get("line"), comment.get("side"))
        for comment in comments if isinstance(comment, dict)
    } if isinstance(comments, list) else set()
    located = []
    for finding in findings:
        if not isinstance(finding, dict) or not finding.get("path"):
            continue
        key = (finding.get("path"), finding.get("line"), finding.get("side"))
        if key not in published:
            located.append((finding, key))
    if not located:
        return
    anchors = pull_diff_anchors(payload["owner"], payload["repo"], payload["pull"])
    omitted = [f"{path}:{line} {side}" for _finding, (path, line, side) in located if (path, line, side) in anchors]
    if omitted:
        raise SystemExit(
            "A finding on the current diff was left in the summary ("
            + ", ".join(omitted)
            + "). Add its path, line, and side to diff and render again. No review was updated."
        )


def reviews_of(owner: str, repo: str, pull: int) -> list[dict]:
    return gh_pages(f"repos/{owner}/{repo}/pulls/{pull}/reviews")


def comments_of(owner: str, repo: str, pull: int) -> list[dict]:
    return gh_pages(f"repos/{owner}/{repo}/pulls/{pull}/comments")


def graphql(query: str, variables: dict, token: str | None = None) -> dict:
    code, raw, detail = gh_api("POST", "graphql", {"query": query, "variables": variables}, token=token)
    response = json_object(raw)
    if code or response is None or response.get("errors") or not isinstance(response.get("data"), dict):
        print("GitHub thread request failed; thread completion is unconfirmed.", file=sys.stderr)
        if detail:
            print(redact_secret(detail.decode("utf-8", errors="replace")), file=sys.stderr)
        raise SystemExit(4 if code and PROVEN_REJECTION.search(detail.decode("utf-8", errors="replace")) else 1)
    return response["data"]


def next_cursor(connection: dict, previous: object) -> str | None:
    page = connection.get("pageInfo")
    if not isinstance(page, dict) or not isinstance(page.get("hasNextPage"), bool):
        raise SystemExit("GitHub thread pagination is unreadable.")
    if not page["hasNextPage"]:
        return None
    cursor = page.get("endCursor")
    if not isinstance(cursor, str) or not cursor or cursor == previous:
        raise SystemExit("GitHub thread pagination is incomplete.")
    return cursor


def read_thread(owner: str, repo: str, pull: int, identifier: str, token: str | None = None) -> dict:
    query = """query ReviewThread($id:ID!,$cursor:String) {
      node(id:$id) { ... on PullRequestReviewThread {
        id isResolved pullRequest { number repository { nameWithOwner } }
        comments(first:100,after:$cursor) {
          pageInfo { hasNextPage endCursor } nodes { id url body updatedAt }
        }
      } }
    }"""
    cursor = None
    comments: list[dict] = []
    resolved = None
    while True:
        thread = graphql(query, {"id": identifier, "cursor": cursor}, token).get("node")
        if not isinstance(thread, dict) or thread.get("id") != identifier:
            raise SystemExit("The approved review thread is unavailable.")
        target = thread.get("pullRequest")
        repository = target.get("repository") if isinstance(target, dict) else None
        if not isinstance(repository, dict) or repository.get("nameWithOwner") != f"{owner}/{repo}" or target.get("number") != pull:
            raise SystemExit("The review thread belongs to another pull request.")
        if not isinstance(thread.get("isResolved"), bool) or (resolved is not None and resolved != thread["isResolved"]):
            raise SystemExit("The review thread changed while it was read. Refresh the review.")
        resolved = thread["isResolved"]
        connection = thread.get("comments")
        if not isinstance(connection, dict) or not isinstance(connection.get("nodes"), list):
            raise SystemExit("The review thread comments are unreadable.")
        for comment in connection["nodes"]:
            if not isinstance(comment, dict) or any(not isinstance(comment.get(key), str) for key in ("id", "url", "body", "updatedAt")):
                raise SystemExit("The review thread comments are incomplete.")
            comments.append(comment)
        cursor = next_cursor(connection, cursor)
        if cursor is None:
            break
    if not comments or len({item["id"] for item in comments}) != len(comments):
        raise SystemExit("The review thread comments are incomplete.")
    material = {"owner": owner, "repo": repo, "pull": pull, "id": identifier, "comments": comments}
    snapshot = hashlib.sha256(json.dumps(material, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    replies = hashlib.sha256(json.dumps(comments[1:], sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"id": identifier, "isResolved": resolved, "comments": comments, "snapshot": snapshot, "repliesSha256": replies}


def thread_inventory(owner: str, repo: str, pull: int) -> dict:
    if not NAME.fullmatch(owner) or not NAME.fullmatch(repo) or pull < 1:
        raise SystemExit("Invalid pull request target.")
    head, base, readable = read_pull(owner, repo, pull)
    if not readable:
        raise SystemExit("The pull request revision is unreadable.")
    query = """query ReviewThreads($owner:String!,$repo:String!,$pull:Int!,$cursor:String) {
      repository(owner:$owner,name:$repo) { pullRequest(number:$pull) {
        reviewThreads(first:100,after:$cursor) { pageInfo { hasNextPage endCursor } nodes { id } }
      } }
    }"""
    cursor = None
    threads: list[dict] = []
    while True:
        data = graphql(query, {"owner": owner, "repo": repo, "pull": pull, "cursor": cursor})
        repository = data.get("repository")
        pr = repository.get("pullRequest") if isinstance(repository, dict) else None
        connection = pr.get("reviewThreads") if isinstance(pr, dict) else None
        if not isinstance(connection, dict) or not isinstance(connection.get("nodes"), list):
            raise SystemExit("The pull request review threads are unreadable.")
        for node in connection["nodes"]:
            if not isinstance(node, dict) or not isinstance(node.get("id"), str) or not THREAD_ID.fullmatch(node["id"]):
                raise SystemExit("The pull request review threads are incomplete.")
            threads.append(read_thread(owner, repo, pull, node["id"]))
        cursor = next_cursor(connection, cursor)
        if cursor is None:
            break
    current_head, current_base, current_readable = read_pull(owner, repo, pull)
    reject_moved_revision(current_head, current_base, current_readable, head, base)
    return {"owner": owner, "repo": repo, "pull": pull, "base": base, "head": head, "threads": threads}


def resolution_targets(payload: dict) -> list[dict]:
    result = payload.get("result")
    return [item for item in result.get("mutations", []) if item["action"] == "resolve"] if isinstance(result, dict) else []


def checked_thread(payload: dict, action: dict, token: str | None = None) -> dict:
    thread = read_thread(payload["owner"], payload["repo"], payload["pull"], action["thread"], token)
    prior = next(item for item in payload["result"]["prior"] if item["id"] == action["finding"])
    if thread["snapshot"] != action["snapshot"] or prior["source"] != thread["comments"][0]["url"]:
        raise SystemExit("The review thread discussion or source changed. Refresh the review and approve it again.")
    return thread


def publication_token(owner: str, repo: str, token_env: str | None) -> str:
    if token_env is None:
        app_id, pem = load_app_material()
        return installation_token(owner, repo, app_id, pem)
    return personal_access_token(token_env)


def begin_publication(owner: str, repo: str, token_env: str | None) -> str:
    """Select the one credential for every later gh call in this process."""
    global _publication_token, _publication_required, _publication_is_pat
    _publication_required = True
    _publication_is_pat = token_env is not None
    _publication_token = publication_token(owner, repo, token_env)
    return _publication_token


def resolve_threads(
    payload_path: Path,
    approval_path: Path,
    payload: dict,
    pinned: tuple,
    checkpoint_path: Path,
    token_env: str | None = None,
) -> None:
    actions = resolution_targets(payload)
    if not actions:
        return
    require_same_operation(payload_path, approval_path, pinned)
    owner, repo, pull = payload["owner"], payload["repo"], payload["pull"]
    token = _publication_token
    if token is None:
        token = publication_token(str(owner), str(repo), token_env)
    require_same_operation(payload_path, approval_path, pinned)
    for action in actions:
        thread = checked_thread(payload, action, token)
        head, base, readable = read_pull(owner, repo, pull)
        reject_moved_revision(head, base, readable, payload["head"], payload["base"])
        require_same_operation(payload_path, approval_path, pinned)
        journal = read_json_object(checkpoint_path)
        if journal is None or journal.get("state") != "posted":
            raise SystemExit("No confirmed review receipt; threads were not resolved.")
        states = journal.setdefault("resolutions", {})
        previous = states.get(action["thread"], {}).get("state")
        if not thread["isResolved"]:
            if previous in {"sending", "resolved"}:
                raise SystemExit("A thread resolution is unconfirmed or was reopened. No automatic resend; refresh the review.")
            states[action["thread"]] = {"state": "sending", "snapshot": action["snapshot"]}
            write_checkpoint(checkpoint_path, journal)
            require_same_operation(payload_path, approval_path, pinned)
            query = """mutation ResolveThread($id:ID!) {
              resolveReviewThread(input:{threadId:$id}) { thread { id isResolved } }
            }"""
            try:
                data = graphql(query, {"id": action["thread"]}, token)
                receipt = data.get("resolveReviewThread")
                receipt = receipt.get("thread") if isinstance(receipt, dict) else None
                if not isinstance(receipt, dict) or receipt.get("id") != action["thread"] or receipt.get("isResolved") is not True:
                    raise SystemExit("GitHub did not confirm the thread resolution.")
            except SystemExit as error:
                # Keep the sending state. A retry may confirm a visible resolution,
                # but must not blindly resend an ambiguous mutation.
                if error.code == 4:
                    states[action["thread"]]["state"] = "rejected"
                    write_checkpoint(checkpoint_path, journal)
                raise
        confirmed = checked_thread(payload, action, token)
        require_same_operation(payload_path, approval_path, pinned)
        if not confirmed["isResolved"]:
            raise SystemExit("The thread is still open; resolution is unconfirmed.")
        states[action["thread"]] = {"state": "resolved", "snapshot": action["snapshot"]}
        write_checkpoint(checkpoint_path, journal)
        print(f"THREAD_RESOLVED={action['thread']}")


def matching_review(reviews: list[dict], marker: str) -> dict | None:
    for review in reviews:
        body = review.get("body")
        if isinstance(body, str) and marker in body:
            return review
    return None


def review_with_id(reviews: list[dict], review_id: object) -> dict | None:
    if not isinstance(review_id, int) or isinstance(review_id, bool):
        return None
    for review in reviews:
        if review.get("id") == review_id:
            return review
    return None


def checked_update_review(payload: dict, review: dict | None, *, original: bool = False, delivered: bool = False) -> dict:
    target = payload["update"]
    if (not isinstance(review, dict) or not review_matches(review, payload["owner"], payload["repo"], payload["pull"])
            or review.get("id") != target["review"] or review.get("state") != "COMMENTED"
            or not isinstance(review.get("user"), dict) or isinstance(review["user"].get("id"), bool)
            or review["user"].get("id") != target["author"]):
        raise SystemExit("The existing review target or author changed. No replacement review was created.")
    body = review.get("body")
    if not isinstance(body, str) or not MARKER.search(body):
        raise SystemExit("The target is not a stamped harness review. No replacement review was created.")
    if original and hashlib.sha256(body.encode()).hexdigest() != target["bodySha256"]:
        raise SystemExit("The existing review body changed. Refresh its snapshot and approval before updating.")
    # GitHub keeps the review's original commit_id. The updated summary names the head under review.
    if delivered and body != posted_body(payload):
        raise SystemExit("The review update is not visible with the approved body. No replacement review was created.")
    return review


def superseded_body(payload: dict, review_id: int) -> str:
    """What the earlier summary says once the new head's summary is posted."""
    owner, repo, pull = payload["owner"], payload["repo"], payload["pull"]
    return (f"Superseded by the review of {payload['head']}: "
            f"https://github.com/{owner}/{repo}/pull/{pull}#pullrequestreview-{review_id}")


def checked_supersede_target(payload: dict, review: dict | None) -> dict:
    """The approved earlier summary: this author's stamped COMMENT on another commit, unchanged."""
    target = payload["supersede"]
    if (not isinstance(review, dict) or not review_matches(review, payload["owner"], payload["repo"], payload["pull"])
            or review.get("id") != target["review"] or review.get("state") != "COMMENTED"
            or not isinstance(review.get("user"), dict) or isinstance(review["user"].get("id"), bool)
            or review["user"].get("id") != target["author"]):
        raise SystemExit("The summary to supersede changed or belongs to another author. No review was created.")
    body = review.get("body")
    if not isinstance(body, str) or not MARKER.search(body):
        raise SystemExit("The summary to supersede is not a stamped harness review. No review was created.")
    if hashlib.sha256(body.encode()).hexdigest() != target["bodySha256"]:
        raise SystemExit("The summary to supersede changed. Refresh its snapshot and approval. No review was created.")
    if review.get("commit_id") == payload["head"]:
        raise SystemExit("The summary to supersede is on this head; update it instead. No review was created.")
    return review


def supersede_previous(payload_path: Path, approval_path: Path, payload: dict, pinned: tuple, review_id: int) -> None:
    """Point the earlier summary at the posted one. A later `post` finishes an interrupted step."""
    if "supersede" not in payload:
        return
    owner, repo, pull = payload["owner"], payload["repo"], payload["pull"]
    endpoint = f"repos/{owner}/{repo}/pulls/{pull}/reviews/{payload['supersede']['review']}"
    wanted = superseded_body(payload, review_id)
    pending = "The new summary is posted; run post again to mark the earlier one superseded."
    code, stdout, _stderr = gh_api("GET", endpoint, token=_publication_token)
    require_same_operation(payload_path, approval_path, pinned)
    current = json_object(stdout) if code == 0 else None
    if current is None:
        raise SystemExit(f"The earlier summary could not be read. {pending}")
    if current.get("body") != wanted:
        checked_supersede_target(payload, current)
        code, _stdout, stderr = gh_api("PUT", endpoint, {"body": wanted}, token=_publication_token)
        if code != 0:
            print(redact_secret(stderr.decode("utf-8", errors="replace")), file=sys.stderr)
            raise SystemExit(f"The earlier summary was not marked superseded. {pending}")
        code, stdout, _stderr = gh_api("GET", endpoint, token=_publication_token)
        current = json_object(stdout) if code == 0 else None
        if current is None or current.get("body") != wanted:
            raise SystemExit(f"The earlier summary does not read back as superseded. {pending}")
    print(f"Superseded {current.get('html_url', endpoint)}")


def inline_targets(payload: dict) -> list[dict]:
    return payload["comments"] if inline_comments_enabled(payload) and "update" in payload else []


def review_author(review: dict) -> int | None:
    user = review.get("user")
    if not isinstance(user, dict):
        return None
    author = user.get("id")
    if isinstance(author, bool) or type(author) is not int or author < 1:
        return None
    return author


APP_SLUG = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


def review_login(review: dict) -> str | None:
    user = review.get("user")
    if not isinstance(user, dict):
        return None
    login = user.get("login")
    if not isinstance(login, str) or not login or login != login.strip() or len(login) > 100:
        return None
    return login


def publication_identity() -> dict:
    """The account that will own the review. An installation token cannot call GET /user."""
    if _publication_is_pat:
        code, stdout, stderr = gh_api("GET", "user", token=_publication_token)
        user = json_object(stdout) if code == 0 else None
        author = user.get("id") if isinstance(user, dict) else None
        if isinstance(author, bool) or type(author) is not int or author < 1:
            if stderr:
                print(redact_secret(stderr.decode("utf-8", errors="replace")), file=sys.stderr)
            raise SystemExit("The publishing identity could not be read. No review was created.")
        identity = {"id": author}
        login = user.get("login") if isinstance(user, dict) else None
        if isinstance(login, str) and login == login.strip() and login:
            identity["login"] = login
        return identity
    app_id, pem = load_app_material()
    code, stdout, stderr = app_api("GET", "app", sign_app_jwt(app_id, pem))
    app = json_object(stdout) if code == 0 else None
    slug = app.get("slug") if isinstance(app, dict) else None
    if not isinstance(slug, str) or APP_SLUG.fullmatch(slug) is None:
        if stderr:
            print(redact_secret(stderr.decode("utf-8", errors="replace")), file=sys.stderr)
        raise SystemExit("The publishing identity could not be read. No review was created.")
    return {"login": f"{slug}[bot]"}


def belongs_to_someone_else(review: dict, identity: dict) -> bool:
    author = review_author(review)
    login = review_login(review)
    same_id = identity.get("id") is not None and author == identity["id"]
    same_login = bool(identity.get("login")) and login == identity["login"]
    if same_id or same_login:
        return False
    if identity.get("id") is not None and author is not None and author != identity["id"]:
        return True
    if identity.get("login") and login is not None and login != identity["login"]:
        return True
    return False


def refuse_second_summary(
    body: str, reviews: list[dict], owner: str, repo: str, pull: int, superseding: int | None = None,
) -> None:
    """One summary per publishing identity. Another author's summary does not block a first post.

    A re-review updates that summary in place, including when the head changed.
    The superseding exception remains only so an interrupted older publication
    can finish marking the earlier summary."""
    if not isinstance(body, str) or not body.strip():
        return
    stamped = [
        review for review in reviews
        if isinstance(review.get("body"), str) and MARKER.search(review["body"]) and review_matches(review, owner, repo, pull)
        and review.get("id") != superseding
    ]
    if not stamped:
        return
    publisher = publication_identity()
    for review in stamped:
        if not belongs_to_someone_else(review, publisher):
            raise SystemExit(
                "A summary review already exists. Refusing to create another review with summary text. "
                "Update it in place. No review was created."
            )


def inline_review_request(payload: dict, expected: list[dict]) -> dict:
    request = {
        "commit_id": payload["head"],
        "body": "",
        "event": "COMMENT",
        "comments": [{key: item[key] for key in ("path", "line", "side", "body")} for item in expected],
    }
    if request["body"] != "":
        raise SystemExit("An inline review must not carry summary text. No review was created.")
    return request


def placed_new_comments(payload: dict, comments: list[dict], expected: list[dict]) -> list[dict] | None:
    """New re-review comments must share one empty-body review that is not the summary."""
    found = []
    for item in expected:
        visible = visible_inline(payload, item, comments)
        if visible is None:
            return None
        found.append(visible)
    review_ids = {item.get("pull_request_review_id") for item in found}
    if len(review_ids) != 1:
        return None
    review_id = next(iter(review_ids))
    if type(review_id) is not int or review_id == payload["update"]["review"]:
        return None
    review = review_with_id(reviews_of(payload["owner"], payload["repo"], payload["pull"]), review_id)
    if (review is None or not review_matches(review, payload["owner"], payload["repo"], payload["pull"])
            or (review.get("body") or "") != ""):
        return None
    return found


def inline_owned(payload: dict, comment: object) -> bool:
    if not isinstance(comment, dict) or type(comment.get("id")) is not int or comment["id"] < 1:
        return False
    user = comment.get("user")
    return (isinstance(user, dict) and type(user.get("id")) is int
            and user["id"] == payload["update"]["author"] and not comment.get("in_reply_to_id")
            and comment.get("html_url") == f"https://github.com/{payload['owner']}/{payload['repo']}/pull/{payload['pull']}#discussion_r{comment['id']}")


def inline_anchor(payload: dict, expected: dict, comment: dict) -> bool:
    return (comment.get("commit_id") == payload["head"]
            and all(comment.get(key) == expected[key] for key in ("path", "line", "side")))


def checked_inline_snapshot(payload: dict, expected: dict, comments: list[dict]) -> dict | None:
    binding = expected.get("update")
    if binding is None:
        return None
    comment = next((item for item in comments if item.get("id") == binding["id"]), None)
    if not inline_owned(payload, comment) or comment["user"]["id"] != binding["author"]:
        raise SystemExit("The inline target is missing, belongs to another author, or is not a root comment on this PR.")
    discussion = read_thread(payload["owner"], payload["repo"], payload["pull"], binding["thread"])
    if (discussion["comments"][0]["url"] != comment["html_url"]
            or discussion["repliesSha256"] != binding["repliesSha256"]):
        raise SystemExit("The inline discussion changed. Re-review its replies and approve a new preview.")
    if (not isinstance(comment.get("commit_id"), str) or not SHA.fullmatch(comment["commit_id"])
            or (comment["commit_id"] == payload["head"] and not inline_anchor(payload, expected, comment))):
        raise SystemExit("The inline target's anchor changed. Refresh the review before publication.")
    body = comment.get("body")
    if (not isinstance(body, str)
            or (hashlib.sha256(body.encode()).hexdigest() != binding["bodySha256"]
                and not (inline_anchor(payload, expected, comment) and body == expected["body"]))):
        raise SystemExit("The inline comment changed. Refresh its snapshot and approve the new preview.")
    return comment


def visible_inline(payload: dict, expected: dict, comments: list[dict]) -> dict | None:
    bound = checked_inline_snapshot(payload, expected, comments)
    matches = [comment for comment in comments
               if inline_owned(payload, comment) and inline_anchor(payload, expected, comment)
               and comment.get("body") == expected["body"]
               and (bound is None or not inline_anchor(payload, expected, bound) or comment["id"] == bound["id"])]
    if len(matches) > 1:
        raise SystemExit("Multiple matching inline comments are visible. Reconcile them before continuing.")
    return matches[0] if matches else None


def require_inline_complete(payload: dict, journal: dict) -> None:
    if (inline_comments_enabled(payload) and "update" not in payload and payload["comments"]
            and journal.get("initial_inline_verified") is not True):
        raise SystemExit("Inline publication is incomplete; the initial anchors have not been verified.")
    states = journal.get("inline_comments", {})
    if (not isinstance(states, dict) or any(
            not isinstance(states.get(item["finding"]), dict)
            or states[item["finding"]].get("state") != "posted" for item in inline_targets(payload))):
        raise SystemExit("Inline publication is incomplete; artifacts remain pending. Retry post with the same approved payload.")


def remember_inline(journal: dict, states: dict, checkpoint_path: Path, expected: dict, visible: dict) -> None:
    states[expected["finding"]] = {"state": "posted", "comment_id": visible["id"], "url": visible["html_url"]}
    journal["comment_ids"] = sorted(set(journal.get("comment_ids", []) + [visible["id"]]))
    journal["comment_urls"] = sorted(set(journal.get("comment_urls", []) + [visible["html_url"]]))
    write_checkpoint(checkpoint_path, journal)
    print(f"COMMENT_URL={visible['html_url']}")


def publish_inline_comments(payload_path: Path, approval_path: Path, payload: dict, pinned: tuple, checkpoint_path: Path) -> None:
    targets = inline_targets(payload)
    if not targets:
        return
    owner, repo, pull = payload["owner"], payload["repo"], payload["pull"]
    journal = read_json_object(checkpoint_path)
    if not isinstance(journal, dict) or journal.get("state") != "posted":
        raise SystemExit("No confirmed summary receipt; inline comments were not sent.")
    states = journal.setdefault("inline_comments", {})
    if not isinstance(states, dict):
        raise SystemExit("The inline publication journal is unreadable.")
    creates: list[dict] = []
    patches: list[tuple[dict, dict]] = []
    for expected in targets:
        identifier = expected["finding"]
        comments = comments_of(owner, repo, pull)
        require_same_operation(payload_path, approval_path, pinned)
        visible = visible_inline(payload, expected, comments)
        previous = states.get(identifier, {})
        if not isinstance(previous, dict):
            raise SystemExit("The inline publication journal is unreadable.")
        if visible is not None:
            remember_inline(journal, states, checkpoint_path, expected, visible)
            continue
        if previous.get("state") in {"sending", "posted"}:
            raise SystemExit("Inline delivery is unconfirmed, deleted, or changed. No automatic resend; refresh the review.")
        bound = checked_inline_snapshot(payload, expected, comments)
        marker = f"<!-- cursor-finding:{identifier} -->"
        if bound is None and any(inline_owned(payload, item) and item.get("commit_id") == payload["head"]
                                 and marker in str(item.get("body", "")) for item in comments):
            raise SystemExit("This finding already has an inline comment. Bind its snapshot instead of creating a duplicate.")
        if bound is not None and inline_anchor(payload, expected, bound):
            patches.append((expected, bound))
        else:
            creates.append(expected)
    for expected, bound in patches:
        identifier = expected["finding"]
        previous = states.get(identifier, {})
        summary = review_with_id(reviews_of(owner, repo, pull), payload["update"]["review"])
        checked_update_review(payload, summary, delivered=True)
        checked_inline_snapshot(payload, expected, comments_of(owner, repo, pull))
        head, base, readable = read_pull(owner, repo, pull)
        reject_moved_revision(head, base, readable, payload["head"], payload["base"])
        require_same_operation(payload_path, approval_path, pinned)
        states[identifier] = {"state": "sending"}
        write_checkpoint(checkpoint_path, journal)
        try:
            require_same_operation(payload_path, approval_path, pinned)
        except SystemExit:
            states[identifier] = previous
            write_checkpoint(checkpoint_path, journal)
            raise
        code, raw, detail = gh_api(
            "PATCH", f"repos/{owner}/{repo}/pulls/comments/{bound['id']}", {"body": expected["body"]}, token=_publication_token,
        )
        require_same_operation(payload_path, approval_path, pinned)
        if code == 0:
            created = json_object(raw)
            if (not inline_owned(payload, created) or not inline_anchor(payload, expected, created)
                    or created.get("body") != expected["body"] or created.get("id") != bound["id"]):
                raise SystemExit("GitHub did not confirm the approved inline target. No automatic resend.")
        comments = comments_of(owner, repo, pull)
        require_same_operation(payload_path, approval_path, pinned)
        visible = visible_inline(payload, expected, comments)
        if visible is None:
            if code and PROVEN_REJECTION.search(detail.decode("utf-8", errors="replace")):
                states[identifier] = {"state": "rejected"}
                write_checkpoint(checkpoint_path, journal)
            if detail:
                print(redact_secret(detail.decode("utf-8", errors="replace")), file=sys.stderr)
            raise SystemExit("Inline delivery is unconfirmed. The summary is posted; inline publication remains pending.")
        remember_inline(journal, states, checkpoint_path, expected, visible)
    if creates:
        summary = review_with_id(reviews_of(owner, repo, pull), payload["update"]["review"])
        checked_update_review(payload, summary, delivered=True)
        head, base, readable = read_pull(owner, repo, pull)
        reject_moved_revision(head, base, readable, payload["head"], payload["base"])
        require_same_operation(payload_path, approval_path, pinned)
        previous_states = {item["finding"]: states.get(item["finding"], {}) for item in creates}
        for item in creates:
            states[item["finding"]] = {"state": "sending"}
        write_checkpoint(checkpoint_path, journal)
        try:
            require_same_operation(payload_path, approval_path, pinned)
        except SystemExit:
            for item in creates:
                states[item["finding"]] = previous_states[item["finding"]]
            write_checkpoint(checkpoint_path, journal)
            raise
        # One empty-body review holds every new comment. A submitted summary
        # cannot gain comments, and one comment POST would open one review each.
        request = inline_review_request(payload, creates)
        refuse_second_summary(request["body"], reviews_of(owner, repo, pull), owner, repo, pull)
        code, raw, detail = gh_api("POST", f"repos/{owner}/{repo}/pulls/{pull}/reviews", request, token=_publication_token)
        require_same_operation(payload_path, approval_path, pinned)
        if code == 0:
            created = json_object(raw)
            if (not isinstance(created, dict) or created.get("body") != ""
                    or type(created.get("id")) is not int or created["id"] == payload["update"]["review"]
                    or not review_matches(created, owner, repo, pull)):
                raise SystemExit("GitHub did not confirm the inline review. No automatic resend.")
        fetched_head, fetched_base, fetched_readable = read_pull(owner, repo, pull)
        reject_moved_revision(fetched_head, fetched_base, fetched_readable, payload["head"], payload["base"])
        comments = comments_of(owner, repo, pull)
        require_same_operation(payload_path, approval_path, pinned)
        placed = placed_new_comments(payload, comments, creates)
        if placed is None:
            if code and PROVEN_REJECTION.search(detail.decode("utf-8", errors="replace")):
                for item in creates:
                    states[item["finding"]] = {"state": "rejected"}
                write_checkpoint(checkpoint_path, journal)
            if detail:
                print(redact_secret(detail.decode("utf-8", errors="replace")), file=sys.stderr)
            raise SystemExit("Inline delivery is unconfirmed. The summary is posted; inline publication remains pending.")
        for expected, visible in zip(creates, placed, strict=True):
            remember_inline(journal, states, checkpoint_path, expected, visible)
    require_inline_complete(payload, journal)


def record_visible_review(
    owner: str,
    repo: str,
    pull: int,
    review: dict,
    digest: str,
    checkpoint_path: Path,
    head: str,
    already: bool,
    *, payload: dict | None = None,
) -> None:
    if not review_matches(review, owner, repo, pull):
        print(
            "The review on GitHub does not match the approved pull request. GitHub was not called again.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    review_id = review.get("id")
    visible: list[dict] = []
    if isinstance(review_id, int) and not isinstance(review_id, bool):
        for comment in comments_of(owner, repo, pull):
            if comment.get("pull_request_review_id") != review_id:
                continue
            url = comment.get("html_url") or comment.get("url") or ""
            if target_url(url, owner, repo, pull):
                visible.append(comment)
    comment_ids = [
        comment.get("id")
        for comment in visible
        if isinstance(comment.get("id"), int) and not isinstance(comment.get("id"), bool)
    ]
    write_checkpoint(
        checkpoint_path,
        {
            "state": "posted",
            "payload_sha256": digest,
            "review_id": review_id,
            "review_url": review.get("html_url") or review.get("url") or "",
            "comment_ids": comment_ids,
            "comment_urls": [comment.get("html_url") or comment.get("url") or "" for comment in visible],
            "owner": owner,
            "repo": repo,
            "pull": pull,
            "head": head,
            "resolutions": (read_json_object(checkpoint_path) or {}).get("resolutions", {}),
            "inline_comments": (read_json_object(checkpoint_path) or {}).get("inline_comments", {}),
        },
    )
    if payload is not None and inline_comments_enabled(payload) and "update" not in payload:
        for expected in payload["comments"]:
            matches = [comment for comment in visible if inline_anchor(payload, expected, comment)
                       and comment.get("body") == expected["body"] and not comment.get("in_reply_to_id")
                       and type(comment.get("id")) is int
                       and comment.get("html_url") == f"https://github.com/{owner}/{repo}/pull/{pull}#discussion_r{comment['id']}"]
            if len(matches) != 1:
                raise SystemExit("The review is submitted but its approved inline anchors are unconfirmed. No review was resent; artifacts remain pending.")
        journal = read_json_object(checkpoint_path)
        if journal is None:
            raise SystemExit("The publication journal is unreadable; artifacts remain pending.")
        journal["initial_inline_verified"] = True
        write_checkpoint(checkpoint_path, journal)
    if already:
        print("REVIEW_ALREADY_POSTED=1")
    print(f"REVIEW_URL={review.get('html_url') or review.get('url') or ''}")
    for comment in visible:
        print(f"COMMENT_URL={comment.get('html_url') or comment.get('url') or ''}")


def preview_path(path: Path) -> Path:
    return Path(str(path) + ".preview")


def evidence_error(message: str) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(2)


def compare_evidence(raw: bytes, result: dict, *, require_scope: bool = False, require_diagnostics: bool = False) -> None:
    """Use the same validator as the standalone ledger commands; never cache bytecode."""
    try:
        ledger = json.loads(raw)
        sys.dont_write_bytecode = True
        spec = importlib.util.spec_from_file_location("review_ledger", Path(__file__).with_name("review-ledger.py"))
        if spec is None or spec.loader is None:
            raise ValueError("validator unavailable")
        validator = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(validator)
        problems = validator.compare_ledger(ledger, result, require_scope=require_scope, require_diagnostics=require_diagnostics)
    except (OSError, ValueError, UnicodeError):
        evidence_error("Review evidence is unreadable or its validator is unavailable. GitHub was not called.")
    if problems:
        evidence_error("Review evidence is incomplete: " + ", ".join(problems) + ". GitHub was not called.")


def evidence_name(payload: dict) -> str:
    evidence = payload.get("evidence")
    if (
        not isinstance(evidence, dict) or set(evidence) != {"version", "ledgerSha256"}
        or type(evidence.get("version")) is not int or evidence["version"] not in (1, 2, 3, 4)
        or not isinstance(evidence.get("ledgerSha256"), str)
        or not DIGEST.fullmatch(evidence["ledgerSha256"])
    ):
        evidence_error("Review evidence binding is missing or invalid. Render the result with its ledger. GitHub was not called.")
    return f"ledger-{evidence['ledgerSha256']}.json"


def retained_legacy(raw: bytes, payload: dict) -> bool:
    """An existing retained snapshot can recover without rewriting its approved bytes."""
    directory = artifact_root() / f"preview-{hashlib.sha256(raw).hexdigest()}"
    if directory.is_symlink():
        return False
    record = artifact_manifest(directory)
    saved = directory / "payload.json"
    return bool(
        record and identity_of(payload) in record.get("identities", [])
        and saved.is_file() and not saved.is_symlink() and saved.read_bytes() == raw
    )


def require_evidence(path: Path, raw: bytes, payload: dict) -> bytes | None:
    if "evidence" not in payload and retained_legacy(raw, payload):
        return None
    name = evidence_name(payload)
    if payload["evidence"]["version"] < 4 and not retained_legacy(raw, payload):
        evidence_error("Unretained legacy evidence cannot bypass head assessment. Render again. GitHub was not called.")
    result = payload.get("result")
    if not isinstance(result, dict):
        evidence_error("Review evidence needs a structured result. GitHub was not called.")
    problems = validate_result(result, require_commands=True)
    if problems:
        evidence_error("Review result is incomplete: " + ", ".join(problems) + ". GitHub was not called.")
    try:
        ledger = (path.parent / name).read_bytes()
    except OSError:
        evidence_error("The bound review ledger is missing. Recover it or render again. GitHub was not called.")
    if hashlib.sha256(ledger).hexdigest() != payload["evidence"]["ledgerSha256"]:
        evidence_error("The bound review ledger changed. Render again and approve the new preview. GitHub was not called.")
    compare_evidence(ledger, result, require_scope=payload["evidence"]["version"] >= 2,
                     require_diagnostics=payload["evidence"]["version"] >= 3)
    return ledger


def keep_evidence(directory: Path, payload: dict, ledger: bytes) -> None:
    target = directory / evidence_name(payload)
    if target.is_symlink() or (target.exists() and target.read_bytes() != ledger):
        evidence_error("Bound review evidence differs; refusing to overwrite it.")
    if target.exists():
        return
    # Publish complete bytes without overwriting another renderer's binding.
    descriptor, temporary_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=directory)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(ledger)
        try:
            os.link(temporary, target)
        except FileExistsError:
            if target.is_symlink() or target.read_bytes() != ledger:
                evidence_error("Bound review evidence differs; refusing to overwrite it.")
    finally:
        temporary.unlink()


ARTIFACT_KIND = "cursor-review-artifacts-v1"


def artifact_root() -> Path:
    root = Path(os.environ.get("REVIEW_ARTIFACT_DIR") or Path(__file__).resolve().parents[1] / ".review-artifacts")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    return root.resolve()


def artifact_manifest(directory: Path) -> dict | None:
    record = read_json_object(directory / ".retention.json")
    return record if record and record.get("kind") == ARTIFACT_KIND else None


def managed_artifacts(path: Path) -> Path | None:
    root = artifact_root()
    for directory in path.resolve().parents:
        if directory == root:
            break
        if root in directory.parents and artifact_manifest(directory):
            return directory
    return None


def artifact_tree(directory: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(directory.rglob("*")):
        if path.is_symlink():
            raise SystemExit("Review artifacts contain a symlink; cleanup was refused.")
        if path.is_file() and path != directory / ".retention.json":
            digest.update(path.relative_to(directory).as_posix().encode())
            digest.update(b"\0")
            data = path.read_bytes()
            digest.update(len(data).to_bytes(8, "big"))
            digest.update(data)
    return digest.hexdigest()


def register_artifacts(directory: Path, payload: dict) -> None:
    record = artifact_manifest(directory) or {"kind": ARTIFACT_KIND, "identities": [], "posted": {}}
    identity = identity_of(payload)
    record["identities"] = sorted(set(record["identities"]) | {identity})
    record["state"] = "pending"
    write_checkpoint(directory / ".retention.json", record)


def refuse_discarded(payload: dict) -> None:
    if (artifact_root() / "discarded" / f"{identity_of(payload)}.json").exists():
        raise SystemExit("This review was explicitly discarded. Create a fresh review and preview; it was not posted.")


def retain_artifacts(raw: bytes, payload: dict, source: bytes | None = None, frozen: bool = False, ledger: bytes | None = None) -> Path:
    refuse_discarded(payload)
    directory = artifact_root() / f"preview-{hashlib.sha256(raw).hexdigest()}"
    if directory.is_symlink():
        raise SystemExit("The retained review directory is a symlink; refusing to write outside the store.")
    directory.mkdir(mode=0o700, exist_ok=True)
    if ledger is not None:
        keep_evidence(directory, payload, ledger)
    files = {"payload.json": raw}
    if source is not None:
        files["review.json"] = source
        files[f"source-{hashlib.sha256(source).hexdigest()}.json"] = source
    elif isinstance(payload.get("result"), dict):
        files["review.json"] = (json.dumps(payload["result"], indent=2, ensure_ascii=False) + "\n").encode()
    if frozen:
        files["payload.json.preview"] = raw
    for name, content in files.items():
        target = directory / name
        if target.is_symlink():
            raise SystemExit("A retained review file is a symlink; refusing to overwrite it.")
        if target.exists():
            if target.read_bytes() != content:
                if name == "review.json" and json_object(target.read_bytes()) == payload.get("result"):
                    continue
                raise SystemExit("Retained review bytes differ; refusing to overwrite the recovery copy.")
            continue
        temporary = directory / f".{name}.{os.getpid()}.tmp"
        temporary.write_bytes(content)
        temporary.chmod(0o600)
        os.replace(temporary, target)
    register_artifacts(directory, payload)
    return directory


def start_review(owner: str, repo: str, pull: int) -> None:
    if not NAME.fullmatch(owner) or not NAME.fullmatch(repo) or pull < 1:
        raise SystemExit("Invalid pull request target.")
    head, base, readable = read_pull(owner, repo, pull)
    if not readable:
        raise SystemExit("The pull request revision is unreadable.")
    directory = Path(tempfile.mkdtemp(prefix=f"run-{owner}-{repo}-{pull}-", dir=artifact_root()))
    write_checkpoint(directory / ".retention.json", {"kind": ARTIFACT_KIND, "identities": [], "posted": {}, "state": "pending"})
    write_checkpoint(directory / "review.json", {"owner": owner, "repo": repo, "pull": pull, "head": head, "base": base, "runtime": "linux"})
    (directory / "review.json").chmod(0o600)
    print(directory)


def retain_receipt(payload_path: Path, payload: dict, checkpoint_path: Path) -> None:
    receipt = read_json_object(checkpoint_path)
    if not receipt or receipt.get("state") != "posted":
        raise SystemExit("Review publication is unconfirmed; artifacts remain pending.")
    require_inline_complete(payload, receipt)
    identity = identity_of(payload)
    directories = [path for path in artifact_root().iterdir() if not path.is_symlink() and path.is_dir() and artifact_manifest(path)]
    working = managed_artifacts(payload_path)
    if working and working not in directories:
        directories.append(working)
    for directory in directories:
        record = artifact_manifest(directory)
        if record is None or identity not in record["identities"]:
            continue
        record["posted"][identity] = {"review_id": receipt["review_id"], "review_url": receipt["review_url"]}
        if all(key in record["posted"] for key in record["identities"]):
            record["state"] = "posted"
            record["treeSha256"] = artifact_tree(directory)
        write_checkpoint(directory / ".retention.json", record)


def cleanup_artifacts(directory: Path, instruction: str | None) -> None:
    root = artifact_root()
    if directory.is_symlink() or directory.resolve().parent != root:
        raise SystemExit("Cleanup accepts only a managed review directory directly under REVIEW_ARTIFACT_DIR.")
    directory = directory.resolve()
    record = artifact_manifest(directory)
    if record is None:
        raise SystemExit("No managed review artifact record; cleanup was refused.")
    if instruction is not None:
        if not instruction.strip():
            raise SystemExit("Discard requires the maintainer's explicit instruction.")
        audit = root / "discarded"
        audit.mkdir(mode=0o700, exist_ok=True)
        for identity in record["identities"] or [directory.name]:
            write_checkpoint(audit / f"{identity}.json", {"instruction": instruction, "decision": "discard"})
    elif record.get("state") != "posted" or record.get("treeSha256") != artifact_tree(directory):
        raise SystemExit("Review artifacts are pending or changed. Retain them until confirmed publication or an explicit discard instruction.")
    shutil.rmtree(directory)
    print("REVIEW_ARTIFACTS_REMOVED=1")


def show(path: Path) -> None:
    raw, payload = load_payload(path)
    refuse_scan(raw, payload)
    problems = validate(payload, raw)
    if problems:
        print("Payload is incomplete: " + ", ".join(problems), file=sys.stderr)
        raise SystemExit(2)
    ledger = require_evidence(path, raw, payload)
    if not raw.endswith(b"\n"):
        print("Payload file must end with a newline so the shown bytes are exact.", file=sys.stderr)
        raise SystemExit(2)
    frozen = preview_path(path)
    temporary = Path(str(frozen) + ".tmp")
    temporary.write_bytes(raw)
    os.chmod(temporary, 0o444)
    os.replace(temporary, frozen)
    os.chmod(frozen, 0o444)
    digest = hashlib.sha256(raw).hexdigest()
    retained = retain_artifacts(raw, payload, frozen=True, ledger=ledger)
    working = managed_artifacts(path)
    if working and working != retained:
        register_artifacts(working, payload)
    print(f"REVIEW_RETAINED={retained}", file=sys.stderr)
    print(f"PREVIEW_SHA256={digest}", file=sys.stderr)
    plan = operator_plan(payload.get("result"))
    if plan:
        print(plan, file=sys.stderr, end="")
    sys.stdout.buffer.write(raw)


def stamp(path: Path) -> None:
    raw, payload = load_payload(path)
    refuse_scan(raw, payload)
    match_problems = publication_matches(payload, raw)
    if "incomplete" in match_problems:
        print("The review is incomplete. GitHub was not called.", file=sys.stderr)
        raise SystemExit(2)
    if match_problems:
        print("Review result is incomplete: " + ", ".join(match_problems), file=sys.stderr)
        raise SystemExit(2)
    ledger = require_evidence(path, raw, payload)
    body = payload.get("body")
    if not isinstance(body, str):
        raise SystemExit("Payload body must be a string.")
    payload["body"] = MARKER.sub("", body).strip()
    payload["event"] = "COMMENT"
    digest = identity_of(payload)
    payload["body"] = f"{payload['body']}\n\n<!-- cursor-review:{digest} -->\n"
    text = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    refuse_scan(text.encode(), payload)
    path.write_text(text, encoding="utf-8")
    if ledger is None or payload.get("evidence", {}).get("version", 0) < 4:
        # Carry forward only a legacy snapshot already verified above.
        retain_artifacts(text.encode(), payload, ledger=ledger)
    frozen = preview_path(path)
    if frozen.exists():
        frozen.chmod(0o644)
        frozen.unlink()
    print(f"Stamped {digest}. GitHub was not called.")


def approve(payload_path: Path, approval_path: Path, preview_sha: str) -> None:
    if not isinstance(preview_sha, str) or not DIGEST.fullmatch(preview_sha):
        print("approve requires the PREVIEW_SHA256 printed by show.", file=sys.stderr)
        raise SystemExit(2)
    raw = payload_path.read_bytes()
    frozen_file = preview_path(payload_path)
    if not frozen_file.is_file():
        print("No preview is frozen. Run show and approve that digest. GitHub was not called.", file=sys.stderr)
        raise SystemExit(5)
    frozen = frozen_file.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if digest != preview_sha or hashlib.sha256(frozen).hexdigest() != preview_sha or frozen != raw:
        print("The file is not the preview that was shown. Run show again. GitHub was not called.", file=sys.stderr)
        raise SystemExit(5)
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError):
        print("Payload must be a JSON object.", file=sys.stderr)
        raise SystemExit(2) from None
    if not isinstance(payload, dict):
        print("Payload must be a JSON object.", file=sys.stderr)
        raise SystemExit(2)
    refuse_scan(raw, payload)
    problems = validate(payload, raw)
    if problems:
        print("Payload is incomplete: " + ", ".join(problems), file=sys.stderr)
        raise SystemExit(2)
    require_evidence(payload_path, raw, payload)
    refuse_discarded(payload)
    write_record(
        approval_path,
        {
            "decision": "approve",
            "payload_sha256": digest,
            "preview_sha256": preview_sha,
            "identity": identity_of(payload),
            "head": payload["head"],
            "base": payload["base"],
            "runtime": payload.get("runtime"),
            "owner": payload["owner"],
            "repo": payload["repo"],
            "pull": payload["pull"],
        },
    )
    print(f"Approved {digest} at {payload['head']}. GitHub was not called.")


def deny(approval_path: Path) -> None:
    write_record(approval_path, {"decision": "deny"})
    print("Denied. GitHub was not called.")


def publication_paths(approval_path: Path, owner: str, repo: str, pull: int, identity: str) -> tuple[Path, Path]:
    directory = approval_path.parent / ".review-publish"
    directory.mkdir(mode=0o700, exist_ok=True)
    key = hashlib.sha256(f"{owner}/{repo}#{pull}:{identity}".encode()).hexdigest()
    return directory / f"{key}.lock", directory / f"{key}.json"


def read_json_object(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None
    return value if isinstance(value, dict) else None


def write_record(path: Path, record: dict) -> None:
    previous = read_json_object(path) if path.is_file() else None
    generation = 0
    if previous is not None and isinstance(previous.get("generation"), int) and not isinstance(previous.get("generation"), bool):
        if previous["generation"] >= 0:
            generation = previous["generation"]
    record = {**record, "generation": generation + 1}
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def write_checkpoint(path: Path, record: dict) -> None:
    temporary = Path(str(path) + ".tmp")
    temporary.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def checkpoint_state(path: Path) -> str | None:
    if not path.is_file():
        return None
    value = read_json_object(path)
    if value is None:
        return "posting"
    state = value.get("state")
    if state in ("posting", "posted", "rejected"):
        return state
    return "posting"


def authorized_post(payload_path: Path, approval_path: Path) -> tuple[bytes, dict, dict, str]:
    if not approval_path.is_file():
        print("No approval file. GitHub was not called.", file=sys.stderr)
        raise SystemExit(4)
    approval = read_json_object(approval_path)
    if approval is None or approval.get("decision") != "approve":
        print("Approval was not granted. GitHub was not called.", file=sys.stderr)
        raise SystemExit(4)
    raw, payload = load_payload(payload_path)
    refuse_discarded(payload)
    refuse_scan(raw, payload)
    problems = validate(payload, raw)
    if problems:
        print("Payload is incomplete: " + ", ".join(problems), file=sys.stderr)
        raise SystemExit(2)
    digest = hashlib.sha256(raw).hexdigest()
    if (
        digest != approval.get("payload_sha256")
        or digest != approval.get("preview_sha256")
        or identity_of(payload) != approval.get("identity")
    ):
        print("The payload changed after approval. GitHub was not called.", file=sys.stderr)
        raise SystemExit(5)
    if payload.get("head") != approval.get("head"):
        print("The approved head does not match the payload. GitHub was not called.", file=sys.stderr)
        raise SystemExit(6)
    if payload.get("base") != approval.get("base") or payload.get("runtime") != approval.get("runtime"):
        print("The payload differs from the approved target. GitHub was not called.", file=sys.stderr)
        raise SystemExit(5)
    require_evidence(payload_path, raw, payload)
    return raw, payload, approval, digest


def operation_key(payload: dict, approval: dict, digest: str) -> tuple:
    return (
        payload.get("owner"),
        payload.get("repo"),
        payload.get("pull"),
        payload.get("base"),
        payload.get("head"),
        payload.get("runtime"),
        approval.get("identity"),
        digest,
        approval.get("generation"),
    )


def require_same_operation(payload_path: Path, approval_path: Path, pinned: tuple) -> None:
    _raw, payload, approval, digest = authorized_post(payload_path, approval_path)
    if operation_key(payload, approval, digest) != pinned:
        print("The approval record was replaced. GitHub was not called.", file=sys.stderr)
        raise SystemExit(5)


def read_pull(owner: str, repo: str, pull: int) -> tuple[object, object, bool]:
    code, stdout, stderr = gh_api("GET", f"repos/{owner}/{repo}/pulls/{pull}")
    if code != 0:
        print(stderr.decode("utf-8", errors="replace"), file=sys.stderr)
        raise SystemExit(1)
    try:
        current = json.loads(stdout.decode() or "{}")
    except json.JSONDecodeError:
        return None, None, False
    return interpret_pull(current, pull)


def reject_moved_revision(
    fetched_head: object,
    fetched_base: object,
    readable: bool,
    approved_head: str,
    approved_base: str,
) -> None:
    if not readable or fetched_head != approved_head or fetched_base != approved_base:
        print(
            "The pull request revision changed. Refresh the review and approve it again. GitHub was not called.",
            file=sys.stderr,
        )
        raise SystemExit(6)


def review_body(payload: dict) -> dict:
    return {
        "commit_id": payload["head"],
        "body": posted_body(payload),
        "event": "COMMENT",
        "comments": [
            {"path": item["path"], "line": item["line"], "side": item["side"], "body": item["body"]}
            for item in payload["comments"]
        ],
    }


def post(payload_path: Path, approval_path: Path, token_env: str | None = None) -> None:
    if not approval_path.is_file():
        print("No approval file. GitHub was not called.", file=sys.stderr)
        raise SystemExit(4)
    # The peek only chooses the lock. It is not authorization.
    peek = read_json_object(approval_path)
    if peek is None or peek.get("decision") != "approve":
        print("Approval was not granted. GitHub was not called.", file=sys.stderr)
        raise SystemExit(4)
    try:
        owner, repo, pull = peek["owner"], peek["repo"], int(peek["pull"])
        identity = str(peek["identity"])
    except (KeyError, TypeError, ValueError):
        print("Approval was not granted. GitHub was not called.", file=sys.stderr)
        raise SystemExit(4)
    lock_path, checkpoint_path = publication_paths(approval_path, owner, repo, pull, identity)
    lock = lock_path.open("a+")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        _raw, payload, approval, digest = authorized_post(payload_path, approval_path)
        if (
            payload.get("owner") != owner
            or payload.get("repo") != repo
            or payload.get("pull") != pull
            or str(approval.get("identity")) != identity
        ):
            print("The approval record was replaced. GitHub was not called.", file=sys.stderr)
            raise SystemExit(5)
        pinned = operation_key(payload, approval, digest)
        if "supersede" in payload and checkpoint_state(checkpoint_path) not in {"posted", "posting"}:
            print(
                "A re-review updates the existing summary. Render it with update. No review was created.",
                file=sys.stderr,
            )
            raise SystemExit(2)
        begin_publication(str(owner), str(repo), token_env)
        if isinstance(payload.get("result"), dict):
            inventory = thread_inventory(owner, repo, pull)
            require_same_operation(payload_path, approval_path, pinned)
            reject_moved_revision(inventory["head"], inventory["base"], True, payload["head"], payload["base"])
            classified = {item["source"] for item in payload["result"]["prior"]}
            # A retry after this review posted must not demand classification of
            # threads that review itself opened; a reply on them still does.
            journal = read_json_object(checkpoint_path)
            own_urls = set()
            if isinstance(journal, dict) and journal.get("state") == "posted" and isinstance(journal.get("comment_urls"), list):
                own_urls = {url for url in journal["comment_urls"] if isinstance(url, str)}
                if inline_targets(payload):
                    # Recover a lost native-comment response before demanding a
                    # classification of the thread this operation just opened.
                    comments = comments_of(owner, repo, pull)
                    require_same_operation(payload_path, approval_path, pinned)
                    for expected in inline_targets(payload):
                        visible = visible_inline(payload, expected, comments)
                        if visible is not None:
                            own_urls.add(visible["html_url"])
            if any(
                not thread["isResolved"]
                and thread["comments"][0]["url"] not in classified
                and not (own_urls and all(comment["url"] in own_urls for comment in thread["comments"]))
                for thread in inventory["threads"]
            ):
                raise SystemExit("An open earlier review thread was not classified. Re-review its discussion before publication.")
        for action in resolution_targets(payload):
            checked_thread(payload, action)
            require_same_operation(payload_path, approval_path, pinned)
        if inline_targets(payload):
            comments = comments_of(owner, repo, pull)
            require_same_operation(payload_path, approval_path, pinned)
            for expected in inline_targets(payload):
                checked_inline_snapshot(payload, expected, comments)
        require_same_operation(payload_path, approval_path, pinned)
        require_published_diff_findings(payload)
        require_same_operation(payload_path, approval_path, pinned)
        post_locked(payload_path, approval_path, payload, approval, digest, pinned, checkpoint_path, token_env)
        publish_inline_comments(payload_path, approval_path, payload, pinned, checkpoint_path)
        resolve_threads(payload_path, approval_path, payload, pinned, checkpoint_path, token_env)
        retain_receipt(payload_path, payload, checkpoint_path)
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


def post_locked(
    payload_path: Path,
    approval_path: Path,
    payload: dict,
    approval: dict,
    digest: str,
    pinned: tuple,
    checkpoint_path: Path,
    token_env: str | None = None,
) -> None:
    owner, repo, pull = payload["owner"], payload["repo"], payload["pull"]
    token = _publication_token
    if not token:
        refuse_publication("No GitHub credential is available. GitHub was not called.")
    approved_head = payload["head"]
    approved_base = payload["base"]
    marker = f"<!-- cursor-review:{approval['identity']} -->"
    fetched_head, fetched_base, readable = read_pull(owner, repo, pull)
    require_same_operation(payload_path, approval_path, pinned)
    reject_moved_revision(fetched_head, fetched_base, readable, approved_head, approved_base)
    reviews = reviews_of(owner, repo, pull)
    require_same_operation(payload_path, approval_path, pinned)
    existing = matching_review(reviews, marker)
    if existing is not None:
        if "update" in payload:
            checked_update_review(payload, existing, delivered=True)
        record_visible_review(owner, repo, pull, existing, digest, checkpoint_path, approved_head, True, payload=payload)
        supersede_previous(payload_path, approval_path, payload, pinned, existing["id"])
        return
    journal = read_json_object(checkpoint_path)
    if isinstance(journal, dict) and journal.get("state") == "posted":
        prior = review_with_id(reviews, journal.get("review_id"))
        if prior is not None:
            if "update" in payload:
                checked_update_review(payload, prior)
            record_visible_review(owner, repo, pull, prior, digest, checkpoint_path, approved_head, True, payload=payload)
            supersede_previous(payload_path, approval_path, payload, pinned, prior["id"])
            return
        label = journal.get("review_id")
        shown = label if isinstance(label, int) and not isinstance(label, bool) else "unknown"
        print(f"Confirmed review {shown} is not visible. GitHub was not called again.", file=sys.stderr)
        raise SystemExit(1)
    if checkpoint_state(checkpoint_path) == "posting":
        print("The previous post did not confirm delivery. GitHub was not called again.", file=sys.stderr)
        raise SystemExit(1)
    updating = "update" in payload
    endpoint = f"repos/{owner}/{repo}/pulls/{pull}/reviews"
    if updating:
        checked_update_review(payload, review_with_id(reviews, payload["update"]["review"]), original=True)
        endpoint += f"/{payload['update']['review']}"
    write_checkpoint(
        checkpoint_path,
        {"state": "posting", "payload_sha256": digest, "head": approved_head, "base": approved_base},
    )
    try:
        if updating:
            code, stdout, _stderr = gh_api("GET", endpoint, token=token)
            require_same_operation(payload_path, approval_path, pinned)
            if code != 0:
                raise SystemExit("The existing review could not be rechecked. No review was updated.")
            checked_update_review(payload, json_object(stdout), original=True)
        # The reviews lookup is the last preparatory read. Fetch the remote
        # revision again and re-read the pinned approval. The credential was
        # selected once, before the first gh call. A push after this fetch is
        # not covered. A changed revision or approval is not sent.
        fetched_head, fetched_base, readable = read_pull(owner, repo, pull)
        reject_moved_revision(fetched_head, fetched_base, readable, approved_head, approved_base)
        require_same_operation(payload_path, approval_path, pinned)
        if not updating:
            superseding = None
            if "supersede" in payload:
                superseding = payload["supersede"]["review"]
                checked_supersede_target(payload, review_with_id(reviews, superseding))
            refuse_second_summary(payload["body"], reviews, owner, repo, pull, superseding)
            require_same_operation(payload_path, approval_path, pinned)
    except SystemExit:
        # The request was not sent. Drop the checkpoint so it is not an unsettled delivery.
        checkpoint_path.unlink(missing_ok=True)
        raise
    code, stdout, stderr = gh_api(
        "PUT" if updating else "POST",
        endpoint,
        {"body": posted_body(payload)} if updating else review_body(payload),
        token=token,
    )
    if code != 0:
        if re.search(rb"\bHTTP\s+403\b", stderr, re.IGNORECASE):
            if token_env is None:
                print(
                    "GitHub denied the App review request (HTTP 403). Check this installation's "
                    "Pull requests: write grant and repository access. No discussion comment was sent.",
                    file=sys.stderr,
                )
            else:
                print(
                    "GitHub denied the personal access token review request (HTTP 403). "
                    "The token needs pull request write access. No discussion comment was sent.",
                    file=sys.stderr,
                )
        recovered = matching_review(reviews_of(owner, repo, pull), marker)
        if recovered is not None:
            if updating:
                checked_update_review(payload, recovered, delivered=True)
            record_visible_review(owner, repo, pull, recovered, digest, checkpoint_path, approved_head, True, payload=payload)
            supersede_previous(payload_path, approval_path, payload, pinned, recovered["id"])
            return
        detail = stderr.decode("utf-8", errors="replace")
        if PROVEN_REJECTION.search(detail):
            write_checkpoint(checkpoint_path, {"state": "rejected", "payload_sha256": digest, "head": payload["head"]})
            print(redact_secret(detail), file=sys.stderr)
            raise SystemExit(1)
        print("Delivery is unknown. GitHub was not called again.", file=sys.stderr)
        print(redact_secret(detail), file=sys.stderr)
        raise SystemExit(1)
    try:
        created = json.loads(stdout.decode() or "{}")
    except json.JSONDecodeError:
        created = None
    if not isinstance(created, dict) or not isinstance(created.get("id"), int) or isinstance(created.get("id"), bool):
        print("Delivery is unknown. GitHub was not called again.", file=sys.stderr)
        raise SystemExit(1)
    if updating:
        checked_update_review(payload, created, delivered=True)
        visible = review_with_id(reviews_of(owner, repo, pull), payload["update"]["review"])
        checked_update_review(payload, visible, delivered=True)
        created = visible
    record_visible_review(owner, repo, pull, created, digest, checkpoint_path, approved_head, False, payload=payload)
    supersede_previous(payload_path, approval_path, payload, pinned, created["id"])


def bind(owner: str, repo: str, pull: int, out: Path | None) -> None:
    if not NAME.fullmatch(owner) or not NAME.fullmatch(repo) or isinstance(pull, bool) or pull < 1:
        print("The pull request target is invalid. GitHub was not called.", file=sys.stderr)
        raise SystemExit(2)
    code, stdout, stderr = gh_api("GET", f"repos/{owner}/{repo}/pulls/{pull}")
    if code != 0:
        print(stderr.decode("utf-8", errors="replace"), file=sys.stderr)
        raise SystemExit(1)
    try:
        current = json.loads(stdout.decode() or "{}")
    except json.JSONDecodeError:
        current = None
    head, base, readable = interpret_pull(current, pull)
    if not readable:
        print("The pull request revision is unreadable. No GitHub changes were made.", file=sys.stderr)
        raise SystemExit(2)
    revision = {"owner": owner, "repo": repo, "pull": pull, "base": base, "head": head, "runtime": "linux"}
    if out is None:
        json.dump(revision, sys.stdout, indent=2)
        sys.stdout.write("\n")
        print("Recorded the pull request revision from GitHub. No GitHub changes were made.", file=sys.stderr)
        return
    if out.exists():
        recorded = read_json_object(out)
        if recorded is None:
            print("The review file is not a JSON object. No GitHub changes were made.", file=sys.stderr)
            raise SystemExit(2)
        same = (
            recorded.get("owner") == owner
            and recorded.get("repo") == repo
            and recorded.get("pull") == pull
            and recorded.get("base") == base
            and recorded.get("head") == head
            and recorded.get("runtime") == "linux"
        )
        if not same:
            print(
                "The pull request revision changed. Refresh the review and approve it again. No GitHub changes were made.",
                file=sys.stderr,
            )
            raise SystemExit(6)
        print("The GitHub revision matches the recorded review. No GitHub changes were made.")
        return
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(revision, indent=2) + "\n", encoding="utf-8")
    print("Recorded the pull request revision from GitHub. No GitHub changes were made.")


def render(source: Path, dest: Path, ledger_path: Path | None = None) -> None:
    raw, result = load_payload(source)
    refuse_scan(raw, result)
    problems = validate_result(result, require_commands=True, require_inline=True)
    if problems:
        print("Review result is incomplete: " + ", ".join(problems), file=sys.stderr)
        raise SystemExit(2)
    try:
        ledger = (ledger_path or source.with_name("ledger.json")).read_bytes()
    except OSError:
        evidence_error("Review evidence ledger is missing. Complete ledger.json before rendering. GitHub was not called.")
    compare_evidence(ledger, result, require_scope=True, require_diagnostics=True)
    body, comments = public_review(result, inline_updates=True)
    payload = {
        "owner": result["owner"],
        "repo": result["repo"],
        "pull": result["pull"],
        "base": result["base"],
        "head": result["head"],
        "runtime": result["runtime"],
        "event": "COMMENT",
        "body": body,
        "comments": comments,
        "result": result,
        "evidence": {"version": 4, "ledgerSha256": hashlib.sha256(ledger).hexdigest()},
    }
    if "update" in result:
        payload["update"] = result["update"]
    if "supersede" in result:
        payload["supersede"] = result["supersede"]
    text = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    refuse_scan(text.encode(), payload)
    dest.parent.mkdir(parents=True, exist_ok=True)
    keep_evidence(dest.parent, payload, ledger)
    temporary = dest.with_name(f".{dest.name}.{os.getpid()}.tmp")
    temporary.write_text(text, encoding="utf-8")
    os.replace(temporary, dest)
    retained = retain_artifacts(text.encode(), payload, source=raw, ledger=ledger)
    working = managed_artifacts(dest)
    if working and working != retained:
        register_artifacts(working, payload)
    print(f"REVIEW_RETAINED={retained}", file=sys.stderr)
    print(f"REVIEW_OUTCOME={result['outcome']}", file=sys.stderr)
    if result["outcome"] == "incomplete":
        print("The review is incomplete and cannot be published. GitHub was not called.", file=sys.stderr)
    else:
        print("Rendered the review. GitHub was not called.", file=sys.stderr)


def main() -> None:
    parser = argparse.ArgumentParser(description="Show or post an approved COMMENT review.")
    parser.add_argument("command", choices=("show", "stamp", "approve", "deny", "post", "render", "bind", "threads", "reviews", "start", "cleanup", "auth-info"))
    parser.add_argument("payload", nargs="?", type=Path)
    parser.add_argument("approval", nargs="?", type=Path)
    parser.add_argument("preview", nargs="?")
    parser.add_argument("extra", nargs="?")
    parser.add_argument("--discard-instruction")
    parser.add_argument(
        "--token-env",
        metavar="NAME",
        help=(
            "post, threads and reviews: read a GitHub personal access token (ghp_ or github_pat_) from "
            "environment variable NAME and send it as GH_TOKEN on every gh call, including "
            "thread reads. NAME is the variable's name; do not pass the token on the command line. "
            "Omit this option to mint a GitHub App installation token instead."
        ),
    )
    args = parser.parse_args()
    if args.discard_instruction is not None and args.command != "cleanup":
        parser.error("--discard-instruction is only valid with cleanup")
    if args.token_env is not None and args.command not in {"post", "threads", "reviews"}:
        parser.error("--token-env is only valid with post, threads and reviews")
    if args.command == "auth-info":
        auth_info()
    elif args.command == "cleanup":
        if args.payload is None:
            parser.error("cleanup requires a managed review directory")
        cleanup_artifacts(args.payload, args.discard_instruction)
    elif args.command == "show":
        if args.payload is None:
            parser.error("show requires a payload file")
        show(args.payload)
    elif args.command == "stamp":
        if args.payload is None:
            parser.error("stamp requires a payload file")
        stamp(args.payload)
    elif args.command == "approve":
        if args.payload is None or args.approval is None or args.preview is None:
            parser.error("approve requires a payload file, an approval file, and the shown preview digest")
        approve(args.payload, args.approval, args.preview)
    elif args.command == "deny":
        if args.payload is None:
            parser.error("deny requires an approval file")
        deny(args.payload)
    elif args.command == "render":
        if args.payload is None or args.approval is None:
            parser.error("render requires a result file and an output file")
        render(args.payload, args.approval, Path(args.preview) if args.preview else None)
    elif args.command in {"bind", "threads", "reviews", "start"}:
        if args.payload is None or args.approval is None or args.preview is None:
            parser.error("bind requires owner, repo, and pull")
        try:
            pull = int(args.preview)
        except ValueError:
            parser.error("bind pull must be an integer")
        if args.command == "start":
            start_review(str(args.payload), str(args.approval), pull)
        elif args.command in {"threads", "reviews"}:
            begin_publication(str(args.payload), str(args.approval), args.token_env)
            if args.command == "threads":
                inventory = thread_inventory(str(args.payload), str(args.approval), pull)
            else:
                inventory = reviews_of(str(args.payload), str(args.approval), pull)
                comments = comments_of(str(args.payload), str(args.approval), pull)
                for review in inventory:
                    if isinstance(review.get("body"), str):
                        review["bodySha256"] = hashlib.sha256(review["body"].encode()).hexdigest()
                    review["comments"] = [{**comment, "bodySha256": hashlib.sha256(comment["body"].encode()).hexdigest()}
                                          for comment in comments if comment.get("pull_request_review_id") == review.get("id")
                                          and isinstance(comment.get("body"), str)]
            json.dump(inventory, sys.stdout, indent=2)
            sys.stdout.write("\n")
        else:
            bind(str(args.payload), str(args.approval), pull, Path(args.extra) if args.extra else None)
    else:
        if args.payload is None or args.approval is None:
            parser.error("post requires a payload file and an approval file")
        post(args.payload, args.approval, args.token_env)


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        raise SystemExit(0) from None
