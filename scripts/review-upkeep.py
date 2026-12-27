#!/usr/bin/env python3
"""State, proofs and sync checks for the review-upkeep skill.

    review-upkeep.py start [--since REF]   open an audit and list its work
    review-upkeep.py status                what the open audit still has to do
    review-upkeep.py prove ID --test FILE::NAME --mutation PATCH [--expect TEXT] -- COMMAND...
    review-upkeep.py reprove               repeat the proofs of an earlier working tree
    review-upkeep.py record ID --outcome OUTCOME [--test FILE::NAME] [--file PATH] --note TEXT
                             (--eval CASE | --no-eval WHY) (--rule ID | --no-rule WHY)
    review-upkeep.py sync                  compare the copies of the review instructions
    review-upkeep.py finish --review TEXT  close the audit; the next one starts from it

The state file holds the previous audit and the open one. An audit covers the
commits since the previous one, the changelog sections they changed, the review
components they touched, and defects an earlier audit reported and nobody
closed. Work already recorded is never listed again, and an interrupted audit
continues where it stopped.

Everything here is local: git, the working tree and temporary copies. It calls
no model, no GitHub API and no Cursor service.
"""
from __future__ import annotations

import argparse
import contextlib
import datetime
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATE = Path(".cursor/skills/review-upkeep/state.json")
PROOF_SECONDS = 900
MUTATION_LIMIT = 16 * 1024

# outcome: (needs a test, needs a proof, meaning)
OUTCOMES = {
    "covered": (True, False, "an existing scenario already catches it"),
    "added": (True, True, "a new scenario catches it"),
    "changed": (True, True, "an existing scenario was changed to catch it"),
    "instructions": (False, False, "review instructions were changed"),
    "reported": (False, False, "a defect outside the review components, left for its owner"),
    "closed": (False, False, "a defect reported earlier is fixed"),
    "not-applicable": (False, False, "nothing here a test, probe, eval or instruction could catch"),
}

# A test shows that the code breaks, not that a reviewer would notice, so these outcomes
# also need a decision on an eval case and on a reviewer rule.
NO_DECISION = {"not-applicable", "closed"}
DECISIONS = {"evals": ("eval", "an eval case under eval/review/cases"), "rules": ("rule", "a rule id in .greptile/config.json")}

# What the audit examines, and re-examines only after it changed.
COMPONENTS = {
    "publication": ["scripts/review-publish.py", "scripts/review-ledger.py", "scripts/complete-resolutions.py",
                    "test/review-publish*.ts", "test/fixtures/review-publish/**", "docs/pr-review.md"],
    "isolation": ["scripts/isolate-run.sh", "scripts/isolated-check.sh", "scripts/sandbox-tmpdir-preload.ts",
                  "test/isolated-check.test.ts", "test/check-cancellation.test.ts"],
    "contracts": ["scripts/review-*-contract*.mjs", "scripts/review-compaction-retry.mjs", "test/review-*-contract*.test.ts"],
    "live-runs": ["scripts/live-*", "scripts/*-standin.mjs", "scripts/lib/**", "test/live_*_test.py",
                  "test/review-scripts*.ts"],
    "evals": ["eval/**", "scripts/review-eval.py", "scripts/compaction-eval*", "scripts/narration-eval.mjs",
              "test/review-eval.test.ts", "test/compaction-eval*.test.ts"],
    "instructions": [".greptile/**", ".cursor/BUGBOT.md", ".cursor/config/bugbot.yaml", ".cursor/rules/**",
                     ".cursor/skills/review/**", "docs/review-rules.md", "docs/review-harness.md"],
    "test-runs": ["scripts/run-tests.ts", "scripts/lib/redact.ts", "scripts/lib/keep_output.py",
                  "scripts/lib/secret-patterns.json", "scripts/lib/processes.ts", "scripts/test-harness*",
                  "test/preload.ts", "test/diagnostics.ts", "test/process-cleanup*.ts", "test/network-guard.ts", "test/test-isolation.test.ts", "test/test_harness_test.py", ".github/workflows/*"],
    "upkeep": ["scripts/review-upkeep.py", ".cursor/skills/review-upkeep/SKILL.md", "test/review-upkeep.test.ts"],
}

