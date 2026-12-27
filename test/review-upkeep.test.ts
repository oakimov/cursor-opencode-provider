import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noteProcess } from "./diagnostics.js"
import { posixOnly } from "./platform.js"

setDefaultTimeout(30_000)

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/review-upkeep.py")
const STATE = ".cursor/skills/review-upkeep/state.json"

function python(args: string[], cwd = root) {
  return noteProcess(args.join(" "), spawnSync("python3", ["-B", script, ...args], { cwd, encoding: "utf8" }))
}

const sources = [".greptile", ".cursor/rules", ".cursor/BUGBOT.md", ".cursor/skills/review/SKILL.md",
  "docs/review-rules.md", "docs/cache-log-runbook.md", "docs/host-compat-acceptance.md", "AGENTS.md", "CONTRIBUTING.md"]

/** A repository with two releases, a merged pull request and a direct fix after the first one. */
function repository() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-upkeep-test-")))
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
  }
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: directory, env, encoding: "utf8" })
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
    return result.stdout.trim()
  }
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true })
    fs.writeFileSync(path.join(directory, file), text)
  }
  const commit = (message: string) => { git("add", "-A"); git("commit", "-q", "-m", message) }
  git("init", "-q", "-b", "main")
  for (const source of sources) fs.cpSync(path.join(root, source), path.join(directory, source), { recursive: true })
  write("CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-01-01\n\n- Old entry\n")
  write("src/sum.sh", 'echo "$(($1 + $2))"\n')
  write("test/sum.sh", '[ "$(sh src/sum.sh 2 2)" = 4 ] && echo "sum of twos: ok" || { echo "sum of twos: failed"; exit 1; }\n')
  commit("release: v0.1.0")
  git("tag", "v0.1.0")
  git("checkout", "-q", "-b", "change")
  write("src/sum.sh", '# checked\necho "$(($1 + $2))"\n')
  commit("work")
  git("checkout", "-q", "main")
  git("merge", "-q", "--no-ff", "change", "-m", "Merge pull request #7 from someone/change", "-m", "* Keep the sum exact")
  write("test/other.txt", "fixed directly\n")
  commit("fix: a direct correction")
  write("CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-02-01\n\n- Sums stay exact\n\n## [0.1.0] - 2026-01-01\n\n- Old entry\n")
  commit("release: v0.2.0")
  git("tag", "v0.2.0")
  const run = (...args: string[]) => python(["--root", directory, ...args], directory)
  const state = () => JSON.parse(fs.readFileSync(path.join(directory, STATE), "utf8")) as {
    previous: { commit: string; own: Record<string, string | null>; items: { id: string; outcome: string; proofs?: { mutation: string }[] }[] } | null
    current: { items: { id: string; title: string; files: string[]; outcome?: string }[] } | null
  }
  return { directory, git, write, commit, run, state, remove: () => fs.rmSync(directory, { recursive: true, force: true }) }
}

const breaks = "--- a/src/sum.sh\n+++ b/src/sum.sh\n@@ -1,2 +1,2 @@\n # checked\n-echo \"$(($1 + $2))\"\n+echo \"$(($1 + $2 + 1))\"\n"
const undecided = ["--no-eval", "no reviewer saw it", "--no-rule", "no reviewer saw it"]
// 2 * 2 is 4 as well: the existing check cannot see this one.
const hides = breaks.replace("$1 + $2 + 1", "$1 * $2")

