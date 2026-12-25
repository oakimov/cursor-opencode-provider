import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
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
    previous: { commit: string; items: { id: string; outcome: string; proofs?: { mutation: string }[] }[] } | null
    current: { items: { id: string; title: string; outcome?: string }[] } | null
  }
  return { directory, git, write, commit, run, state, remove: () => fs.rmSync(directory, { recursive: true, force: true }) }
}

const breaks = "--- a/src/sum.sh\n+++ b/src/sum.sh\n@@ -1,2 +1,2 @@\n # checked\n-echo \"$(($1 + $2))\"\n+echo \"$(($1 + $2 + 1))\"\n"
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
      expect(ids).toContain("component-instructions")
      // An interrupted audit is continued, not replaced.
      expect(repo.run("start").stderr).toContain("An audit is open")

      const added = ["record", "pr-7", "--outcome", "added", "--test", "test/sum.sh::sum of twos", "--note", "checks the sum"]
      expect(repo.run(...added).stderr).toContain("needs a proof")
      const prove = (mutation: string, expected = "sum of twos: failed") => {
        fs.writeFileSync(patch, mutation)
        return repo.run("prove", "pr-7", "--mutation", patch, "--expect", expected, "--", "sh", "test/sum.sh")
      }
      try {
        expect(prove(hides).stderr).toContain("still passes with the error put back")
        expect(prove(breaks, "another failure").stderr).toContain("not with 'another failure'")
        expect(prove("not a patch\n").stderr).toContain("does not apply")
        expect(repo.run(...added).stderr).toContain("needs a proof")
        const proved = prove(breaks)
        expect(proved.status, proved.stderr).toBe(0)
      } finally {
        fs.rmSync(patch, { force: true })
      }
      // The proof ran on a copy.
      expect(repo.git("status", "--porcelain")).toBe(`?? ${path.dirname(STATE)}/`)
      expect(repo.run("record", "pr-7", "--outcome", "added", "--test", "test/sum.sh::no such check", "--note", "x").stderr)
        .toContain("does not contain that name")
      expect(repo.run(...added).status).toBe(0)

      expect(repo.run("finish").stderr).toContain("have no outcome")
      for (const item of repo.state().current!.items) {
        if (item.outcome) continue
        const outcome = item.id.startsWith("commit-") ? "reported" : "not-applicable"
        expect(repo.run("record", item.id, "--outcome", outcome, "--note", `examined ${item.id}`).status).toBe(0)
      }
      // Product code is outside the permission to modify.
      repo.write("src/sum.sh", "changed\n")
      expect(repo.run("finish").stderr).toContain("may not modify: src/sum.sh")
      repo.git("checkout", "-q", "src/sum.sh")
      const finished = repo.run("finish")
      expect(finished.status, finished.stderr).toBe(0)
      expect(repo.state().current).toBeNull()
      expect(repo.state().previous!.items.find((item) => item.id === "pr-7")!.proofs![0]!.mutation).toBe(breaks)

      repo.commit("audit")
      repo.write("scripts/isolate-run.sh", "# changed later\n")
      repo.commit("fix: isolation")
      expect(repo.run("start").status).toBe(0)
      const next = repo.state().current!.items.map((item) => item.id)
      expect(next).not.toContain("pr-7")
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

describe.skipIf(posixOnly)("the review instructions", () => {
  test("agree in every copy", () => {
    const result = python(["sync"])
    expect(result.stdout + result.stderr).toBe("INSTRUCTIONS=in-sync\n")
    expect(result.status).toBe(0)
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