# What an audit may modify. Product code and releases are not review components.
WRITABLE = [
    "test/**", "eval/**", ".greptile/**", ".cursor/BUGBOT.md", ".cursor/config/bugbot.yaml", ".cursor/rules/**",
    ".cursor/skills/review/**", ".cursor/skills/review-upkeep/**", ".github/workflows/ci.yml",
    "docs/review-rules.md", "docs/review-harness.md", "docs/pr-review.md", "docs/host-compat-acceptance.md",
    "AGENTS.md", "CONTRIBUTING.md", "tasks/**",
    "scripts/review-*", "scripts/isolate*", "scripts/live-*", "scripts/*-standin.mjs", "scripts/*-eval*",
    "scripts/complete-resolutions.py", "scripts/sandbox-tmpdir-preload.ts", "scripts/run-tests.ts",
    "scripts/test-harness*", "scripts/strip-copied-coverage.ts", "scripts/lib/**", "bunfig.toml", "codecov.yml",
]


class Refused(Exception):
    """A request the audit's rules do not allow. The message says what to do."""


def matches(name: str, patterns: list[str]) -> bool:
    for pattern in patterns:
        expression = re.escape(pattern).replace(r"\*\*", ".*").replace(r"\*", "[^/]*")
        if re.fullmatch(expression, name):
            return True
    return False