describe.skipIf(posixOnly)("an audit", () => {
  test("lists only new work, needs proof for a new scenario, and starts the next one where it ended", () => {
    const repo = repository()
    try {
      const patch = path.join(repo.directory, "..", `${path.basename(repo.directory)}.patch`)
      const started = repo.run("start")
      expect(started.status, started.stderr).toBe(0)
      const ids = repo.state().current!.items.map((item) => item.id)
      expect(ids).toContain("pr-7")
      expect(repo.state().current!.items.find((item) => item.id === "pr-7")!.title).toBe("Keep the sum exact")
      expect(ids.filter((id) => id.startsWith("commit-"))).toHaveLength(1)
      expect(ids.filter((id) => id.startsWith("changelog-"))).toEqual(["changelog-0.2.0"])
      expect(ids.filter((id) => id.startsWith("component-")).sort()).toEqual([
        "component-contracts", "component-evals", "component-instructions", "component-isolation",
        "component-live-runs", "component-publication", "component-test-runs", "component-upkeep",
      ])
      // An interrupted audit is continued, not replaced.
      expect(repo.run("start").stderr).toContain("An audit is open")

      const added = ["record", "pr-7", "--outcome", "added", "--test", "test/sum.sh::sum of twos", "--note", "checks the sum", ...undecided]
      expect(repo.run(...added).stderr).toContain("needs a proof")
      const prove = (mutation: string, expected = "sum of twos: failed") => {
        fs.writeFileSync(patch, mutation)
        return repo.run("prove", "pr-7", "--test", "test/sum.sh::sum of twos", "--mutation", patch, "--expect", expected, "--", "sh", "test/sum.sh")
      }
      try {
        expect(prove(hides).stderr).toContain("still passes with the error put back")
        expect(prove(breaks, "another failure").stderr).toContain("not with 'another failure'")
        expect(prove("not a patch\n").stderr).toContain("does not apply")
        expect(prove(breaks.replaceAll("src/sum.sh", "test/sum.sh")).stderr).toContain("changes the test itself")
        expect(repo.run(...added).stderr).toContain("needs a proof")
        const proved = prove(breaks)
        expect(proved.status, proved.stderr).toBe(0)
      } finally {
        fs.rmSync(patch, { force: true })
      }
      // The proof ran on a copy.
      expect(repo.git("status", "--porcelain")).toBe(`?? ${path.dirname(STATE)}/`)
      expect(repo.run("record", "pr-7", "--outcome", "added", "--test", "test/sum.sh::no such check", "--note", "x", ...undecided).stderr)
        .toContain("does not contain that name")
      expect(repo.run(...added).status).toBe(0)

      expect(repo.run("finish").stderr).toContain("have no outcome")
      for (const item of repo.state().current!.items) {
        if (item.outcome) continue
        const outcome = item.id.startsWith("commit-") ? "reported" : "not-applicable"
        expect(repo.run("record", item.id, "--outcome", outcome, "--note", `examined ${item.id}`,
          ...(outcome === "reported" ? undecided : [])).status).toBe(0)
      }
      // Product code is outside the permission to modify.
      repo.write("src/sum.sh", "changed\n")
      expect(repo.run("finish").stderr).toContain("may not modify: src/sum.sh")
      repo.git("checkout", "-q", "src/sum.sh")
      // Part of the audit is committed on the way; the rest is still in the tree when it ends.
      repo.write("test/early.txt", "a scenario\n")
      repo.commit("audit, first part")
      repo.write("test/late.txt", "another\n")
      repo.write("test/reworked.txt", "as the audit left it\n")
      fs.rmSync(path.join(repo.directory, "test/other.txt"))
      expect(repo.run("reprove").stdout).toBe("REPROVED=1\n")
      const bugbot = path.join(repo.directory, ".cursor/BUGBOT.md")
      const originalBugbot = fs.readFileSync(bugbot, "utf8")
      fs.writeFileSync(bugbot, originalBugbot.replace("## Medium", "## Low"))
      expect(repo.run("finish").stderr).toContain("not in sync")
      fs.writeFileSync(bugbot, originalBugbot)
      const finished = repo.run("finish", "--review", "read the diff")
      expect(finished.status, finished.stderr).toBe(0)
      expect(Object.keys(repo.state().previous!.own)).toEqual(["test/early.txt", "test/late.txt", "test/other.txt", "test/reworked.txt"])
      expect(repo.state().current).toBeNull()
      expect(repo.state().previous!.items.find((item) => item.id === "pr-7")!.proofs![0]!.mutation).toBe(breaks)

      // Its own commits are finished work; what a review of them or a later commit changed is not.
      repo.git("checkout", "-q", "-b", "audit")
      repo.commit("audit")
      repo.write("test/reworked.txt", "after its review\n")
      repo.commit("review")
      repo.git("checkout", "-q", "main")
      repo.git("merge", "-q", "--no-ff", "audit", "-m", "Merge pull request #8 from someone/audit", "-m", "The audit")
      repo.write("scripts/isolate-run.sh", "# changed later\n")
      repo.commit("fix: isolation")
      expect(repo.run("start").status).toBe(0)
      const items = repo.state().current!.items
      const next = items.map((item) => item.id)
      expect(next).not.toContain("pr-7")
      expect(items.find((item) => item.id === "pr-8")!.files).toEqual(["test/reworked.txt"])
      expect(next.filter((id) => id.startsWith("commit-"))).toEqual([`commit-${repo.git("rev-parse", "HEAD").slice(0, 12)}`])
      expect(next.filter((id) => id.startsWith("changelog-"))).toEqual([])
      expect(next.filter((id) => id.startsWith("component-"))).toEqual(["component-isolation"])
      // The reported defect stays on the list until it is closed.
      expect(next.filter((id) => id.startsWith("open-commit-"))).toHaveLength(1)
      expect(repo.state().previous).not.toBeNull()
    } finally {
      repo.remove()
    }
  })
})

/** An audit in `repo` whose only pending item is pr-7. */
function auditOf(repo: ReturnType<typeof repository>) {
  const patch = path.join(repo.directory, ".git", "error.patch")
  fs.writeFileSync(patch, breaks)
  expect(repo.run("start").status).toBe(0)
  for (const { id } of repo.state().current!.items) {
    if (id !== "pr-7") expect(repo.run("record", id, "--outcome", "not-applicable", "--note", "examined").status).toBe(0)
  }
  return {
    prove: (...command: string[]) => ["prove", "pr-7", "--test", "test/sum.sh::sum of twos", "--mutation", patch, "--expect", "sum of twos: failed", "--", ...command],
    record: (outcome = "added") => repo.run("record", "pr-7", "--outcome", outcome, "--test", "test/sum.sh::sum of twos", "--note", "checks the sum", ...undecided),
  }
}

describe.skipIf(posixOnly)("the reviewer's side", () => {
  test("needs an eval and a rule decision for every error, and a read of the audit's own diff", () => {
    const repo = repository()
    try {
      repo.write("eval/review/cases/lost-sum/base/CONTRACT.md", "Sums stay exact.\n")
      repo.commit("test: an eval case")
      auditOf(repo)
      const record = (...decisions: string[]) =>
        repo.run("record", "pr-7", "--outcome", "covered", "--test", "test/sum.sh::sum of twos", "--note", "checks the sum", ...decisions)
      expect(record().stderr).toContain("--eval or --no-eval WHY, and --rule or --no-rule WHY")
      expect(record("--eval", "lost-sum").stderr).toContain("Decide whether a reviewer would catch this error: --rule or --no-rule WHY.")
      expect(record("--no-eval", " ", "--rule", "changelog").stderr).toContain("--eval or --no-eval WHY.")
      expect(record("--eval", "no-such-case", "--rule", "changelog").stderr).toContain("--eval no-such-case: name an eval case")
      expect(record("--eval", "lost-sum", "--rule", "no-such-rule").stderr).toContain("--rule no-such-rule: name a rule id")
      expect(record("--eval", "lost-sum", "--no-eval", "none", "--rule", "changelog").stderr).toContain("not both")
      const item = () => repo.state().current!.items.find(({ id }) => id === "pr-7") as Record<string, unknown>
      expect(item().outcome).toBeUndefined()
      expect(record("--eval", "lost-sum", "--rule", "changelog").status).toBe(0)
      expect(item()).toMatchObject({ evals: ["lost-sum"], rules: ["changelog"] })
      expect(record("--no-eval", "found at once", "--rule", "changelog").status).toBe(0)
      expect(item()).toMatchObject({ "no-eval": "found at once", rules: ["changelog"] })
      expect(item().evals).toBeUndefined()

      // An item recorded before decisions were asked for.
      const state = repo.state()
      const old = state.current!.items.find(({ id }) => id === "pr-7") as Record<string, unknown>
      delete old.rules
      repo.write(STATE, JSON.stringify(state))
      expect(repo.run("finish", "--review", "read the diff").stderr).toContain("1 item(s) have no eval or rule decision: pr-7")
      expect(record("--eval", "lost-sum", "--rule", "changelog").status).toBe(0)

      // The case or rule can go after the item was recorded.
      fs.renameSync(path.join(repo.directory, "eval/review/cases/lost-sum"), path.join(repo.directory, "eval/review/cases/exact-sum"))
      expect(repo.run("finish", "--review", "read the diff").stderr).toContain("pr-7: --eval lost-sum: name an eval case")
      fs.renameSync(path.join(repo.directory, "eval/review/cases/exact-sum"), path.join(repo.directory, "eval/review/cases/lost-sum"))
      const config = fs.readFileSync(path.join(repo.directory, ".greptile/config.json"), "utf8")
      repo.write(".greptile/config.json", config.replace('"changelog"', '"release-notes"'))
      expect(repo.run("finish", "--review", "read the diff").stderr).toContain("pr-7: --rule changelog: name a rule id")
      repo.write(".greptile/config.json", config)
      expect(repo.state().current).not.toBeNull()

      expect(repo.run("finish").stderr).toContain("--review must say")
      expect(repo.state().current).not.toBeNull()
      expect(repo.run("finish", "--review", "nothing weakened").status).toBe(0)
      expect(repo.state().previous).toMatchObject({ review: "nothing weakened" })
    } finally {
      repo.remove()
    }
  })
})