class Repo:
    def __init__(self, root: Path):
        self.root = root
        self.state_path = root / STATE

    def git(self, *args: str) -> str:
        done = subprocess.run(["git", *args], cwd=self.root, capture_output=True, text=True)
        if done.returncode:
            raise Refused(f"git {args[0]} failed: {done.stderr.strip()}")
        return done.stdout

    def commit(self, ref: str) -> str:
        return self.git("rev-parse", "--verify", f"{ref}^{{commit}}").strip()

    def load(self) -> dict:
        if not self.state_path.exists():
            return {"version": 1, "previous": None, "current": None}
        state = json.loads(self.state_path.read_text(encoding="utf-8"))
        if state.get("version") != 1:
            raise Refused(f"{STATE} has an unknown version.")
        return state

    def save(self, state: dict) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        fresh = self.state_path.with_suffix(".tmp")
        fresh.write_text(json.dumps(state, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(fresh, self.state_path)

    @contextlib.contextmanager
    def changing(self):
        """The state, saved when the block ends. One process at a time: a proof runs for minutes beside other calls."""
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        folder = os.open(self.state_path.parent, os.O_RDONLY)
        try:
            fcntl.flock(folder, fcntl.LOCK_EX)
            state = self.load()
            yield state
            self.save(state)
        finally:
            os.close(folder)

    def files(self) -> list[str]:
        listed = self.git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0")
        return sorted({name for name in listed if name and (self.root / name).is_file()})


def digest(repo: Repo, patterns: list[str], files: list[str]) -> str:
    total = hashlib.sha256()
    for name in files:
        if matches(name, patterns):
            total.update(name.encode() + b"\0" + hashlib.sha256((repo.root / name).read_bytes()).digest())
    return total.hexdigest()[:16]


def first_base(repo: Repo) -> str:
    """The release before the latest: its successor's pull requests are the newest complete set."""
    tags = [tag for tag in repo.git("tag", "--merged", "HEAD", "--sort=-v:refname", "v*").split() if re.fullmatch(r"v\d+\.\d+\.\d+", tag)]
    if len(tags) < 2:
        raise Refused("There is no earlier release to start from. Pass --since REF.")
    return tags[1]


def blobs(repo: Repo, commit: str) -> dict[str, str]:
    entries = (entry.split("\t", 1) for entry in repo.git("ls-tree", "-r", "-z", commit).split("\0") if entry)
    return {name: about.split()[2] for about, name in entries}


def own_changes(repo: Repo, audit: dict) -> dict[str, str | None]:
    """What this audit changed, as git will store it; None for a file it removed.

    Its files are in the working tree, or in commits that also saved its state.
    """
    names = set(touched(repo))
    for commit in repo.git("log", "--first-parent", "--no-merges", "--format=%H", f"{audit['commit']}..HEAD", "--", str(STATE)).split():
        names.update(repo.git("diff-tree", "--no-commit-id", "--name-only", "-r", "-z", commit).split("\0"))
    names = {name for name in names if matches(name, WRITABLE) and name != STATE.as_posix()}
    return {name: repo.git("hash-object", "--", name).strip() if (repo.root / name).is_file() else None for name in sorted(names)}


def merged_work(repo: Repo, base: str, head: str, own: dict[str, str | None]) -> list[dict]:
    """One item per pull request, and one per direct commit that is not only a release.

    Files as the previous audit left them (`own`) are not new work, so the commit
    or pull request that delivered that audit is listed only for what else it changed.
    """
    items: dict[str, dict] = {}
    log = repo.git("log", "--first-parent", "--reverse", "--format=%H%x1f%P%x1f%s%x1f%b%x1e", f"{base}..{head}")
    for entry in filter(str.strip, log.split("\x1e")):
        commit, parents, subject, body = entry.strip("\n").split("\x1f")
        pull = re.match(r"Merge pull request #(\d+)", subject) or re.search(r"\(#(\d+)\)$", subject)
        first = parents.split()[0]
        files = repo.git("diff", "--name-only", first, commit).split("\n")
        files = [name for name in files if name and name != STATE.as_posix()]
        if own.keys() & set(files):
            stored = blobs(repo, commit)
            files = [name for name in files if name not in own or stored.get(name) != own[name]]
        if not files:
            continue
        if pull:
            identity = f"pr-{pull[1]}"
            title = next((line.strip().removeprefix("* ") for line in body.split("\n") if line.strip()), subject)
        else:
            if subject.startswith("release: "):
                continue
            identity, title = f"commit-{commit[:12]}", subject
        item = items.setdefault(identity, {"id": identity, "kind": "change", "title": title[:200], "commits": [], "files": []})
        item["commits"].append(commit[:12])
        item["files"] = sorted({*item["files"], *files})[:60]
    return list(items.values())


def changelog_sections(text: str) -> dict[str, str]:
    parts = re.split(r"^## \[([^\]]+)\].*$", text, flags=re.M)
    return {name: body.strip() for name, body in zip(parts[1::2], parts[2::2])}


def changelog_work(repo: Repo, base: str) -> list[dict]:
    now = repo.root / "CHANGELOG.md"
    if not now.exists():
        return []
    shown = subprocess.run(["git", "show", f"{base}:CHANGELOG.md"], cwd=repo.root, capture_output=True, text=True)
    before = changelog_sections(shown.stdout if shown.returncode == 0 else "")
    known = {line for body in before.values() for line in body.split("\n") if line.startswith("- ")}
    items = []
    for name, body in changelog_sections(now.read_text(encoding="utf-8")).items():
        fresh = [line for line in body.split("\n") if line.startswith("- ") and line not in known]
        if fresh:
            items.append({"id": f"changelog-{name.lower()}", "kind": "changelog",
                          "title": f"{len(fresh)} new entries in [{name}]", "commits": [], "files": ["CHANGELOG.md"]})
    return items


def start(repo: Repo, since: str | None) -> dict:
    with repo.changing() as state:
        state["current"] = new_audit(repo, state, since)
        return state["current"]


def new_audit(repo: Repo, state: dict, since: str | None) -> dict:
    if state["current"]:
        raise Refused(f"An audit is open since {state['current']['started']}. Continue it (`status`) or `finish` it.")
    previous = state["previous"]
    base = repo.commit(since or (previous["commit"] if previous else first_base(repo)))
    head = repo.commit("HEAD")
    if subprocess.run(["git", "merge-base", "--is-ancestor", base, head], cwd=repo.root).returncode:
        raise Refused(f"{base[:12]} is not in this branch's history. Update the branch, or pass --since REF.")
    files = repo.files()
    digests = {name: digest(repo, patterns, files) for name, patterns in COMPONENTS.items()}
    audited = (previous or {}).get("components", {})
    items = merged_work(repo, base, head, (previous or {}).get("own", {})) + changelog_work(repo, base)
    items += [{"id": f"component-{name}", "kind": "component", "title": "changed since its last audit" if name in audited else "never audited",
               "commits": [], "files": COMPONENTS[name]} for name in COMPONENTS if audited.get(name) != digests[name]]
    for item in (previous or {}).get("items", []):
        if item.get("outcome") == "reported":
            identity = item["id"] if item["id"].startswith("open-") else f"open-{item['id']}"
            items.append({"id": identity, "kind": "open", "title": item["note"][:200], "commits": [], "files": item.get("files", [])})
    return {"commit": head, "since": base, "started": today(), "items": items}


def today() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")


def open_audit(state: dict) -> dict:
    if not state["current"]:
        raise Refused("No audit is open. Run `start`.")
    return state["current"]


def item_of(audit: dict, identity: str) -> dict:
    for item in audit["items"]:
        if item["id"] == identity:
            return item
    raise Refused(f"The open audit has no item {identity}. `status` lists them.")


def check_test(repo: Repo, reference: str) -> None:
    name, _, title = reference.partition("::")
    path = repo.root / name
    if Path(name).is_absolute() or ".." in Path(name).parts or not path.resolve().is_relative_to(repo.root):
        raise Refused("Name the test by a path inside the working tree.")
    if not title or not path.is_file():
        raise Refused(f"--test {reference}: name an existing file and a test in it, as FILE::NAME.")
    if title not in path.read_text(encoding="utf-8", errors="replace"):
        raise Refused(f"--test {reference}: the file does not contain that name.")


def working_tree(repo: Repo) -> str:
    """A digest of every file a proof copies, except the audit's own state.

    What a test reaches cannot be told from its text: helpers, fixtures, data
    read by a computed path, the code under test. So a proof is for one tree.
    """
    total = hashlib.sha256()
    for name in repo.files():
        if name != STATE.as_posix():
            path = repo.root / name
            total.update(f"{name}\0{os.access(path, os.X_OK)}\0".encode() + hashlib.sha256(path.read_bytes()).digest())
    return total.hexdigest()[:16]


def proofs_of(item: dict, reference: str) -> list[dict]:
    return [proof for proof in item.get("proofs", []) if proof["test"] == reference]


def undecided(item: dict) -> list[str]:
    """The reviewer decisions an item's outcome needs and lacks."""
    if item["outcome"] in NO_DECISION:
        return []
    return [option for key, (option, _) in DECISIONS.items() if not item.get(key) and not item.get(f"no-{option}")]


def reviewer_decisions(repo: Repo, chosen: dict) -> dict:
    """`chosen` without what was not given. Each named case and rule must exist."""
    given = {key: value for key, value in chosen.items() if value and (isinstance(value, list) or value.strip())}
    known = {
        "evals": {path.name for path in (repo.root / "eval/review/cases").glob("*") if path.is_dir()},
        "rules": {rule["id"] for rule in json.loads((repo.root / ".greptile/config.json").read_text(encoding="utf-8"))["rules"]},
    }
    for key, (option, what) in DECISIONS.items():
        if key in given and f"no-{option}" in given:
            raise Refused(f"Give --{option} or --no-{option}, not both.")
        for name in given.get(key, []):
            if name not in known[key]:
                raise Refused(f"--{option} {name}: name {what}.")
    return given


def record(repo: Repo, identity: str, outcome: str, tests: list[str], files: list[str], note: str, chosen: dict) -> None:
    with repo.changing() as state:
        record_in(repo, item_of(open_audit(state), identity), outcome, tests, files, note, chosen)


def record_in(repo: Repo, item: dict, outcome: str, tests: list[str], files: list[str], note: str, chosen: dict) -> None:
    needs_test, needs_proof, _ = OUTCOMES[outcome]
    if not note.strip():
        raise Refused("--note must say what was examined and why this outcome is right.")
    if needs_test and not tests:
        raise Refused(f"{outcome} needs at least one --test FILE::NAME.")
    for reference in tests:
        check_test(repo, reference)
        if needs_proof and not proofs_of(item, reference):
            raise Refused(f"{reference} needs a proof that it catches the error. Run `prove {item['id']}` first.")
    if outcome == "instructions" and not files:
        raise Refused("instructions needs the changed --file paths.")
    if outcome == "closed" and item["kind"] != "open":
        raise Refused("closed is only for a defect an earlier audit reported.")
    for name in files:
        if outcome == "instructions" and not matches(name, WRITABLE):
            raise Refused(f"{name} is not a review component.")
    decisions = reviewer_decisions(repo, chosen)
    missing = undecided({"outcome": outcome, **decisions})
    if missing:
        raise Refused("Decide whether a reviewer would catch this error: " + ", and ".join(
            f"--{option} or --no-{option} WHY" for option in missing) + ".")
    for key in ("evals", "no-eval", "rules", "no-rule"):
        item.pop(key, None)
    item.update({"outcome": outcome, "note": note.strip(), **decisions})
    for key, value in (("tests", tests), ("changed", files)):
        if value:
            item[key] = value
        else:
            item.pop(key, None)


def load_harness():
    """The local test harness: its source snapshot, and how it stops a check with everything the check started."""
    path = Path(__file__).resolve().parent / "test-harness.py"
    spec = importlib.util.spec_from_file_location("test_harness", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@contextlib.contextmanager
def interruptible(harness):
    """A signal ends the proof at its next checkpoint, so its processes and its copy never outlive it."""
    names = ("SIGINT", "SIGTERM", "SIGHUP")
    previous = {number: signal.signal(number, harness.record_signal)
                for number in (getattr(signal, name) for name in names if hasattr(signal, name))}
    try:
        yield
        harness.checkpoint()
    except harness.Cancelled as cancelled:
        raise SystemExit(128 + cancelled.signum) from cancelled
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)


def attempt(harness, command: list[str], copy: Path, environment: dict) -> tuple[int, str]:
    """Run the command and stop what it leaves behind. A file takes its output: a survivor could hold a pipe open."""
    harness.checkpoint()
    with tempfile.TemporaryFile() as output:
        child = subprocess.Popen(command, cwd=copy, env=environment, stdin=subprocess.DEVNULL,
                                 stdout=output, stderr=subprocess.STDOUT, start_new_session=os.name != "nt")
        try:
            deadline = time.monotonic() + PROOF_SECONDS
            while child.poll() is None:
                harness.checkpoint()
                if time.monotonic() >= deadline:
                    raise Refused(f"The command did not end within {PROOF_SECONDS} seconds.")
                time.sleep(0.05)
        finally:
            harness.settle(child)
        output.seek(0)
        return child.returncode, output.read().decode("utf-8", "replace")


def prove(repo: Repo, identity: str, reference: str, mutation: str, expect: str, command: list[str]) -> None:
    """The command passes on the working tree and fails, saying `expect`, once the error is put back."""
    item_of(open_audit(repo.load()), identity)
    check_test(repo, reference)
    if not command:
        raise Refused("Give the test command after --.")
    if not expect.strip():
        raise Refused("--expect must name what the failure says, such as the test's name.")
    if not mutation.strip() or len(mutation) > MUTATION_LIMIT:
        raise Refused(f"The mutation must be a patch of at most {MUTATION_LIMIT} characters.")
    test = Path(reference.partition("::")[0])
    if test.as_posix() in re.findall(r"^(?:---|\+\+\+) [ab]/(.+?)\t?$", mutation, re.M):
        raise Refused("The mutation changes the test itself. Put the error back into what the test checks.")
    harness = load_harness()
    proved = working_tree(repo)
    scratch = Path(tempfile.mkdtemp(prefix="upkeep-")).resolve()
    copy, control = scratch / "tree", scratch / "control"
    environment = {name: value for name, value in os.environ.items()
                   if not harness.keep_output.names_secret(name) and not name.startswith(("REVIEW_APP_", "GIT_CONFIG_"))}

    # Keep Git independent of both operator settings and system files the
    # macOS sandbox deliberately does not expose.
    environment.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)

    def run(tree: Path) -> tuple[int, str]:
        temporary = scratch / (tree.name + "-tmp")
        temporary.mkdir()
        env = {**environment, **dict.fromkeys(("TMPDIR", "TMP", "TEMP"), str(temporary))}
        return attempt(harness, command, tree, env)

    removable = True
    try:
        with interruptible(harness):
            copy.mkdir()
            harness.snapshot(repo.root, copy)
            # Neither attempt may inherit files written by the other, including
            # build output and dependency caches.
            for name in ("node_modules", "dist"):
                if (repo.root / name).is_dir():
                    shutil.copytree(repo.root / name, copy / name, symlinks=True)
            original = copy / test
            contents, mode = original.read_bytes(), original.stat().st_mode
            shutil.copytree(copy, control, symlinks=True)
            code, output = run(control)
            if code:
                raise Refused(f"The command fails without the mutation (exit {code}), so it proves nothing:\n{output[-4000:]}")
            applied = subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], cwd=copy, input=mutation, text=True,
                                     capture_output=True, env={**environment, "GIT_CEILING_DIRECTORIES": str(scratch)})
            if applied.returncode:
                raise Refused(f"The mutation does not apply: {applied.stderr.strip()}")
            # Git also accepts quoted and timestamped patch paths. Check the
            # applied result, independently of the spelling in the header.
            changed = copy / test
            if (not changed.resolve().is_relative_to(copy) or not changed.is_file()
                    or changed.read_bytes() != contents or changed.stat().st_mode != mode):
                raise Refused("The mutation changes the test itself. Put the error back into what the test checks.")
            code, broken = run(copy)
            if not code:
                raise Refused("The command still passes with the error put back. The scenario does not catch it.")
            if expect not in broken:
                raise Refused(f"The command fails, but not with {expect!r}:\n{broken[-4000:]}")
            if re.search(rf"^\(pass\) .*{re.escape(expect)}", broken, re.M):
                raise Refused(f"{expect!r} names a test that passed.")
    except harness.CleanupFailed:
        removable = False
        print(f"PROOF_COPY_RETAINED={scratch}", file=sys.stderr)
        raise
    finally:
        if removable:
            shutil.rmtree(scratch)
    proof = {"test": reference, "tree": proved, "command": command, "mutation": mutation, "expect": expect, "at": today()}
    with repo.changing() as state:
        item = item_of(open_audit(state), identity)
        item["proofs"] = [old for old in item.get("proofs", [])
                          if any(old[key] != proof[key] for key in ("test", "mutation", "command"))] + [proof]