describe.skipIf(posixOnly)("a proof", () => {
  test("does not mistake state left by the control for a failing mutation", () => {
    const repo = repository()
    try {
      const audit = auditOf(repo)
      const command = 'if [ -e once ] || [ -e "$TMPDIR/once" ]; then echo "sum of twos: failed"; exit 1; fi; touch once "$TMPDIR/once"'
      expect(repo.run(...audit.prove("sh", "-c", command)).stderr).toContain("still passes")
      expect(audit.record().stderr).toContain("needs a proof")
    } finally {
      repo.remove()
    }
  })

  test("rejects a patch that edits the named test through a different spelling", () => {
    const repo = repository()
    try {
      const audit = auditOf(repo)
      const original = fs.readFileSync(path.join(repo.directory, "test/sum.sh"), "utf8").trim()
      repo.write(".git/error.patch", `--- a/test/sum.sh\n+++ b/test/sum.sh\n@@ -1 +1 @@\n-${original}\n+echo "sum of twos: failed"; exit 1\n`)
      const args = audit.prove("sh", "test/sum.sh")
      args[3] = "./test/sum.sh::sum of twos"
      const proof = repo.run(...args)
      expect(proof.status, proof.stderr).toBe(1)
      expect(proof.stderr).toContain("changes the test itself")
      const patch = path.join(repo.directory, ".git/error.patch")
      fs.writeFileSync(patch, fs.readFileSync(patch, "utf8").replace(/([ab]\/test\/sum.sh)/g, '"$1"'))
      expect(repo.run(...args).stderr).toContain("changes the test itself")
    } finally {
      repo.remove()
    }
  })

  test("counts only for the working tree it ran on", () => {
    const repo = repository()
    try {
      // The helper's path is computed, so the test's text does not show what it depends on.
      const helper = 'sum() { sh src/sum.sh "$@"; }\n'
      repo.write("test/lib.sh", helper)
      repo.write("test/sum.sh", 'folder=test; . "./$folder/lib.sh"\n[ "$(sum 2 2)" = 4 ] && echo "sum of twos: ok" || { echo "sum of twos: failed"; exit 1; }\n')
      const audit = auditOf(repo)
      expect(repo.run(...audit.prove("sh", "test/sum.sh")).status).toBe(0)

      expect(audit.record().status).toBe(0)
      const stale = "pr-7: files changed since test/sum.sh::sum of twos was proved"
      const original = fs.readFileSync(path.join(repo.directory, "test/sum.sh"), "utf8")
      // The assertion, or what a helper of it does, is edited away after the proof.
      for (const [file, weaker, back] of [["test/sum.sh", "echo 'sum of twos: ok'\n", original], ["test/lib.sh", "sum() { echo 4; }\n", helper]] as const) {
        repo.write(file, weaker)
        expect(repo.run("finish").stderr, file).toContain(stale)
        const refused = repo.run("reprove")
        expect(refused.status).toBe(1)
        expect(refused.stderr).toContain("0 proof(s) repeated, 1 refused:\npr-7, test/sum.sh::sum of twos: The command still passes with the error put back")
        expect(repo.run("finish").stderr, file).toContain(stale)
        repo.write(file, back)
      }
      // A file it could run, that no longer runs, counts too.
      fs.chmodSync(path.join(repo.directory, "test/lib.sh"), 0o755)
      expect(repo.run("finish").stderr).toContain(stale)

      // A change that keeps what the test catches only has to be proved again.
      repo.write("test/lib.sh", `# adds\n${helper}`)
      expect(repo.run("reprove").stdout).toBe("REPROVED=1\n")
      expect(repo.run("reprove").stdout).toBe("REPROVED=0\n")
      const finished = repo.run("finish", "--review", "read the diff")
      expect(finished.status, finished.stderr).toBe(0)
      expect(Object.keys(repo.state().previous!.own)).toEqual(["test/lib.sh", "test/sum.sh"])
    } finally {
      repo.remove()
    }
  })

  test("gets no credentials, and keeps what another command records while it runs", async () => {
    const repo = repository()
    const [begun, go] = ["begun", "go"].map((name) => path.join(repo.directory, ".git", name)) as [string, string]
    try {
      const audit = auditOf(repo)
      const seen = path.join(repo.directory, ".git", "environment")
      const command = `env | awk '/^(OPENCODE_AUTH_CONTENT|db_password|GIT_CONFIG_(COUNT|VALUE_0|NOSYSTEM|GLOBAL)|GIT_AUTHOR_NAME)=/' > '${seen}'; : > '${begun}'; until [ -e '${go}' ]; do sleep 0.01; done; sh test/sum.sh`
      const proof = spawn("python3", ["-B", script, "--root", repo.directory, ...audit.prove("sh", "-c", command)], {
        stdio: "ignore",
        env: { ...process.env, OPENCODE_AUTH_CONTENT: "a-login", db_password: "a-login", GIT_AUTHOR_NAME: "someone",
          GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "example.value", GIT_CONFIG_VALUE_0: "a-login" },
      })
      const ended = new Promise<number | null>((resolve) => proof.once("exit", resolve))
      try {
        while (!fs.existsSync(begun) && proof.exitCode === null) await Bun.sleep(10)
        expect(repo.run("record", "pr-7", "--outcome", "not-applicable", "--note", "recorded meanwhile").status).toBe(0)
      } finally {
        fs.writeFileSync(go, "")
        await ended
      }
      expect(proof.exitCode).toBe(0)
      const environment = fs.readFileSync(seen, "utf8")
      expect(environment).not.toContain("a-login")
      expect(environment).not.toContain("GIT_CONFIG_COUNT=")
      expect(environment).toContain("GIT_CONFIG_NOSYSTEM=1")
      expect(environment).toContain("GIT_CONFIG_GLOBAL=/dev/null")
      expect(environment).toContain("GIT_AUTHOR_NAME=someone")
      const item = repo.state().current!.items.find(({ id }) => id === "pr-7") as { outcome?: string; proofs?: unknown[] }
      expect(item.outcome).toBe("not-applicable")
      expect(item.proofs).toHaveLength(1)
    } finally {
      repo.remove()
    }
  })

  test("never writes into the original build", () => {
    const repo = repository()
    try {
      repo.write(".gitignore", "dist/\n")
      repo.write("dist/sum.sh", "built from the original\n")
      const audit = auditOf(repo)
      const proved = repo.run(...audit.prove("sh", "-c", "cat dist/sum.sh; cp src/sum.sh dist/sum.sh; sh test/sum.sh"))
      expect(proved.status, proved.stderr).toBe(0)
      expect(fs.readFileSync(path.join(repo.directory, "dist/sum.sh"), "utf8")).toBe("built from the original\n")
    } finally {
      repo.remove()
    }
  })

  test("stops what the command started, when it ends and when the proof is interrupted", async () => {
    const repo = repository()
    const pids = path.join(repo.directory, ".git", "pids")
    const started = () => fs.existsSync(pids) ? fs.readFileSync(pids, "utf8").trim().split("\n").map(Number) : []
    const alive = (pid: number) => spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().replace(/^Z.*/, "") !== ""
    const copies = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("upkeep-"))
    try {
      const audit = auditOf(repo)
      const background = `sleep 300 & echo $! >> '${pids}'; `
      const proved = repo.run(...audit.prove("sh", "-c", `${background}sh test/sum.sh`))
      expect(proved.status, proved.stderr).toBe(0)
      expect(started()).toHaveLength(2)
      expect(started().filter(alive)).toEqual([])

      const held = spawn("python3", ["-B", script, "--root", repo.directory, ...audit.prove("sh", "-c", `${background}wait`)], { stdio: "ignore" })
      const ended = new Promise<number | null>((resolve) => held.once("exit", resolve))
      while (started().length < 3 && held.exitCode === null) await Bun.sleep(10)
      expect(copies()).toHaveLength(1)
      held.kill("SIGTERM")
      expect(await ended).toBe(143)
      expect(started().filter(alive)).toEqual([])
      expect(copies()).toEqual([])
    } finally {
      for (const pid of started().filter(alive)) process.kill(pid, "SIGKILL")
      repo.remove()
    }
  }, 60_000)
})

describe.skipIf(posixOnly)("the review instructions", () => {
  test("agree in every copy", () => {
    const result = python(["sync"])
    expect(result.stdout + result.stderr).toBe("INSTRUCTIONS=in-sync\n")
    expect(result.status).toBe(0)
    // sync cannot read the prose; path-form was missing there while every copy agreed.
    const prose = fs.readFileSync(path.join(root, "docs/review-rules.md"), "utf8")
    expect(prose).toContain(
      "A file path reported to Cursor or the host keeps the form the request or the staged save named.",
    )
    expect(prose).toContain("a separate retry budget")
    expect(prose).not.toContain("a shared retry budget")
    expect(fs.readFileSync(path.join(root, ".cursor/BUGBOT.md"), "utf8")).toContain("a separate retry budget")
  })

  test("are reported when one copy changes alone", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-sync-")))
    try {
      for (const source of sources) fs.cpSync(path.join(root, source), path.join(directory, source), { recursive: true })
      const file = (name: string) => path.join(directory, name)
      const drift = (name: string, change: (text: string) => string, problem: string) => {
        const original = fs.readFileSync(file(name), "utf8")
        const changed = change(original)
        expect(changed, name).not.toBe(original)
        fs.writeFileSync(file(name), changed)
        const result = python(["--root", directory, "sync"])
        fs.writeFileSync(file(name), original)
        expect(result.status, problem).toBe(1)
        expect(result.stdout).toContain(problem)
      }
      expect(python(["--root", directory, "sync"]).stdout).toBe("INSTRUCTIONS=in-sync\n")
      drift(".greptile/config.json", (text) => text.replace("Do not log, persist", "Do not log, keep"), ".cursor/BUGBOT.md has another text for no-secrets")
      drift(".greptile/config.json", (text) => text.replace('"id": "path-form"', '"id": "path-shape"'), ".cursor/rules lacks the rule path-shape")
      drift(".cursor/BUGBOT.md", (text) => text.replace("## Medium", "## Low"), "lists path-form under another severity")
      drift(".cursor/BUGBOT.md", (text) => text.replace("`no-weakened-tests` (`test/**`)", "`no-weakened-tests` (`src/**`)"), "another scope for no-weakened-tests")
      drift(".cursor/BUGBOT.md", (text) => text.replace("`no-weakened-tests` (`test/**`)", "`no-weakened-tests` (`test/**`, `src/**`)"), "another scope for no-weakened-tests")
      drift(".cursor/BUGBOT.md", (text) => text.replace(/^`doc-links`.*$/m, ""), ".cursor/BUGBOT.md lacks the rule doc-links")
      drift(".cursor/rules/mode-reuse.mdc", (text) => text.replace("Severity: medium", "Severity: high"), "mode-reuse.mdc has another severity")
      drift(".cursor/rules/mode-reuse.mdc", (text) => text.replace("globs: src/**", "globs: test/**"), "mode-reuse.mdc has another scope")
      drift(".cursor/rules/host-forms.mdc", (text) => `${text}\nAn extra line.\n`, "host-forms.mdc has another text")
      drift(".cursor/skills/review/SKILL.md", (text) => text.replaceAll("`src/shell-native.ts`", ""), "SKILL.md does not load docs/cache-log-runbook.md")
      fs.writeFileSync(file(".cursor/rules/extra.mdc"), "Greptile id: extra\n")
      expect(python(["--root", directory, "sync"]).stdout).toContain(".cursor/rules has the rule extra, which .greptile/config.json lacks")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  test("name components and permissions that exist", () => {
    const listed = spawnSync("python3", ["-B", "-c", `
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location("upkeep", sys.argv[1]); upkeep = importlib.util.module_from_spec(spec); spec.loader.exec_module(upkeep)
repo = upkeep.Repo(pathlib.Path(sys.argv[2])); files = [str(p.relative_to(repo.root)) for f in ("test", "eval", ".greptile", ".cursor", ".github", "docs", "scripts", "tasks") for p in (repo.root / f).rglob("*") if p.is_file()]
files += [p.name for p in repo.root.iterdir() if p.is_file()]
print(json.dumps({
  "unmatched": [pattern for patterns in [*upkeep.COMPONENTS.values(), upkeep.WRITABLE] for pattern in patterns if not any(upkeep.matches(f, [pattern]) for f in files)],
  "product": [f for f in ("src/session.ts", "package.json", "CHANGELOG.md", ".github/workflows/publish.yml", "scripts/generate-cursor-pricing.ts") if upkeep.matches(f, upkeep.WRITABLE)],
}))
`, script, root], { encoding: "utf8" })
    expect(listed.status, listed.stderr).toBe(0)
    expect(JSON.parse(listed.stdout)).toEqual({ unmatched: [], product: [] })
  })
})