def reprove(repo: Repo) -> int:
    """Repeat each proof of an earlier working tree, and name those that no longer hold. They stay as they were."""
    count, refused = 0, []
    tree = working_tree(repo)
    for item in open_audit(repo.load())["items"]:
        # An item still in work can have any of its proofs recorded; a finished one names its tests.
        for proof in [proof for proof in item.get("proofs", []) if proof["test"] in item.get("tests", [proof["test"]])]:
            if proof["tree"] == tree:
                continue
            try:
                prove(repo, item["id"], proof["test"], proof["mutation"], proof["expect"], proof["command"])
                count += 1
            except Refused as error:
                refused.append(f"{item['id']}, {proof['test']}: {error}")
    if refused:
        raise Refused(f"{count} proof(s) repeated, {len(refused)} refused:\n" + "\n".join(refused))
    return count


def plain(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("`", "")).strip()


def names_in(text: str) -> set[str]:
    return set(re.findall(r"`([^`]+)`", text))


def sync_problems(root: Path) -> list[str]:
    """Differences between .greptile, .cursor/rules, .cursor/BUGBOT.md and the review skill.

    .greptile/config.json and .greptile/files.json are the originals.
    """
    def read(name: str) -> str:
        return (root / name).read_text(encoding="utf-8")

    problems = []
    config = json.loads(read(".greptile/config.json"))
    rules = {rule["id"]: rule for rule in config["rules"]}
    bugbot = read(".cursor/BUGBOT.md")
    severity, listed = "", {}
    for line in bugbot.split("\n"):
        heading = re.match(r"## (\w+)$", line)
        if heading:
            severity = heading[1].lower()
        entry = re.match(r"`([a-z][a-z-]*)` \((.*?)\)\. (.*)$", line)
        if entry:
            listed[entry[1]] = (severity, entry[2], entry[3])
    folder = root / ".cursor/rules"
    # greptile-context.mdc is the copy of files.json, not a rule.
    copies = {path.stem for path in folder.glob("*.mdc")} - {"greptile-context"}
    for place, found in ((".cursor/rules", copies), (".cursor/BUGBOT.md", set(listed))):
        problems += [f"{place} lacks the rule {name}" for name in sorted(set(rules) - found)]
        problems += [f"{place} has the rule {name}, which .greptile/config.json lacks" for name in sorted(found - set(rules))]
    for name, rule in rules.items():
        scope = rule.get("scope")
        if name in copies:
            text = read(f".cursor/rules/{name}.mdc")
            header, _, body = text.partition("\nScope: ")
            where, _, body = body.partition("\n")
            fields = dict(re.findall(r"^(\w[\w ]*): (.*)$", header, re.M))
            if fields.get("Greptile id") != name:
                problems.append(f".cursor/rules/{name}.mdc names another rule id")
            if fields.get("Severity") != rule["severity"]:
                problems.append(f".cursor/rules/{name}.mdc has another severity than .greptile/config.json")
            if scope and (fields.get("globs", "").split(",") != scope or where.split(", ") != scope):
                problems.append(f".cursor/rules/{name}.mdc has another scope than .greptile/config.json")
            if (fields.get("alwaysApply") == "true") != (not scope):
                problems.append(f".cursor/rules/{name}.mdc: alwaysApply does not fit the rule's scope")
            if plain(body) != plain(rule["rule"]):
                problems.append(f".cursor/rules/{name}.mdc has another text than .greptile/config.json")
        if name in listed:
            level, where, body = listed[name]
            if level != rule["severity"]:
                problems.append(f".cursor/BUGBOT.md lists {name} under another severity than .greptile/config.json")
            # A semicolon introduces Bugbot's explanatory note on the lockfile.
            if scope and set(scope) != names_in(where.partition(";")[0]) or not scope and where != "all files":
                problems.append(f".cursor/BUGBOT.md has another scope for {name} than .greptile/config.json")
            # Bugbot may add a sentence for its own runs, never drop or reword the rule.
            if not plain(body).startswith(plain(rule["rule"])):
                problems.append(f".cursor/BUGBOT.md has another text for {name} than .greptile/config.json")
    readers = {".cursor/BUGBOT.md": bugbot, ".cursor/rules/greptile-context.mdc": read(".cursor/rules/greptile-context.mdc"),
               ".cursor/skills/review/SKILL.md": read(".cursor/skills/review/SKILL.md")}
    for file in json.loads(read(".greptile/files.json"))["files"]:
        if not (root / file["path"]).exists():
            problems.append(f".greptile/files.json names a missing file: {file['path']}")
        wanted = {file["path"], *file.get("scope", [])}
        for place, text in readers.items():
            if place.endswith("SKILL.md") and file["path"].startswith(".cursor/rules/"):
                continue  # The skill applies every rule file.
            if not any(wanted <= names_in(line) for line in text.split("\n")):
                problems.append(f"{place} does not load {file['path']} for the same files as .greptile/files.json")
    return problems


def touched(repo: Repo) -> list[str]:
    listing = repo.git("status", "--porcelain", "-z", "--untracked-files=all").split("\0")
    names, skip = [], False
    for entry in listing:
        if skip:  # The old name of a rename.
            names.append(entry)
            skip = False
        elif entry:
            names.append(entry[3:])
            skip = entry[0] in "RC"
    return names


def finish(repo: Repo, review: str) -> dict:
    with repo.changing() as state:
        audit = open_audit(state)
        complete(repo, audit)
        if not review.strip():
            raise Refused("--review must say what you found when you read the audit's whole diff for weakened checks.")
        audit["review"] = review.strip()
        state["previous"], state["current"] = audit, None
        return audit


def complete(repo: Repo, audit: dict) -> None:
    pending = [item["id"] for item in audit["items"] if "outcome" not in item]
    if pending:
        raise Refused(f"{len(pending)} item(s) have no outcome: {', '.join(pending[:20])}")
    open_decisions = [item["id"] for item in audit["items"] if undecided(item)]
    if open_decisions:
        raise Refused(f"{len(open_decisions)} item(s) have no eval or rule decision: {', '.join(open_decisions[:20])}. Record them again.")
    for item in audit["items"]:
        # A case or rule can be renamed or removed after the item was recorded.
        try:
            reviewer_decisions(repo, {key: item.get(key) for key in ("evals", "no-eval", "rules", "no-rule")})
        except Refused as error:
            raise Refused(f"{item['id']}: {error} Record it again.") from error
    foreign = [name for name in touched(repo) if not matches(name, WRITABLE)]
    if foreign:
        raise Refused("The working tree changes files an audit may not modify: " + ", ".join(foreign[:20]))
    problems = sync_problems(repo.root)
    if problems:
        raise Refused("The review instructions are not in sync:\n- " + "\n- ".join(problems))
    # Last, because a correction of anything above changes the tree again.
    tree = working_tree(repo)
    for item in audit["items"]:
        for reference in item["tests"] if OUTCOMES[item["outcome"]][1] else []:
            if all(proof["tree"] != tree for proof in proofs_of(item, reference)):
                raise Refused(f"{item['id']}: files changed since {reference} was proved. Run `reprove`, then `finish`.")
    files = repo.files()
    audit["finished"] = today()
    # Taken now, so the audit's own changes are not the next audit's work.
    audit["components"] = {name: digest(repo, patterns, files) for name, patterns in COMPONENTS.items()}
    audit["own"] = own_changes(repo, audit)


def show(audit: dict) -> None:
    done = [item for item in audit["items"] if "outcome" in item]
    print(f"Audit of {audit['since'][:12]}..{audit['commit'][:12]}, started {audit['started']}: "
          f"{len(done)} of {len(audit['items'])} items done.")
    for item in audit["items"]:
        state = item.get("outcome", "PENDING" + (" (proved)" if item.get("proofs") else ""))
        print(f"  {item['id']}: {state} - {item['title']}")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, default=ROOT, help=argparse.SUPPRESS)
    commands = parser.add_subparsers(dest="action", required=True)
    begin = commands.add_parser("start")
    begin.add_argument("--since", metavar="REF")
    commands.add_parser("status")
    commands.add_parser("reprove")
    commands.add_parser("sync")
    end = commands.add_parser("finish")
    end.add_argument("--review", default="", metavar="TEXT", help="what reading the audit's whole diff for weakened checks found")
    proof = commands.add_parser("prove")
    proof.add_argument("id")
    proof.add_argument("--test", required=True, metavar="FILE::NAME")
    proof.add_argument("--mutation", required=True, type=Path)
    proof.add_argument("--expect", help="what the failure prints; the test's name unless given")
    note = commands.add_parser("record")
    note.add_argument("id")
    note.add_argument("--outcome", required=True, choices=OUTCOMES,
                      help="; ".join(f"{name}: {meaning}" for name, (_, _, meaning) in OUTCOMES.items()))
    note.add_argument("--test", action="append", default=[], metavar="FILE::NAME")
    note.add_argument("--file", action="append", default=[], metavar="PATH")
    note.add_argument("--note", required=True)
    for key, (option, what) in DECISIONS.items():
        note.add_argument(f"--{option}", dest=key, action="append", default=[], metavar=option.upper(), help=what)
        note.add_argument(f"--no-{option}", dest=f"no-{option}", default="", metavar="WHY", help=f"why none is needed: {what}")
    command: list[str] = []
    if "--" in argv:
        split = argv.index("--")
        argv, command = argv[:split], argv[split + 1:]
    args = parser.parse_args(argv)
    repo = Repo(args.root.resolve())
    try:
        if args.action == "start":
            show(start(repo, args.since))
        elif args.action == "status":
            show(open_audit(repo.load()))
        elif args.action == "prove":
            expect = args.test.partition("::")[2] if args.expect is None else args.expect
            prove(repo, args.id, args.test, args.mutation.read_text(encoding="utf-8"), expect, command)
            print(f"PROVED={args.id}")
        elif args.action == "reprove":
            print(f"REPROVED={reprove(repo)}")
        elif args.action == "record":
            chosen = {name: getattr(args, name) for name in ("evals", "no-eval", "rules", "no-rule")}
            record(repo, args.id, args.outcome, args.test, args.file, args.note, chosen)
            print(f"RECORDED={args.id} {args.outcome}")
        elif args.action == "finish":
            audit = finish(repo, args.review)
            print(f"FINISHED={audit['commit']} items={len(audit['items'])}")
        else:
            problems = sync_problems(repo.root)
            for problem in problems:
                print(problem)
            print("INSTRUCTIONS=" + ("different" if problems else "in-sync"))
            return 1 if problems else 0
    except Refused as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError) as error:
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
