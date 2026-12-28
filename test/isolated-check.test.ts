import { describe, expect, it, setDefaultTimeout } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { posixOnly } from "./platform.js"
import { bash, bashHere, hostKernel, root, run, secret, selectedPython, SYSTEM_PATH, without, writeTimeoutAdapter } from "./review-scripts-fixture.js"
import { SYSTEM_TOOLS } from "./system-path.js"

// Each case spawns Python, Bash or Git several times; Bun's 5 s default fails
// under ordinary machine load, unevenly across cases.
setDefaultTimeout(30_000)

describe("isolated check", () => {
  it.skipIf(posixOnly)("rejects missing, injected, and non-GitHub targets before git runs", () => {
    expect(bash(["scripts/isolated-check.sh"]).status).toBe(2)
    expect(bash(["scripts/isolated-check.sh", "--live"]).status).toBe(2)
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-git-"))
    const bin = path.join(directory, "bin")
    fs.mkdirSync(bin)
    // Every needed tool is there, so only the target can be the reason.
    for (const tool of ["bun", "git", "node", "python3"]) {
      fs.writeFileSync(path.join(bin, tool), "#!/bin/sh\necho called > \"$HOME/git-called\"\nexit 1\n")
      fs.chmodSync(path.join(bin, tool), 0o755)
    }
    try {
      const env = without([], { HOME: directory, PATH: `${bin}:${SYSTEM_PATH}` })
      for (const target of ["12;rm -rf /", "https://evil.example/pull/1", "https://github.com/a/b/commit/1", "--local"]) {
        const result = bash(["scripts/isolated-check.sh", target], { env })
        expect(result.status, target).toBe(2)
      }
      expect(fs.existsSync(path.join(directory, "git-called"))).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("names the tools that are not on PATH before it fetches or runs anything", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-tools-"))
    const tools = ["bun", "git", "python3", "node"]
    try {
      for (const missing of [["node"], ["bun", "node"]]) {
        // The system's own commands without these tools, which some systems keep there too.
        const bin = path.join(directory, missing.join("-"))
        fs.mkdirSync(bin)
        const linked = new Set(tools)
        for (const from of SYSTEM_PATH.split(":")) {
          for (const name of fs.readdirSync(from)) {
            if (linked.has(name)) continue
            linked.add(name)
            fs.symlinkSync(path.join(from, name), path.join(bin, name))
          }
        }
        for (const tool of tools.filter((name) => !missing.includes(name))) {
          fs.writeFileSync(path.join(bin, tool), "#!/bin/sh\necho called > \"$HOME/tool-called\"\nexit 1\n")
          fs.chmodSync(path.join(bin, tool), 0o755)
        }
        const result = bash(["scripts/isolated-check.sh", "156"], { env: without([], { HOME: directory, PATH: bin }) })
        expect(result.status, result.stderr).toBe(2)
        expect(result.stderr).toContain(`Not on PATH: ${missing.join(", ")}. Nothing was checked`)
        expect(fs.existsSync(path.join(directory, "tool-called"))).toBe(false)
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("names the tools that are on PATH but do not run", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-tools-"))
    const stub = (tool: string, code: number) =>
      fs.writeFileSync(path.join(directory, tool), `#!/bin/sh\necho "${tool} $*" >> "$HOME/ran"\nexit ${code}\n`, { mode: 0o755 })
    try {
      for (const tool of ["bun", "git", "python3", "node"]) stub(tool, ["git", "python3"].includes(tool) ? 1 : 0)
      const result = bash(["scripts/isolated-check.sh", "156"], { env: without([], { HOME: directory, PATH: `${directory}:${SYSTEM_PATH}` }) })
      expect(result.status, result.stderr).toBe(2)
      expect(result.stderr).toBe("On PATH, but failed to run: git, python3. Nothing was checked; `git --version` shows why.\n")
      expect(fs.readFileSync(path.join(directory, "ran"), "utf8")).toBe("bun --version\ngit --version\npython3 --version\nnode --version\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("parses a pull number and a canonical pull URL", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-origin-"))
    try {
      expect(run("git", ["init", "--quiet", directory]).status).toBe(0)
      expect(run("git", ["-C", directory, "remote", "add", "origin", "https://github.com/oakimov/cursor-opencode-provider.git"]).status).toBe(0)
      const result = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        [[ -f "$ROOT/scripts/isolated-check.sh" ]]
        ROOT="$FIXTURE_REPOSITORY"
        show() {
          if check_parse_target "$1"; then printf 'ok %s\\n' "$pr"; else printf 'bad\\n'; fi
        }
        show 156
        show '12;rm -rf /'
        show 'https://github.com/oakimov/cursor-opencode-provider/pull/156'
        show 'https://github.com/oakimov/cursor-opencode-provider/pull/156/files'
        show 'https://github.com/oakimov/cursor-opencode-provider/pull/156?w=1'
        show 'https://github.com/unrelated/project/pull/156'
        show 'https://evil.example/pull/1'
        show --local
      `, { ...process.env, FIXTURE_REPOSITORY: directory })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stderr).not.toContain("x-access-token")
      expect(result.stdout).toBe([
        "ok 156",
        "bad",
        "ok 156",
        "ok 156",
        "ok 156",
        "bad",
        "bad",
        "bad",
      ].join("\n") + "\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("does not fetch when the pull URL names a different repository", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-foreign-"))
    const log = path.join(directory, "git.log")
    try {
      const result = bashHere(
        `
        set -euo pipefail
        source scripts/isolated-check.sh
        git() {
          printf '%s\\n' "$*" >> "$LOG"
          if [[ "$*" == *"remote get-url"* ]]; then
            printf '%s\\n' "https://x-access-token:supersecret@github.com/oakimov/cursor-opencode-provider"
            return 0
          fi
          if [[ "$*" == *fetch* ]]; then
            printf 'FETCHED\\n' >> "$LOG"
            return 0
          fi
          echo "unexpected git $*" >&2
          return 1
        }
        check_main "https://github.com/unrelated/project/pull/156"
        `,
        { LOG: log },
      )
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain("Refusing unrelated/project")
      expect(`${result.stdout}${result.stderr}`).not.toContain("supersecret")
      expect(fs.readFileSync(log, "utf8")).not.toContain("FETCHED")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("places a tool linked from outside /usr/bin on the boundary PATH", () => {
    // macOS's default temp directory is a symlink; the tool file is reported resolved.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-tool-link-"))
    const src = path.join(directory, "src")
    const bin = path.join(directory, "bin")
    const hidden = path.join(directory, "hidden")
    const real = path.join(hidden, "opencode-real")
    const secret = path.join(hidden, "secret")
    fs.mkdirSync(src)
    fs.mkdirSync(bin)
    fs.mkdirSync(hidden)
    fs.writeFileSync(real, "#!/bin/sh\necho tool-ok\n")
    fs.chmodSync(real, 0o755)
    fs.writeFileSync(secret, "SECRET\n", { mode: 0o600 })
    fs.symlinkSync(real, path.join(bin, "opencode"))
    const env = { PATH: `${bin}:${SYSTEM_PATH}` }
    fs.symlinkSync(selectedPython(), path.join(bin, "python3"))
    try {
      const decision = bashHere(`
        set -euo pipefail
        source scripts/isolate-run.sh
        if isolate_tool_file true; then echo 'true-mounted'; else echo 'true-visible'; fi
        isolate_tool_file opencode
      `, env)
      expect(decision.status, decision.stderr).toBe(0)
      expect(decision.stdout).toBe(`true-visible\n${fs.realpathSync(real)}\n`)
      // A sandbox profile cannot be applied inside another.
      if (process.env.CURSOR_ISOLATE_SANDBOX !== "1") {
        const ran = bash(["scripts/isolate-run.sh", "--src", src, "--tool", "opencode", "--", "/bin/sh", "-c", 'printf "where=%s\\n" "$(command -v opencode)"; opencode; if ls "$1" >/dev/null 2>&1; then echo LEAK; else echo hidden; fi', "sh", hidden], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? SYSTEM_PATH}` },
        })
        expect(ran.status, `${ran.stdout}\n${ran.stderr}`).toBe(0)
        if (hostKernel() === "Linux") expect(ran.stdout).toContain("where=/opt/tools/opencode")
        else expect(ran.stdout).toMatch(/where=.+\/cursor-isolate-tools\.[^/]+\/opencode/)
        expect(ran.stdout).toContain("tool-ok")
        expect(ran.stdout).toContain("hidden")
        expect(ran.stdout).not.toContain("SECRET")
        expect(ran.stdout).not.toContain("LEAK")
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  // bash expands a leading ~ in a PATH entry and finds the profile's tools there.
  for (const [spelling, entry] of [["absolute", (profile: string) => profile], ["~", () => "~/profile"]] as const) {
    it.skipIf(posixOnly)(`links the system tools by their store path on NixOS, with the profile on PATH as ${spelling}`, () => {
      const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-nix-tools-")))
      const store = path.join(directory, "store")
      const wrappers = path.join(directory, "wrappers")
      const profile = path.join(directory, "profile")
      const linked = path.join(directory, "root/usr/bin")
      const tool = (file: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
        return file
      }
      try {
        // coreutils is one binary under many names, reached through a profile.
        const coreutils = tool(path.join(store, "coreutils/bin/coreutils"))
        const mount = tool(path.join(store, "util-linux/bin/mount"))
        const gh = tool(path.join(store, "gh/bin/gh"))
        tool(path.join(wrappers, "mount"))
        fs.symlinkSync(selectedPython(), path.join(wrappers, "python3"))
        fs.mkdirSync(profile)
        for (const name of ["cat", "true"]) fs.symlinkSync(coreutils, path.join(profile, name))
        fs.symlinkSync(mount, path.join(profile, "mount"))
        fs.symlinkSync(gh, path.join(profile, "gh"))
        const result = bashHere(`
          set -euo pipefail
          source scripts/isolate-run.sh
          isolate_nix_store="$STORE"
          isolate_link_tools "$LINKED"
          # What a nested boundary finds in /usr/bin.
          isolate_usr_bin="$LINKED"
          isolate_nix_layout
          if isolate_tool_file true; then echo mounted; else echo visible; fi
          isolate_tool_file gh
        `, { STORE: store, LINKED: linked, HOME: directory, PATH: `${wrappers}:${entry(profile)}:${SYSTEM_PATH}` })
        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout).toBe(`visible\n${gh}\n`)
        expect(Object.fromEntries(fs.readdirSync(linked).map((name) => [name, fs.readlinkSync(path.join(linked, name))])))
          .toEqual({ cat: coreutils, true: coreutils, mount })
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })
  }

  // A relative PATH entry stops resolving after a cd, so the shell that runs
  // isolate-run.sh can miss a python3 its caller found.
  it.skipIf(posixOnly)("isolate-run.sh refuses before staging when its shell cannot find python3", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-no-python-")))
    const bin = path.join(directory, "bin")
    const src = path.join(directory, "src")
    const tmp = path.join(directory, "tmp")
    for (const dir of [bin, src, tmp]) fs.mkdirSync(dir)
    try {
      // What isolate-run.sh runs before its first python3 step, without python3.
      const names = ["bash", "uname", "mktemp", "rm", "mkdir", process.platform === "darwin" ? "sandbox-exec" : "unshare"]
      const found = bash(["-c", 'for tool in "$@"; do command -v "$tool" || true; done', "bash", ...names], {
        env: { PATH: SYSTEM_PATH },
      })
      const tools = found.stdout.trim().split("\n").filter(Boolean)
      for (const tool of tools) fs.symlinkSync(tool, path.join(bin, path.basename(tool)))
      expect(tools.map((tool) => path.basename(tool))).toContain("bash")
      const result = run(path.join(bin, "bash"), [path.join(root, "scripts/isolate-run.sh"), "--src", src, "--", "/bin/sh", "-c", "true"], {
        env: { PATH: bin, TMPDIR: tmp },
      })
      expect(result.status, result.stderr).toBe(2)
      expect(result.stderr).toContain("ISOLATION=unavailable\npython3 is required to set up the boundary.")
      expect(result.stderr).not.toContain("command not found")
      expect(fs.readdirSync(tmp)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(!fs.existsSync("/usr/bin/cat") && !fs.existsSync("/bin/cat"))("keeps the usual tools where Nix is only installed", () => {
    const store = fs.mkdtempSync(path.join(os.tmpdir(), "review-nix-store-"))
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "review-nix-bin-"))
    try {
      for (const name of ["python3", "awk"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      const layout = `
        source scripts/isolated-check.sh
        isolate_nix_store="$STORE"
        if isolate_nix_layout; then echo nix; else echo usual; fi
      `
      const result = bashHere(layout, { STORE: store, PATH: SYSTEM_PATH })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("usual\n")
      // Nothing is linked for it: the macOS sandbox links two tools, NixOS all of them.
      expect(fs.existsSync(path.join(os.tmpdir(), SYSTEM_TOOLS, "cat"))).toBe(false)
      const tools = bashHere(`${layout}\ncheck_tool_path`, { STORE: store, PATH: `${SYSTEM_PATH}:${bin}` })
      expect(tools.stdout).not.toContain(bin)
    } finally {
      fs.rmSync(store, { recursive: true, force: true })
      fs.rmSync(bin, { recursive: true, force: true })
    }
  })

  // Needs its own sandbox profile, which cannot be applied inside another.
  it.skipIf(posixOnly || process.env.CURSOR_ISOLATE_SANDBOX === "1")("runs a native runtime binary without exposing its install directory", () => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "review-native-runtime-"))
    const src = path.join(directory, "src")
    const bin = path.join(directory, "bin")
    const homeInstall = path.join(directory, "private-install")
    fs.mkdirSync(src)
    fs.mkdirSync(bin)
    fs.mkdirSync(homeInstall)
    const native = path.join(homeInstall, "runtime")
    fs.copyFileSync(process.execPath, native)
    fs.chmodSync(native, 0o755)
    fs.symlinkSync(native, path.join(bin, "opencode"))
    try {
      const ran = bash(["scripts/isolate-run.sh", "--src", src, "--tool", "opencode", "--", "/bin/sh", "-c", 'printf "where=%s\\n" "$(command -v opencode)"; opencode --version; if ls "$1" >/dev/null 2>&1; then echo LEAK; else echo hidden; fi', "sh", homeInstall], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? SYSTEM_PATH}` },
      })
      expect(ran.status, `${ran.stdout}\n${ran.stderr}`).toBe(0)
      if (hostKernel() === "Linux") expect(ran.stdout).toContain("where=/opt/tools/opencode")
      else expect(ran.stdout).toMatch(/where=.+\/cursor-isolate-tools\.[^/]+\/opencode/)
      expect(ran.stdout).toContain("hidden")
      expect(ran.stdout).not.toContain("LEAK")
      expect(ran.stdout.trim().split("\n").some((line) => /\d+\.\d+/.test(line))).toBe(true)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("does not run the live script when checks fail, and adds only opencode to its PATH", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-live-path-"))
    const bin = path.join(directory, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\necho live-ok\n")
    fs.chmodSync(path.join(bin, "opencode"), 0o755)
    try {
      const decision = bashHere(`
        source scripts/isolated-check.sh
        check_live_action 0 0
        printf '\\n'
        check_live_action 0 1
        printf '\\n'
        check_live_action 1 0
        printf '\\n'
        check_live_action 1 1
        printf '\\n'
        CURSOR_REVIEW_TRUST=1
        check_live_action 1 0
        printf '\\n'
        CURSOR_REVIEW_TRUST_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
        check_live_action 1 0
        printf '\\n'
        CURSOR_API_KEY=harmless
        check_live_action 1 0
        printf '\\n'
        CURSOR_REVIEW_TRUST_SHA=not-a-commit
        check_live_action 1 0
        printf '\\n'
      `)
      expect(decision.status, decision.stderr).toBe(0)
      // The key is unset until the second trusted call.
      expect(decision.stdout).toBe("skip\nskip-failed\nskip-untrusted\nskip-failed\nskip-untrusted\nskip-no-key\nrun\nskip-untrusted\n")

      const result = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        trap check_cleanup EXIT
        check_begin_sandbox
        printf '%s\\n' "$isolate_tmp"
        check_tool_path
        printf '\\n'
        check_live_path
        printf '\\n'
        env -i PATH="$(check_live_path)" opencode
      `, { PATH: `${bin}:${SYSTEM_PATH}` })
      expect(result.status, result.stderr).toBe(0)
      const [tmp, toolPath, livePath, ran] = result.stdout.split("\n")
      expect(toolPath).not.toContain(bin)
      expect(livePath).toContain("opencode-bin")
      expect(livePath).not.toContain(bin)
      expect(ran).toBe("live-ok")
      expect(fs.existsSync(tmp!)).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("loads the worktree plugin from a private config and stops when OpenCode does not", () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "review-builtin-live-"))
    const bin = path.join(tree, "bin")
    const reviewHome = path.join(tree, "review-home")
    fs.mkdirSync(path.join(tree, "dist"), { recursive: true })
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(tree, "package.json"), JSON.stringify({ version: "9.9.9" }) + "\n")
    fs.writeFileSync(path.join(tree, "dist/index.js"), "export {}\n")
    fs.writeFileSync(path.join(tree, "dist/plugin.js"), "export async function CursorPlugin() { return {} }\n")
    fs.writeFileSync(path.join(tree, "dist/plugin-opencode2.js"), "export default {}\n")
    const python = selectedPython()
    const timeoutLog = path.join(tree, "timeout.log")
    writeTimeoutAdapter(path.join(bin, "review-timeout"), python)
    fs.writeFileSync(
      path.join(bin, "read-marker.py"),
      `#!${python}
import os, pathlib, re, sys
text = pathlib.Path(os.environ["OPENCODE_CONFIG_DIR"], "plugins", "cursor", "index.js").read_text()
match = re.search(r"CURSOR_REVIEW_PLUGIN=\\S+ version=\\S+", text)
sys.stderr.write((match.group(0) if match else "no-marker") + "\\n")
`,
    )
    fs.chmodSync(path.join(bin, "read-marker.py"), 0o755)
    fs.writeFileSync(
      path.join(bin, "read-classic.py"),
      `#!${python}
import os, pathlib, re, sys
text = pathlib.Path(os.environ["OPENCODE_CONFIG_DIR"], "cursor-review.mjs").read_text()
match = re.search(r"CURSOR_REVIEW_PLUGIN=\\S+ version=\\S+", text)
sys.stderr.write((match.group(0) if match else "no-marker") + "\\n")
`,
    )
    fs.chmodSync(path.join(bin, "read-classic.py"), 0o755)
    fs.writeFileSync(
      path.join(bin, "opencode"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "opencode v2.2.6"
  exit 0
fi
mkdir -p "$TMPDIR/runtime-created"
printf native-library > "$TMPDIR/runtime-created/library.bin"
if [ "$1" = run ]; then
  ${JSON.stringify(python)} ${JSON.stringify(path.join(bin, "read-marker.py"))}
  printf '%s\\n' "CURSOR_REVIEW_PLUGIN_INIT count=1 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
  printf '%s\\n' '{"type":"text","part":{"type":"text","text":"pong"}}'
  exit 0
fi
echo "unexpected $*" >&2
exit 1
`,
    )
    fs.chmodSync(path.join(bin, "opencode"), 0o755)
    fs.writeFileSync(
      path.join(bin, "opencode1"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.19.5"
  exit 0
fi
mkdir -p "$TMPDIR/runtime-created"
printf native-library > "$TMPDIR/runtime-created/library.bin"
if [ "$1" = run ]; then
  ${JSON.stringify(python)} ${JSON.stringify(path.join(bin, "read-classic.py"))}
  printf '%s\\n' "CURSOR_REVIEW_PLUGIN_INIT count=1 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
  printf '%s\\n' '{"type":"text","part":{"type":"text","text":"pong"}}'
  exit 0
fi
echo "unexpected $*" >&2
exit 1
`,
    )
    fs.chmodSync(path.join(bin, "opencode1"), 0o755)
    fs.symlinkSync(python, path.join(bin, "python3"))
    const env = {
      HOME: tree,
      PATH: `${bin}:${SYSTEM_PATH}`,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      CURSOR_API_KEY: secret,
      OPENCODE_CONFIG_ROOT: tree,
      OPENCODE_REVIEW_HOME: reviewHome,
      LIVE_TEST_TIMEOUT: path.join(bin, "review-timeout"),
      LIVE_TEST_PYTHON: python,
      TIMEOUT_LOG: timeoutLog,
    }
    const tempRoot = path.join(reviewHome, "tmp")
    fs.mkdirSync(tempRoot, { recursive: true })
    fs.writeFileSync(path.join(tempRoot, "preexisting"), "keep")
    let aliasParent: string | undefined
    try {
      const passed = bash(["scripts/live-test.sh"], { env })
      expect(passed.status, `${passed.stdout}\n${passed.stderr}`).toBe(0)
      expect(fs.readdirSync(tempRoot)).toEqual(["preexisting"])
      expect(fs.readFileSync(path.join(tempRoot, "preexisting"), "utf8")).toBe("keep")
      const pluginPath = fs.realpathSync(path.join(tree, "dist/plugin-opencode2.js"))
      expect(passed.stdout).toContain(`WORKTREE=${tree}`)
      expect(passed.stdout).toContain(`PLUGIN_PATH=${pluginPath}`)
      expect(passed.stdout).toContain("PLUGIN_VERSION=9.9.9")
      expect(passed.stdout).toContain("OPENCODE_MAJOR=2")
      expect(passed.stdout).toContain("OPENCODE_MAJOR=1")
      expect(passed.stdout).toContain("OPENCODE_VERSION=opencode v2.2.6")
      expect(passed.stdout).toContain("OPENCODE_VERSION=1.19.5")
      expect(passed.stdout).toContain(`PLUGIN_LOADED=CURSOR_REVIEW_PLUGIN=${pluginPath} version=9.9.9`)
      const classicPath = fs.realpathSync(path.join(tree, "dist/plugin.js"))
      expect(passed.stdout).toContain(`PLUGIN_LOADED=CURSOR_REVIEW_PLUGIN=${classicPath} version=9.9.9`)
      expect(passed.stdout.match(/LIVE_TEST=passed/g)).toEqual(["LIVE_TEST=passed", "LIVE_TEST=passed"])
      // The fake hosts load no provider, so there is no trace to read.
      expect(passed.stdout.match(/LIVE_FRAMES .*/g)).toEqual(
        ["LIVE_FRAMES major=2 unknown=unrecorded", "LIVE_FRAMES major=1 unknown=unrecorded"])
      expect(passed.stdout).not.toContain(secret)
      expect(passed.stdout).toContain(fs.realpathSync(path.join(reviewHome, "config", "opencode2")))
      expect(passed.stdout).toContain(fs.realpathSync(path.join(reviewHome, "config", "opencode1")))
      const config = JSON.parse(fs.readFileSync(path.join(reviewHome, "config", "opencode2", "opencode.json"), "utf8"))
      expect(config.plugins).toHaveLength(1)
      expect(config.plugin).toBeUndefined()
      expect(config.permission.bash["*"]).toBe("deny")
      const classicConfig = JSON.parse(fs.readFileSync(path.join(reviewHome, "config", "opencode1", "opencode.json"), "utf8"))
      expect(classicConfig.plugins).toBeUndefined()
      expect(classicConfig.plugin).toHaveLength(1)
      expect(classicConfig.plugin[0]).toContain("cursor-review.mjs")
      expect(classicConfig.provider.cursor.npm).not.toContain("plugin.js")
      expect(classicConfig.provider.cursor.npm).toContain("index.js")
      expect(passed.stdout.match(/PLUGIN_INIT_COUNT=1/g)).toEqual(["PLUGIN_INIT_COUNT=1", "PLUGIN_INIT_COUNT=1"])
      expect(fs.existsSync(path.join(tree, ".opencode-local"))).toBe(false)
      const deadlines = fs.readFileSync(timeoutLog, "utf8")
      expect(deadlines).toContain("30 ")
      expect(deadlines).toContain("180 ")
      expect(deadlines).not.toContain("plugin")

      fs.writeFileSync(
        path.join(bin, "opencode"),
        `#!/bin/sh
if [ "$1" = plugin ]; then
  echo "CURSOR_REVIEW_PLUGIN=$CURSOR_REVIEW_PLUGIN_PATH version=$CURSOR_REVIEW_PLUGIN_VERSION" >&2
  exit 0
fi
echo "CURSOR_REVIEW_PLUGIN_INIT count=1 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
echo "CURSOR_REVIEW_PLUGIN_INIT count=2 path=$CURSOR_REVIEW_PLUGIN_PATH" >&2
printf '%s\\n' '{"type":"text","part":{"type":"text","text":"pong"}}'
exit 0
`,
      )
      fs.chmodSync(path.join(bin, "opencode"), 0o755)
      aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), "review-alias-"))
      const alias = path.join(aliasParent, "root")
      fs.symlinkSync(tree, alias)
      expect(fs.realpathSync(alias)).toBe(fs.realpathSync(tree))
      expect(alias).not.toBe(fs.realpathSync(tree))
      const twice = bash(["scripts/live-test.sh"], { env: { ...env, OPENCODE_CONFIG_ROOT: alias } })
      expect(twice.status, `${twice.stdout}\n${twice.stderr}`).toBe(1)
      const opener = twice.stdout.split("OPENCODE_MAJOR=1")[0] ?? ""
      expect(opener).toContain("initialized the provider 2 times")
      expect(opener).toContain(`path=${pluginPath}`)
      expect(opener).not.toContain("LIVE_TEST=passed")
      expect(twice.stdout).not.toContain(`${alias}/dist/plugin-opencode2.js`)
      expect(twice.stdout).toContain("LIVE_TEST=passed")

      fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\nmkdir -p \"$TMPDIR/runtime-created\"\nprintf native-library > \"$TMPDIR/runtime-created/library.bin\"\nif [ \"$1\" = run ]; then echo ran > \"$HOME/ran-model\"; fi\nexit 0\n")
      const failed = bash(["scripts/live-test.sh"], { env: { ...env, HOME: tree } })
      expect(failed.status).toBe(1)
      expect(failed.stdout).toContain("LIVE_TEST=failed")
      expect(failed.stdout).toContain("did not load")
      expect(fs.readdirSync(tempRoot)).toEqual(["preexisting"])
      expect(fs.existsSync(path.join(tree, "ran-model"))).toBe(true)
    } finally {
      if (aliasParent) fs.rmSync(aliasParent, { recursive: true, force: true })
      fs.rmSync(tree, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("reports the frame layouts a live run did not recognize, and never a missing trace as none", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-frames-"))
    const log = path.join(directory, "provider.log")
    const source = fs.readFileSync(path.join(root, "scripts/live-test.sh"), "utf8")
    const body = source.slice(source.indexOf("report_live_frames() {"), source.indexOf("record_live_stats() {"))
    const python = selectedPython()
    const report = () => {
      const result = bashHere(`set -euo pipefail\nlive_python() { echo "$PYTHON"; }\n${body}\nPATH="" report_live_frames 2 "$LOG"`,
        { ...process.env, LOG: log, PYTHON: python })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout
    }
    const stamp = "[2026-12-23T00:00:00.000Z] "
    const done = stamp + "recovery: pump-complete hostSessionId=a sessionId=b attempt=0 closed=true\n"
    const unknown = (layout: string) => `${stamp}replay frame unknown: layout=${layout} bytes=9\n`
    const id = stamp + "#2 replay text delta: messageId=present\n"
    const unseen = "LIVE_TEXT_DELTA major=2 messageId=unrecorded\n"
    try {
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=unrecorded\n" + unseen)
      const observed = run("bun", ["--no-env-file", "-e", `
        import { textDelta } from "./scripts/lib/cursor-frames.mjs"
        import { analyzeReplayFrame } from "./src/replay-safety.ts"
        import { decodeMessage, encodeMessage } from "./src/protocol/messages.ts"
        const plain = encodeMessage("AgentServerMessage", { interaction_update: { text_delta: { text: "plain" } } })
        for (const frame of [plain, textDelta("private-text", "private-id"),
                             textDelta("private-text", "private-id", { repeatId: true })]) {
          const { interaction_update: interactionUpdate } = decodeMessage("AgentServerMessage", frame)
          analyzeReplayFrame(frame, { interactionUpdate })
        }
      `], { env: { ...process.env, CURSOR_PROVIDER_DEBUG: "2", CURSOR_PROVIDER_DEBUG_FILE: log } })
      expect(observed.status, observed.stderr).toBe(0)
      const trace = fs.readFileSync(log, "utf8")
      expect(trace).not.toMatch(/private-(text|id)/)
      expect(trace.match(/replay text delta: messageId=\w+/g)).toEqual([
        "replay text delta: messageId=absent", "replay text delta: messageId=present",
      ])
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=unrecorded\nLIVE_TEXT_DELTA major=2 messageId=absent,present\n")
      fs.writeFileSync(log, unknown("1:2{1:2{1:2,3:2},25:0}"))
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=1:2{1:2{1:2,3:2},25:0}\n" + unseen)
      fs.writeFileSync(log, done)
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=none\n" + unseen)
      fs.writeFileSync(log, id + done.replace("closed=true", "closed=false"))
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=unrecorded\nLIVE_TEXT_DELTA major=2 messageId=present\n")
      for (const bad of ["decode FAILED (skipping non-request frame):", "gunzip FAILED (skipping frame):",
                         "replay frame unknown: layout= bytes=0", "replay frame unknown: layout=private bytes=9"]) {
        fs.writeFileSync(log, stamp + bad + "\n" + done)
        expect(report()).toBe("LIVE_FRAMES major=2 unknown=?\n" + unseen)
      }
      fs.writeFileSync(log, unknown("5:2{1:2}") + unknown("1:2{1:2{1:2,3:2},25:0}") + unknown("5:2{1:2}") + done)
      fs.appendFileSync(log, id + id.replace("present", "absent"))
      expect(report()).toBe("LIVE_FRAMES major=2 unknown=1:2{1:2{1:2,3:2},25:0} 5:2{1:2}\n" +
        "LIVE_TEXT_DELTA major=2 messageId=absent,present\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("drops reviewer secrets and removes the sandbox on exit", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-isolate-src-"))
    const src = path.join(directory, "src")
    const keyFile = path.join(directory, "app-key.pem")
    fs.mkdirSync(src)
    fs.writeFileSync(keyFile, "app-key-file-material\n", { mode: 0o600 })
    const result = bashHere(`
      set -euo pipefail
      source scripts/isolated-check.sh
      trap check_cleanup EXIT
      check_begin_sandbox
      printf 'home %s\\n' "$isolate_home"
      ISOLATE_SRC="$SRC" check_run_isolated /bin/sh -c 'printf "KEY=%s\\nSECRET=%s\\nAPPKEY=%s\\nKEYFILE=%s\\nHOME=%s\\nTMP=%s\\n" "\${CURSOR_API_KEY-}" "\${SECRET_TOKEN-}" "\${REVIEW_APP_PRIVATE_KEY-}" "\${REVIEW_APP_PRIVATE_KEY_FILE-}" "$HOME" "$TMPDIR"; if cat "$1" >/dev/null 2>&1; then echo FILELEAK; else echo FILEHIDDEN; fi' sh "$KEYFILE"
    `, { ...process.env, CURSOR_API_KEY: secret, SECRET_TOKEN: "super-secret", REVIEW_APP_PRIVATE_KEY: "app-key-material", REVIEW_APP_PRIVATE_KEY_FILE: keyFile, KEYFILE: keyFile, SRC: src })
    fs.rmSync(directory, { recursive: true, force: true })
    expect(result.status, result.stderr).toBe(0)
    const home = result.stdout.match(/^home (\S+)$/m)?.[1]
    expect(home).toBeTruthy()
    expect(result.stdout).toContain("KEY=")
    expect(result.stdout).not.toContain(secret)
    expect(result.stdout).not.toContain("super-secret")
    expect(result.stdout).not.toContain("app-key-material")
    expect(result.stdout).not.toContain("app-key-file-material")
    expect(result.stdout).toContain("APPKEY=")
    expect(result.stdout).toMatch(/^KEYFILE=$/m)
    // A sandbox profile cannot be applied inside another.
    if (process.env.CURSOR_ISOLATE_SANDBOX !== "1") {
      expect(result.stdout).toContain("FILEHIDDEN")
      expect(result.stdout).not.toContain("FILELEAK")
    }
    if (hostKernel() === "Linux") {
      expect(result.stdout).toContain("HOME=/home/reviewer")
      expect(result.stdout).toContain("TMP=/tmp")
    } else {
      expect(result.stdout).toContain("HOME=")
      expect(result.stdout).not.toContain(`HOME=${process.env.HOME}`)
      expect(result.stdout).not.toContain("HOME=/home/reviewer")
    }
    expect(fs.existsSync(home!)).toBe(false)
  })

  /** One step of a check, with its logs in DIRECTORY/results and its trees in DIRECTORY/trees. */
  function keptCheck(directory: string, step: string, finish: string, { before = "", bin = "" } = {}) {
    fs.mkdirSync(path.join(directory, "trees"), { recursive: true })
    return bashHere(`
      set -uo pipefail
      source scripts/isolated-check.sh
      pr=7
      worktree="$(mktemp -d "$TREES/tree.XXXXXX")"
      compare_dir="$(mktemp -d "$TREES/compare.XXXXXX")"
      trap check_cleanup EXIT
      check_open_logs 1234567890abcdef
      ${before}
      step() { ${step}; }
      code=0
      check_kept STEP step || code=$?
      kept=""
      [[ -z "$check_log_dir" ]] || kept="$(ls "$check_log_dir")"
      echo "step=$code kept=$kept pipes=$(ls "$compare_dir")"
      ${finish}
    `, {
      TREES: path.join(directory, "trees"),
      CURSOR_TEST_RESULTS: path.join(directory, "results"),
      CURSOR_API_KEY: secret,
      PATH: `${bin ? `${bin}:` : ""}${SYSTEM_PATH}`,
    })
  }

  // More than a pipe holds, so the step still writes when its reader is gone.
  const longStep = 'seq 40000; echo "the last line"; return 7'
  const longOutput = `${Array.from({ length: 40_000 }, (_, line) => `${line + 1}\n`).join("")}the last line\nstep=7 `

  it.skipIf(posixOnly)("goes on without saved logs when python3 does not run", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-kept-")))
    const bin = path.join(directory, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "python3"), "#!/bin/sh\necho starting >&2\necho 'xcrun: error: unable to load libxcrun' >&2\nexit 1\n", { mode: 0o755 })
    try {
      const result = keptCheck(directory, longStep, 'exit "$code"', { bin })
      expect(result.status, result.stderr).toBe(7)
      expect(result.stdout === `${longOutput}kept= pipes=\n`, result.stdout.slice(-200)).toBe(true)
      expect(result.stderr).toBe("No logs are kept, because python3 cannot save them: xcrun: error: unable to load libxcrun\n")
      expect(fs.existsSync(path.join(directory, "results"))).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("goes on when a step's output can no longer be saved", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-kept-")))
    try {
      // Like a full disk: from here on no file can grow.
      const result = keptCheck(directory, longStep, 'exit "$code"', { before: "ulimit -f 0" })
      expect(result.status, result.stderr).toBe(7)
      expect(result.stdout.startsWith(`${longOutput}kept=STEP.log pipes=\nCHECK_LOGS=`), result.stdout.slice(-200)).toBe(true)
      expect(result.stderr).toMatch(/^The saved copy of this output is incomplete: .+\n$/)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("anchors relative log paths before entering the disposable tree", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relative-results-")))
    try {
      const result = bashHere(`
        cd "$START"
        source "$HARNESS/scripts/isolated-check.sh"
        pr=7
        trap check_cleanup EXIT
        worktree="$(mktemp -d "$START/tree.XXXXXX")"
        cd "$worktree"
        check_open_logs 1234567890abcdef
        echo evidence > "$check_log_dir/STEP.log"
        exit 1
      `, { START: directory, HARNESS: root, CURSOR_TEST_RESULTS: "results" })
      expect(result.status, result.stderr).toBe(1)
      const logs = result.stdout.match(/^CHECK_LOGS=(.+)$/m)![1]!
      expect(path.dirname(logs)).toBe(path.join(directory, "results"))
      expect(fs.readFileSync(path.join(logs, "STEP.log"), "utf8")).toBe("evidence\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("keeps the output of a failed check, without credentials, after its trees are gone", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-kept-")))
    const results = path.join(directory, "results")
    const check = (step: string, finish: string) => keptCheck(directory, step, finish)
    // The newest ten stay, with whatever else is in the operator's directory.
    const earlier = Array.from({ length: 11 }, (_, day) => `check-6-1234567890ab-202001${10 + day}T000000Z-1`)
    const unrelated = "check-notes-abcdefghijkl-20200101T000000Z-save"
    const active = "check-6-1234567890ab-20190101T000000Z-2"
    for (const [age, name] of ["check-notes", unrelated, active, ...earlier].entries()) {
      fs.mkdirSync(path.join(results, name), { recursive: true })
      if (earlier.includes(name)) fs.writeFileSync(path.join(results, name, ".completed"), "")
      fs.utimesSync(path.join(results, name), age, age)
    }
    try {
      const failed = check('echo "out key=$CURSOR_API_KEY"; echo "err" >&2; return 5', 'exit "$code"')
      expect(failed.status, failed.stderr).toBe(5)
      expect(failed.stdout).toContain("step=5 kept=STEP.log pipes=\n")
      expect(failed.stdout).toContain("err\n")
      const logs = failed.stdout.match(/^CHECK_LOGS=(.+)$/m)?.[1]
      expect(path.dirname(logs!)).toBe(results)
      expect(fs.readFileSync(path.join(logs!, "STEP.log"), "utf8")).toBe("out key=[redacted]\nerr\n")
      expect(fs.readdirSync(path.join(directory, "trees"))).toEqual([])

      expect(fs.readdirSync(results).sort()).toEqual([...earlier.slice(2), "check-notes", unrelated, active, path.basename(logs!)].sort())
      for (const name of [...earlier, "check-notes", unrelated, active]) fs.rmSync(path.join(results, name), { recursive: true, force: true })

      // Another run's logs stay when a clean one removes its own.
      for (const code of ["0", "3"]) {
        const clean = check("echo fine", `exit ${code}`)
        expect(clean.status, clean.stderr).toBe(Number(code))
        expect(clean.stdout).toContain("fine\n")
        expect(clean.stdout).not.toContain("CHECK_LOGS=")
      }
      expect(fs.readdirSync(results)).toEqual([path.basename(logs!)])

      // A process that holds the pipe open does not hold up the check.
      const before = performance.now()
      const held = check("sleep 60 & held=$!; echo held; return 1", 'kill "$held"; exit 1')
      expect(held.status, held.stderr).toBe(1)
      expect(performance.now() - before).toBeLessThan(25_000)
      expect(fs.readFileSync(path.join(held.stdout.match(/^CHECK_LOGS=(.+)$/m)![1]!, "STEP.log"), "utf8")).toBe("held\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("keeps the test runner's report of a failed check, and nothing from outside the tree", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-kept-")))
    const outside = path.join(directory, "outside")
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, "private.txt"), "private")
    const report = `
      mkdir -p "$worktree/test-results/run-1/files"
      cd "$worktree/test-results/run-1"
      echo "why key=$CURSOR_API_KEY" > report.txt
      echo events > files/1.jsonl
      mkdir "$CURSOR_API_KEY"
      echo event > "$CURSOR_API_KEY/normal"
      echo event > "$CURSOR_API_KEY.txt"
      ln -s "$TREES/../outside/private.txt" linked.txt
      ln -s "$TREES/../outside" linked
      mkfifo pipe`
    const listed = (logs: string) => (fs.readdirSync(logs, { recursive: true }) as string[]).sort()
    try {
      const failed = keptCheck(directory, `${report}; return 5`, 'exit "$code"')
      expect(failed.status, failed.stderr).toBe(5)
      expect(failed.stderr).toBe("")
      const logs = failed.stdout.match(/^CHECK_LOGS=(.+)$/m)![1]!
      expect(listed(logs)).toEqual([".completed", "STEP.log", "test-results", "test-results/run-1", "test-results/run-1/files", "test-results/run-1/files/1.jsonl", "test-results/run-1/report.txt"])
      expect(fs.readFileSync(path.join(logs, "test-results/run-1/report.txt"), "utf8")).toBe("why key=[redacted]\n")
      expect(fs.readdirSync(path.join(directory, "trees"))).toEqual([])

      // The whole directory can be a link as well.
      const linked = keptCheck(directory, `ln -s "$TREES/../outside" "$worktree/test-results"; return 5`, 'exit "$code"')
      expect(linked.status, linked.stderr).toBe(5)
      expect(listed(linked.stdout.match(/^CHECK_LOGS=(.+)$/m)![1]!)).toEqual([".completed", "STEP.log"])
      expect(fs.readdirSync(outside)).toEqual(["private.txt"])

      // Once a live run had the key, no file it could write is copied.
      const live = keptCheck(directory, `${report}; cd "$ROOT"; check_run_live "$worktree"; return 5`, 'exit "$code"', { before: "ROOT_SCRIPTS=$ROOT; ROOT=$TREES/../stand-in; mkdir -p \"$ROOT/scripts\"; ln -s \"$ROOT_SCRIPTS/scripts/lib\" \"$ROOT/scripts/lib\"; printf '#!/bin/sh\\necho \"given $*\"\\n' > \"$ROOT/scripts/isolate-run.sh\"; chmod +x \"$ROOT/scripts/isolate-run.sh\"" })
      expect(live.status, live.stderr).toBe(5)
      expect(live.stdout).toContain("--env CURSOR_API_KEY")
      expect(listed(live.stdout.match(/^CHECK_LOGS=(.+)$/m)![1]!)).toEqual([".completed", "STEP.log"])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("bounds the test reports it keeps", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-kept-")))
    const source = path.join(directory, "source")
    fs.mkdirSync(source)
    for (const name of ["a", "b", "c"]) fs.writeFileSync(path.join(source, name), "12345\n")
    const kept = (target: string, limits: string) => {
      const result = spawnSync("python3", ["-B", "-c",
        `import sys; sys.path.insert(0, sys.argv[1]); from keep_files import Copier; c = Copier(${limits}); c.tree(sys.argv[2], sys.argv[3]); print(c.problems)`,
        path.join(root, "scripts/lib"), source, path.join(directory, target)], { encoding: "utf8", env: { PATH: SYSTEM_PATH } })
      expect(result.status, result.stderr).toBe(0)
      return [result.stdout.trim(), ...fs.readdirSync(path.join(directory, target)).sort().map((name) => fs.readFileSync(path.join(directory, target, name), "utf8"))]
    }
    try {
      expect(kept("all", "")).toEqual(["[]", "12345\n", "12345\n", "12345\n"])
      expect(kept("files", "files=2")).toEqual(["['too many files; the rest is left out']", "12345\n", "12345\n"])
      expect(kept("size", "size=8")).toEqual(["['too large; the rest is left out']", "12345\n", ""])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("does not archive a commit other than the trusted one", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-trust-"))
    const log = path.join(directory, "git.log")
    const trusted = "a".repeat(40)
    const fetched = "b".repeat(40)
    try {
      const mismatch = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        check_install_harness_deps() { return 0; }
        git() {
          printf '%s\\n' "$*" >> "$LOG"
          if [[ "$*" == *fetch* ]]; then return 0; fi
          if [[ "$*" == *rev-parse* ]]; then printf '%s\\n' "$FETCHED"; return 0; fi
          if [[ "$*" == *archive* ]]; then printf 'ARCHIVED\\n' >> "$LOG"; return 0; fi
          echo "unexpected git $*" >&2
          return 1
        }
        tar() { printf 'TAR\\n' >> "$LOG"; }
        check_main 156
      `, { LOG: log, FETCHED: fetched, CURSOR_REVIEW_TRUST: "1", CURSOR_REVIEW_TRUST_SHA: trusted })
      expect(mismatch.status).toBe(2)
      expect(mismatch.stderr).toContain(`Fetched ${fetched}, not the trusted ${trusted}`)
      expect(mismatch.stdout).toContain(`Check commit: ${fetched}`)
      const trace = fs.readFileSync(log, "utf8")
      expect(trace).not.toContain("ARCHIVED")
      expect(trace).not.toContain("TAR")

      fs.writeFileSync(log, "")
      const moved = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        pr=156
        git() {
          if [[ "$*" == *fetch*pull/156/head* ]]; then return 0; fi
          if [[ "$*" == *rev-parse* ]]; then printf '%s\\n' "$MOVED"; return 0; fi
          return 1
        }
        check_refuse_moved_commit "$ARCHIVED"
      `, { MOVED: fetched, ARCHIVED: trusted, CURSOR_REVIEW_TRUST_SHA: trusted })
      expect(moved.status).toBe(2)
      expect(moved.stderr).toContain("Refusing to forward the key")
      expect(moved.stderr).toContain(fetched)

      const same = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        pr=156
        git() {
          if [[ "$*" == *fetch*pull/156/head* ]]; then return 0; fi
          if [[ "$*" == *rev-parse* ]]; then printf '%s\\n' "$MOVED"; return 0; fi
          return 1
        }
        check_refuse_moved_commit "$ARCHIVED"
      `, { MOVED: trusted, ARCHIVED: trusted, CURSOR_REVIEW_TRUST_SHA: trusted })
      expect(same.status, same.stderr).toBe(0)
      expect(same.stdout).toContain(`Check commit: ${trusted}`)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly).each([
    ["--live", "check_run_live"],
    ["--live-shell", "check_run_live_shell"],
    ["--live-switch", "check_run_live_switch"],
    ["--live-image", "check_run_live_image"],
  ])("%s receives the captured commit and key after the trust gate", (flag, runner) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-archive-sha-"))
    const log = path.join(directory, "git.log")
    const archiveArg = path.join(directory, "archive-arg")
    const trusted = "a".repeat(40)
    const other = "b".repeat(40)
    try {
      const result = bashHere(`
        set -euo pipefail
        source scripts/isolated-check.sh
        check_install_harness_deps() { return 0; }
        check_base_commit="$OTHER"
        git() {
          printf '%s\\n' "$*" >> "$LOG"
          if [[ "$*" == *fetch* ]]; then return 0; fi
          if [[ "$*" == *rev-parse* ]]; then printf '%s\\n' "$TRUSTED"; return 0; fi
          if [[ "$*" == *diff* ]]; then return 0; fi
          if [[ "$*" == *archive* ]]; then
            printf '%s\\n' "\${@: -1}" > "$ARCHIVE_ARG"
            return 0
          fi
          echo "unexpected git $*" >&2
          return 1
        }
        tar() {
          local dest=""
          while [[ "$#" -gt 0 ]]; do
            if [[ "$1" == -C ]]; then dest="$2"; shift 2; continue; fi
            shift
          done
          [[ -n "$dest" ]]
          cat >/dev/null # git archive, the other end of this pipe, is done
          local obj
          obj="$(cat "$ARCHIVE_ARG")"
          if [[ "$obj" == FETCH_HEAD ]]; then obj="$OTHER"; fi
          printf '%s\\n' "$obj" > "$dest/REV"
        }
        check_step() { echo "\${1}=passed"; return 0; }
        ${runner}() {
          echo "LIVE_TREE_REVISION=$(cat "$1/REV")"
          if [[ -n "\${CURSOR_API_KEY:-}" ]]; then echo "KEY_WAS_AVAILABLE=1"; fi
          return 0
        }
        check_main 156 ${flag}
      `, {
        LOG: log,
        ARCHIVE_ARG: archiveArg,
        TRUSTED: trusted,
        OTHER: other,
        CURSOR_REVIEW_TRUST: "1",
        CURSOR_REVIEW_TRUST_SHA: trusted,
        CURSOR_API_KEY: "harmless",
        PATH: SYSTEM_PATH,
      })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain(`LIVE_TREE_REVISION=${trusted}`)
      expect(result.stdout).not.toContain(`LIVE_TREE_REVISION=${other}`)
      expect(result.stdout).toContain("KEY_WAS_AVAILABLE=1")
      expect(result.stdout).not.toContain("harmless")
      expect(fs.readFileSync(archiveArg, "utf8").trim()).toBe(trusted)
      expect(fs.readFileSync(log, "utf8")).not.toContain("archive FETCH_HEAD")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  describe.skipIf(posixOnly)("live re-fetch from the extracted archive", () => {
    // Real git: a stubbed one answers from any directory, and the archive has no .git.
    const runners = {
      "--live": "check_run_live",
      "--live-narration": "check_run_live_narration",
      "--live-compaction": "check_run_live_compaction",
      "--live-shell": "check_run_live_shell",
      "--live-switch": "check_run_live_switch",
      "--live-image": "check_run_live_image",
      "--live-read": "check_run_live_read",
      "--live-error": "check_run_live_error",
      "--live-mcp": "check_run_live_mcp",
    } as const
    const flags = Object.keys(runners) as Array<keyof typeof runners>

    function checkLive(
      selected: ReadonlyArray<keyof typeof runners>,
      { pinned = false, push = "newer" as "newer" | "replaced", pushWhileChecking = false, pushDuringControl = false, changed = "src/host-steer.ts", trust = true, before = "", key = "harmless", modules = true, staleModules = false, harnessInstall = undefined as undefined | "ok" | number, retryHarnessInstall = undefined as undefined | "ok", hosts = undefined as { recorded?: string; installed: Record<string, string> } | undefined } = {},
    ) {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-live-fetch-"))
      const origin = path.join(directory, "origin")
      const checkout = path.join(directory, "checkout")
      const env = without(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"], {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
      })
      const git = (...args: string[]) => {
        const result = run("git", args, { cwd: directory, env })
        if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
        return result.stdout.trim()
      }
      const commit = (text: string) => {
        fs.writeFileSync(path.join(origin, changed), text)
        git("-C", origin, "add", "-A")
        git("-C", origin, "commit", "-q", "-m", text)
        return git("-C", origin, "rev-parse", "HEAD")
      }
      try {
        git("init", "-q", "-b", "main", origin)
        fs.mkdirSync(path.join(origin, path.dirname(changed)), { recursive: true })
        const base = commit("base")
        git("clone", "-q", origin, checkout)
        // The live compaction run mounts the harness checkout's own dependencies.
        if (modules) fs.mkdirSync(path.join(checkout, "node_modules"))
        const installLog = path.join(directory, "harness-install.log")
        const stubInstall = harnessInstall !== undefined || !modules || staleModules
        if (stubInstall) {
          fs.writeFileSync(path.join(checkout, "bun.lock"), "{}\n")
          if (staleModules) {
            fs.writeFileSync(path.join(checkout, "node_modules", ".harness-install"), `${"0".repeat(64)}\n`)
          }
        } else if (modules) {
          // A ready harness records the bun.lock hash of a completed install.
          fs.writeFileSync(path.join(checkout, "bun.lock"), "{}\n")
          const hash = createHash("sha256").update("{}\n").digest("hex")
          fs.writeFileSync(path.join(checkout, "node_modules", ".harness-install"), `${hash}\n`)
        }
        // The record lives in the harness checkout; the hosts answer --version
        // with a stub on PATH and print the variables they were given.
        const bin = path.join(directory, "bin")
        fs.mkdirSync(bin)
        if (stubInstall) {
          const fail = typeof harnessInstall === "number" ? harnessInstall : 0
          fs.writeFileSync(path.join(bin, "bun"), [
            "#!/bin/sh",
            'if [ "$1" = "--version" ]; then echo 1.5.0; exit 0; fi',
            'if [ "$1" = "install" ]; then',
            `  printf 'cwd=%s args=%s key=%s\\n' "$PWD" "$*" "\${CURSOR_API_KEY:+present}" >> "${installLog}"`,
            fail ? `  mkdir -p node_modules; echo bun-install-failed >&2; exit ${fail}` : "  mkdir -p node_modules; exit 0",
            "fi",
            'echo "unexpected bun $*" >&2',
            "exit 1",
            "",
          ].join("\n"))
          fs.chmodSync(path.join(bin, "bun"), 0o755)
        }
        if (hosts) {
          if (hosts.recorded !== undefined) {
            fs.mkdirSync(path.join(checkout, "scripts"), { recursive: true })
            fs.writeFileSync(path.join(checkout, "scripts", "live-host-versions.txt"), hosts.recorded)
          }
          for (const [binary, version] of Object.entries(hosts.installed)) {
            fs.writeFileSync(path.join(bin, binary),
              `#!/bin/sh\n[ "$1" = --version ] || exit 1\nenv > "${path.join(directory, `${binary}.env`)}"\necho ${JSON.stringify(version)}\n`)
            fs.chmodSync(path.join(bin, binary), 0o755)
          }
        }
        git("-C", origin, "checkout", "-q", "-b", "change")
        const reviewed = commit("reviewed")
        const pushed = commit("pushed later")
        const replaced = git("-C", origin, "commit-tree", `${pushed}^{tree}`, "-p", base, "-m", "replaced")
        git("-C", origin, "update-ref", "refs/pull/156/head", reviewed)
        const invoke = () => bashHere(`
          set -euo pipefail
          source scripts/isolated-check.sh
          ROOT="$CHECKOUT"
          check_base_commit="$BASE_SHA"
          check_pr_base_sha() { printf '%s\\n' "$BASE_SHA"; }
          check_step() {
            if [[ "$1" == UNIT_TESTS && -n "$PUSHED_SHA" ]]; then
              git -C "$ORIGIN" update-ref refs/pull/156/head "$PUSHED_SHA"
            fi
            echo "$1=passed"
          }
          live_stub() {
            [[ "$PWD" == "$2" && ! -e "$2/.git" ]] || return 1
            echo "$1 tree=$(cat "$2/$CHANGED") key=\${CURSOR_API_KEY:+present}"
          }
          ${Object.values(runners).filter(name => !pushDuringControl || name !== "check_run_live_narration").map((name) => `${name}() { live_stub ${name} "$1"; }`).join("\n")}
          ${before}
          ${hosts ? "check_ask_hosts=1" : ""}
          check_main 156 ${pinned ? '--commit "$REVIEWED_SHA"' : ""} ${selected.join(" ")}
        `, {
          ...env,
          CHANGED: changed,
          CHECKOUT: checkout,
          ORIGIN: origin,
          BASE_SHA: base,
          REVIEWED_SHA: reviewed,
          PUSHED_SHA: !pushWhileChecking ? "" : push === "newer" ? pushed : replaced,
          DURING_CONTROL: pushDuringControl ? pushed : "",
          CURSOR_REVIEW_TRUST: trust ? "1" : "",
          CURSOR_REVIEW_TRUST_SHA: trust ? reviewed : "",
          CURSOR_API_KEY: key,
          PATH: `${bin}${path.delimiter}${SYSTEM_PATH}`,
          INSTALL_LOG: installLog,
        })
        const result = invoke()
        const first = retryHarnessInstall === undefined ? undefined : result
        if (retryHarnessInstall !== undefined) {
          fs.writeFileSync(path.join(bin, "bun"), [
            "#!/bin/sh",
            'if [ "$1" = "--version" ]; then echo 1.5.0; exit 0; fi',
            'if [ "$1" = "install" ]; then',
            `  printf 'cwd=%s args=%s key=%s\\n' "$PWD" "$*" "\${CURSOR_API_KEY:+present}" >> "${installLog}"`,
            "  mkdir -p node_modules; exit 0",
            "fi",
            'echo "unexpected bun $*" >&2',
            "exit 1",
            "",
          ].join("\n"))
          fs.chmodSync(path.join(bin, "bun"), 0o755)
        }
        const second = retryHarnessInstall === undefined ? result : invoke()
        const hostEnv = Object.fromEntries(Object.keys(hosts?.installed ?? {}).map((binary) => {
          const file = path.join(directory, `${binary}.env`)
          return [binary, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined]
        }))
        const install = fs.existsSync(installLog) ? fs.readFileSync(installLog, "utf8") : ""
        return { ...second, first, reviewed, pushed, hostEnv, install, checkout }
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    }

    it.each([...flags, flags.join(" ")])("runs the trusted commit with %s", (selected) => {
      const requested = flags.filter((flag) => selected.split(" ").includes(flag))
      // The fixture's diff changes src/host-steer.ts, a compaction trigger, so
      // the live compaction run follows from the diff whatever the flags say.
      const wanted = [...new Set<typeof flags[number]>([...requested, "--live-compaction"])]
      const result = checkLive(requested)
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      for (const flag of flags) {
        const line = `${runners[flag]} tree=reviewed key=present`
        if (wanted.includes(flag)) expect(result.stdout).toContain(line)
        else expect(result.stdout).not.toContain(line)
      }
    })

    it.each(flags)("withholds the key from %s after a push during the checks", (flag) => {
      const result = checkLive([flag], { pushWhileChecking: true })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2)
      expect(result.stdout).toContain("UNIT_TESTS=passed")
      expect(result.stderr).toContain(`Refusing to forward the key. Fetched ${result.pushed}; trusted ${result.reviewed}`)
      expect(result.stdout).not.toContain("key=")
    })

    it("checks and tests the commit asked for, also after newer pushes", () => {
      // Pushed before the check starts, and while it runs.
      const late = checkLive(["--live-shell"], { pinned: true, before: 'git -C "$ORIGIN" update-ref refs/pull/156/head change' })
      const during = checkLive(["--live-shell"], { pinned: true, pushWhileChecking: true })
      for (const result of [late, during]) {
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain(`Check commit: ${result.reviewed}\n`)
        expect(result.stdout).not.toContain(result.pushed)
        expect(result.stdout).toContain("check_run_live_shell tree=reviewed key=present")
        expect(result.stderr).toContain(`The pull request is now at ${result.pushed}. Checking the requested ${result.reviewed}.`)
      }
    })

    it("is not misled by what others fetch into the same checkout", () => {
      // Another check writes the checkout's one FETCH_HEAD after each fetch.
      const result = checkLive(["--live-shell"], { before: `
        git() {
          local code=0
          command git "$@" || code=$?
          if [[ " $* " == *" fetch "* ]]; then command git -C "$CHECKOUT" fetch -q origin main; fi
          return "$code"
        }
        trap 'check_cleanup; echo "refs=$(command git -C "$CHECKOUT" for-each-ref refs/cursor-check)"' EXIT
        trap() { [[ "$*" == "check_cleanup EXIT" ]] || builtin trap "$@"; }` })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain(`Check commit: ${result.reviewed}\n`)
      expect(result.stdout).toContain("check_run_live_shell tree=reviewed key=present")
      expect(result.stdout).toEndWith("refs=\n")
    })

    it("refuses a commit the pull request no longer has", () => {
      const result = checkLive(["--live-shell"], { pinned: true, pushWhileChecking: true, push: "replaced" })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2)
      expect(result.stderr).toContain(`Commit ${result.reviewed} is not in pull request 156`)
      expect(result.stdout).not.toContain("key=")
      const malformed = bashHere("source scripts/isolated-check.sh; git() { echo called; }; check_main 156 --commit abc123", {})
      expect(malformed.status).toBe(2)
      expect(malformed.stderr).toBe("--commit needs a commit of 40 lowercase hex characters.\n")
      expect(malformed.stdout).toBe("")
    })

    it("rechecks the trusted head before the second narration boundary", () => {
      const result = checkLive(["--live-narration"], {
        pushDuringControl: true,
        before: `
          check_run_live() { git -C "$ORIGIN" update-ref refs/pull/156/head "$DURING_CONTROL"; }
          check_supervise() { echo "question boundary entered"; }
        `,
      })
      expect(result.stdout).not.toContain("question boundary entered")
      expect(result.stderr).toContain(`Refusing to forward the key. Fetched ${result.pushed}`)
      expect(result.status).not.toBe(0)
    })

    it("withholds the key from the narration eval without trust", () => {
      const result = checkLive(["--live-narration"], { trust: false })
      expect(result.stdout).toContain("NARRATION_EVAL=skipped (skip-untrusted)")
      expect(result.stdout).toContain("NARRATION_QUESTION=skipped (skip-untrusted)")
      expect(result.stdout).not.toContain("key=")
    })

    it("runs the read-only control and the question eval for --live-narration and keeps the worse exit", () => {
      for (const [control, question, expected] of [[0, 0, 0], [1, 0, 1], [0, 1, 1], [2, 1, 2]]) {
        const result = bashHere(`
          source scripts/isolated-check.sh
          check_run_live() { echo "control $*"; return ${control}; }
          check_run_live_question() { echo "question $*"; return ${question}; }
          check_run_live_narration /archive
        `, { PATH: SYSTEM_PATH })
        expect(result.status, result.stderr).toBe(expected)
        expect(result.stdout.trim().split("\n")).toEqual(["control /archive --narration", "question /archive"])
      }
    })

    it("mounts only the question fixtures beside the harness scripts", () => {
      const result = bashHere(`
        source scripts/isolated-check.sh
        check_supervise() { printf '%s\\n' "$@"; }
        git() { return 0; }
        check_refuse_moved_commit() { return 0; }
        OPENCODE_LIVE_MODEL=cursor/composer-2.5 check_run_live_question /archive
      `, { PATH: SYSTEM_PATH })
      expect(result.status, result.stderr).toBe(0)
      const args = result.stdout.trim().split("\n")
      const mounts = args.flatMap((arg, index) => (args[index - 1] === "--ro-bind" ? [arg.split(":")[1]] : []))
      expect(mounts).toEqual(["/opt/harness/scripts", "/opt/harness/eval/narration"])
      expect(args).toContain("OPENCODE_LIVE_MODEL=cursor/composer-2.5")
      expect(args.slice(-3)).toEqual(["python3", "-B", "/opt/harness/scripts/live-question.py"])
    })

    it.each([
      ["CHECK_SHELL_PATHS", ["shell-completion", "shell-native", "shell-timeout", "terminal-runner"],
        // The parser of the host's completion notices imports none of them.
        ["src/protocol/host-notes.ts"]],
      ["CHECK_SWITCH_PATHS", ["turn-provenance", "early-tool-rows", "classic-tool-results", "tool-results",
        "host-history-rewrite", "compaction-run", "compaction-hook", "host-tail-note"], []],
      ["CHECK_IMAGE_PATHS", ["image-save", "image-save-tool", "image-staging", "generate-image"], []],
      ["CHECK_READ_PATHS", ["image-input", "host-tail-note"], []],
      ["CHECK_ERROR_PATHS", ["errors", "lost-run-calls"], ["src/protocol/framing.ts", "src/protocol/messages.ts",
        "src/protocol/struct.ts", "src/runtime-files.ts"]],
      ["CHECK_MCP_PATHS", ["rules", "dynamic-catalog"], ["src/context/paths.ts", "src/plugin-opencode2.ts", "src/protocol/tool-call-bridge.ts", "src/protocol/tools.ts"]],
      ["CHECK_COMPACTION_PATHS", ["compaction-marker", "compaction-run", "compaction-hook", "host-steer",
        "host-history-rewrite", "lost-request", "turn-provenance"], []],
    ])("%s lists its modules and every file that imports one", (variable, modules, extra) => {
      const listed = bashHere(`source scripts/isolated-check.sh; printf '%s\\n' "\${${variable}[@]}"`, {})
      expect(listed.status, listed.stderr).toBe(0)
      const imports = new RegExp(`(?:from|import\\()\\s*"[./\\w-]*/(?:${modules.join("|")})\\.js"`)
      const expected = (fs.readdirSync(path.join(root, "src"), { recursive: true }) as string[])
        .map((file) => `src/${file.replaceAll(path.sep, "/")}`)
        .filter((file) => file.endsWith(".ts"))
        .filter((file) => modules.includes(path.basename(file, ".ts"))
          || imports.test(fs.readFileSync(path.join(root, file), "utf8")))
      expect(listed.stdout.trim().split("\n").sort()).toEqual([...expected, ...extra].sort())
    })

    describe.each([
      { name: "shell", changed: "src/shell-native.ts" },
      { name: "switch", changed: "src/early-tool-rows.ts" },
      { name: "image", changed: "src/image-staging.ts" },
    ])("automatic live $name scenario", ({ name, changed }) => {
      const label = `LIVE_${name.toUpperCase()}`
      const ran = `check_run_live_${name} tree=reviewed key=present`

      it("runs without a flag when a trusted diff touches its paths", () => {
        const result = checkLive([], { changed })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain(`${label}_DIFF=${changed}`)
        expect(result.stdout.split("\n").filter((line) => line.includes("key="))).toEqual([ran])
      })

      it("is refused after a push during the checks", () => {
        const result = checkLive([], { changed, pushWhileChecking: true })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2)
        expect(result.stderr).toContain("Refusing to forward the key")
        expect(result.stdout).not.toContain("key=")
      })

      it("is reported as needed and gets no key without trust", () => {
        const result = checkLive([], { changed, trust: false })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain(`${label}_DIFF=${changed}`)
        expect(result.stdout).toContain(`${label}=skipped\nThis revision needs the live ${name} test.`)
        expect(result.stdout).toContain(`live_needed=${label}\n`)
        expect(result.stdout).not.toContain("key=")
      })

      it("is reported as needed, not run, when trusted without a key", () => {
        const result = checkLive([], { changed, key: "" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain(`${label}=skipped\nCURSOR_API_KEY is unset, so the live ${name} test did not run.`)
        expect(result.stdout).toContain(`live_needed=${label}\n`)
        expect(result.stdout).not.toContain(`check_run_live_${name}`)
      })

      it("leaves other diffs to its flag", () => {
        const skipped = checkLive([], { changed: "README.md" })
        expect(skipped.status, `${skipped.stdout}\n${skipped.stderr}`).toBe(0)
        expect(skipped.stdout).toContain(`${label}_DIFF=none\n${label}=skipped`)
        expect(skipped.stdout).toContain("live_needed=none")
        expect(skipped.stdout).not.toContain("key=")
        const forced = checkLive([`--live-${name}` as keyof typeof runners], { changed: "README.md" })
        expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0)
        expect(forced.stdout).toContain(ran)
      })

      it("is still reported as needed when checks fail", () => {
        const failed = "check_unit_tests() { echo UNIT_TESTS=failed; return 1; }"
        const result = checkLive([], { changed, before: failed })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
        expect(result.stdout).toContain(`${label}_DIFF=${changed}`)
        expect(result.stdout).toContain(`${label}=skipped\nChecks failed, so the live ${name} test did not run`)
        expect(result.stdout).toContain(`live_needed=${label}\n`)
        expect(result.stdout).not.toContain("key=")
        const other = checkLive([], { changed: "README.md", before: failed })
        expect(other.status, `${other.stdout}\n${other.stderr}`).toBe(1)
        expect(other.stdout).toContain(`${label}=skipped\nThe diff does not touch`)
        expect(other.stdout).not.toContain(`Checks failed, so the live ${name} test`)
        expect(other.stdout).toContain("live_needed=none")
      })

      it("fails the check when its run fails", () => {
        const result = checkLive([], { changed, before: `check_run_live_${name}() { return 1; }` })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
        expect(result.stdout).toContain("live_exit=1")
      })

      it("fails the check when it cannot tell whether the diff touches its paths", () => {
        const result = checkLive([], { changed, before: "check_live_pricing() { check_base_commit=; }" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
        expect(result.stdout).toContain(`${label}_DIFF=unavailable`)
        expect(result.stdout).toContain("The diff could not be verified")
        expect(result.stdout).toMatch(new RegExp(`live_needed=\\S*${label}`))
        expect(result.stdout).not.toContain("key=")
      })
    })

    describe.each([
      { name: "read", changed: "src/image-input.ts" },
      { name: "error", changed: "src/errors.ts" },
      { name: "mcp", changed: "src/context/dynamic-catalog.ts" },
    ])("automatic live $name against the local stand-in", ({ name, changed }) => {
      const label = `LIVE_${name.toUpperCase()}`

      it("runs on trust alone when the diff touches its paths, with or without a key", () => {
        for (const key of ["harmless", ""]) {
          const result = checkLive([], { changed, key })
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
          expect(result.stdout).toContain(`${label}_DIFF=${changed}`)
          expect(result.stdout).toContain(`check_run_live_${name} tree=reviewed key=${key ? "present" : ""}\n`)
          expect(result.stdout).toContain("live_needed=none")
        }
      })

      it("is reported as needed without trust", () => {
        const result = checkLive([], { changed, trust: false })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain(`${label}=skipped\nThis revision needs the live ${name} test.`)
        expect(result.stdout).toContain(`live_needed=${label}\n`)
        expect(result.stdout).not.toContain(`check_run_live_${name}`)
      })

      it("passes no key into the boundary", () => {
        const result = bashHere(`
          source scripts/isolated-check.sh
          check_supervise() { printf '%s\\n' "$@"; }
          check_run_live_${name} /archive
        `, { PATH: SYSTEM_PATH })
        expect(result.status, result.stderr).toBe(0)
        const args = result.stdout.trim().split("\n")
        expect(args).not.toContain("CURSOR_API_KEY")
        expect(args.filter((_arg, index) => args[index - 1] === "--tool")).toContain("openssl")
        expect(args.slice(-3)).toEqual(["python3", "-B", `/opt/harness/scripts/live-${name}.py`])
      })
    })

    describe("installed host releases", () => {
      const recorded = "# comment\nopencode v2.6.4\nopencode1 1.19.6\n"
      const every = Object.values(runners).map((name) => `${name} tree=reviewed key=present`)

      it("asks for no live run while the installed hosts match the record", () => {
        const result = checkLive([], { changed: "README.md", hosts: { recorded, installed: { opencode: "opencode v2.6.4", opencode1: "1.19.6" } } })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain('LIVE_HOSTS=unchanged binary=opencode version="v2.6.4"')
        expect(result.stdout).toContain('LIVE_HOSTS=unchanged binary=opencode1 version="1.19.6"')
        expect(result.stdout).not.toContain("key=")
        // The host learns its version without the key in its environment.
        expect(result.hostEnv.opencode).toBeDefined()
        expect(result.hostEnv.opencode).not.toContain("CURSOR_API_KEY")
      })

      it("asks for every live run when a host reports another release, whatever the diff touches", () => {
        const result = checkLive([], { changed: "README.md", hosts: { recorded, installed: { opencode: "opencode v2.6.5", opencode1: "1.19.6" } } })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain('LIVE_HOSTS=changed binary=opencode recorded="v2.6.4" installed="v2.6.5"')
        expect(result.stdout).toContain("every live run is needed")
        expect(result.stdout.split("\n").filter((line) => line.includes("key=")).sort()).toEqual([...every].sort())
      })

      it("names every live run as needed when the new release cannot run them", () => {
        const result = checkLive([], { changed: "README.md", trust: false, hosts: { recorded, installed: { opencode: "opencode v2.6.4", opencode1: "1.20.0" } } })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
        expect(result.stdout).toContain(
          "live_needed=LIVE_TEST,NARRATION_EVAL,LIVE_COMPACTION,LIVE_SHELL,LIVE_SWITCH,LIVE_IMAGE,LIVE_READ,LIVE_ERROR,LIVE_MCP\n")
        expect(result.stdout).not.toContain("key=")
      })

      it("asks no host when a test sources the script and calls check_main", () => {
        const result = checkLive([], { changed: "README.md" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).not.toContain("LIVE_HOSTS")
      })

      it("leaves the diff to decide when there is no record or a host cannot be asked", () => {
        const cases: { recorded?: string; installed: Record<string, string> }[] = [
          { installed: {} },
          { recorded, installed: { opencode: "opencode v2.6.4" } },
        ]
        for (const hosts of cases) {
          const result = checkLive([], { changed: "README.md", hosts })
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
          expect(result.stdout).toMatch(hosts.recorded ? /LIVE_HOSTS=unavailable binary=opencode1/ : /LIVE_HOSTS=unrecorded/)
          expect(result.stdout).not.toContain("key=")
        }
      })
    })

    describe("automatic live compaction", () => {
      const ran = "check_run_live_compaction tree=reviewed key=present"

      it("runs without a flag when a trusted diff touches compaction", () => {
        const result = checkLive([])
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain("LIVE_COMPACTION_DIFF=src/host-steer.ts")
        expect(result.stdout.split("\n").filter((line) => line.includes("key="))).toEqual([ran])
        const marker = checkLive([], { changed: "src/compaction-marker.ts" })
        expect(marker.status, `${marker.stdout}\n${marker.stderr}`).toBe(0)
        expect(marker.stdout).toContain("LIVE_COMPACTION_DIFF=src/compaction-marker.ts")
        expect(marker.stdout.split("\n").filter((line) => line.includes("key="))).toEqual([ran])
      })

      it("is reported as needed, exit 3, without trust or a key", () => {
        for (const options of [{ trust: false }, { key: "" }]) {
          const result = checkLive([], options)
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3)
          expect(result.stdout).toContain("LIVE_COMPACTION=skipped")
          expect(result.stdout).toContain("live_exit=0 live_needed=LIVE_COMPACTION\n")
          expect(result.stdout).not.toContain("key=")
        }
      })

      it("is still reported as needed when checks fail", () => {
        const result = checkLive([], { before: "check_unit_tests() { echo UNIT_TESTS=failed; return 1; }" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
        expect(result.stdout).toContain("live_needed=LIVE_COMPACTION\n")
        expect(result.stdout).not.toContain("key=")
      })

      it("installs missing harness dependencies, then runs live compaction", () => {
        const result = checkLive([], { modules: false, harnessInstall: "ok" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain("Harness dependencies installed.\n")
        expect(result.install).toBe(`cwd=${result.checkout} args=install --frozen-lockfile key=\n`)
        expect(result.stdout.split("\n").filter((line) => line.includes("key="))).toEqual([ran])
        expect(result.stdout).not.toContain("LIVE_COMPACTION=skipped")
        expect(result.stdout).not.toContain("This checkout has no node_modules")
      })

      it("installs harness dependencies when the completion marker does not match bun.lock", () => {
        const result = checkLive([], { staleModules: true, harnessInstall: "ok" })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain("Harness dependencies installed.\n")
        expect(result.install).toBe(`cwd=${result.checkout} args=install --frozen-lockfile key=\n`)
        expect(result.stdout.split("\n").filter((line) => line.includes("key="))).toEqual([ran])
      })

      it("fails loudly with the install status when harness dependency install fails", () => {
        const result = checkLive([], { modules: false, harnessInstall: 7 })
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(7)
        expect(result.stderr).toContain("bun install --frozen-lockfile failed in the harness checkout (exit 7).")
        expect(result.stdout).not.toContain("Harness dependencies installed.")
        expect(result.stdout).not.toContain("LIVE_COMPACTION=skipped")
        expect(result.stdout).not.toContain("live_needed=")
        expect(result.stdout).not.toContain("key=")
        expect(result.install).toBe(`cwd=${result.checkout} args=install --frozen-lockfile key=\n`)
      })

      it("reinstalls after a failed harness install left node_modules", () => {
        const result = checkLive([], { modules: false, harnessInstall: 7, retryHarnessInstall: "ok" })
        expect(result.first?.status, `${result.first?.stdout}\n${result.first?.stderr}`).toBe(7)
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain("Harness dependencies installed.\n")
        expect(result.install).toBe(
          `cwd=${result.checkout} args=install --frozen-lockfile key=\n`.repeat(2),
        )
        expect(result.stdout.split("\n").filter((line) => line.includes("key="))).toEqual([ran])
      })

      it("keeps a failed harness install log under test-results", () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-harness-install-log-"))
        const origin = path.join(directory, "origin")
        const checkout = path.join(directory, "checkout")
        const results = path.join(directory, "results")
        const bin = path.join(directory, "bin")
        const env = without(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"], {
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
        })
        const git = (...args: string[]) => {
          const result = run("git", args, { cwd: directory, env })
          if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
          return result.stdout.trim()
        }
        try {
          git("init", "-q", "-b", "main", origin)
          fs.mkdirSync(path.join(origin, "src"), { recursive: true })
          fs.writeFileSync(path.join(origin, "src", "host-steer.ts"), "base\n")
          git("-C", origin, "add", "-A")
          git("-C", origin, "commit", "-q", "-m", "base")
          const base = git("-C", origin, "rev-parse", "HEAD")
          git("clone", "-q", origin, checkout)
          fs.writeFileSync(path.join(checkout, "bun.lock"), "{}\n")
          fs.mkdirSync(path.join(checkout, "scripts", "lib"), { recursive: true })
          fs.copyFileSync(path.join(root, "scripts/lib/keep_output.py"), path.join(checkout, "scripts/lib/keep_output.py"))
          fs.copyFileSync(path.join(root, "scripts/lib/secret-patterns.json"), path.join(checkout, "scripts/lib/secret-patterns.json"))
          fs.mkdirSync(bin)
          fs.writeFileSync(path.join(bin, "bun"), [
            "#!/bin/sh",
            'if [ "$1" = "--version" ]; then echo 1.5.0; exit 0; fi',
            'if [ "$1" = "install" ]; then echo bun-install-failed >&2; exit 7; fi',
            'echo "unexpected bun $*" >&2',
            "exit 1",
            "",
          ].join("\n"))
          fs.chmodSync(path.join(bin, "bun"), 0o755)
          fs.writeFileSync(path.join(origin, "src", "host-steer.ts"), "reviewed\n")
          git("-C", origin, "add", "-A")
          git("-C", origin, "commit", "-q", "-m", "reviewed")
          const reviewed = git("-C", origin, "rev-parse", "HEAD")
          git("-C", origin, "update-ref", "refs/pull/156/head", reviewed)
          const result = bashHere(`
            set -euo pipefail
            source scripts/isolated-check.sh
            ROOT="$CHECKOUT"
            check_base_commit="$BASE_SHA"
            check_pr_base_sha() { printf '%s\\n' "$BASE_SHA"; }
            check_main 156
          `, {
            ...env,
            CHECKOUT: checkout,
            BASE_SHA: base,
            CURSOR_REVIEW_TRUST: "1",
            CURSOR_REVIEW_TRUST_SHA: reviewed,
            CURSOR_API_KEY: "harmless",
            CURSOR_TEST_RESULTS: results,
            PATH: `${bin}${path.delimiter}${SYSTEM_PATH}`,
          })
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(7)
          const logs = result.stdout.match(/^CHECK_LOGS=(.+)$/m)?.[1]
          expect(logs, result.stdout).toBeTruthy()
          expect(path.dirname(logs!)).toBe(results)
          const saved = fs.readdirSync(logs!).map((name) => fs.readFileSync(path.join(logs!, name), "utf8")).join("\n")
          expect(saved).toContain("bun-install-failed")
          expect(saved).toContain("bun install --frozen-lockfile failed in the harness checkout (exit 7).")
          expect(fs.existsSync(path.join(checkout, "node_modules", ".harness-install"))).toBe(false)
        } finally {
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })

      it("stops a cancelled harness install and writes no completion marker", async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-harness-install-cancel-"))
        const origin = path.join(directory, "origin")
        const checkout = path.join(directory, "checkout")
        const bin = path.join(directory, "bin")
        const ready = path.join(directory, "ready")
        const childPid = path.join(directory, "child.pid")
        const writes = path.join(directory, "writes")
        const marker = `harness-install-cancel-${process.pid}`
        const env = without(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"], {
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
        })
        const git = (...args: string[]) => {
          const result = run("git", args, { cwd: directory, env })
          if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
          return result.stdout.trim()
        }
        const alive = () => {
          const listing = spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" })
          if (listing.status !== 0) throw new Error(`ps failed: ${listing.stderr}`)
          return listing.stdout.split("\n").some((line) => line.includes(marker))
        }
        try {
          git("init", "-q", "-b", "main", origin)
          fs.mkdirSync(path.join(origin, "src"), { recursive: true })
          fs.writeFileSync(path.join(origin, "src", "host-steer.ts"), "base\n")
          git("-C", origin, "add", "-A")
          git("-C", origin, "commit", "-q", "-m", "base")
          const base = git("-C", origin, "rev-parse", "HEAD")
          git("clone", "-q", origin, checkout)
          fs.writeFileSync(path.join(checkout, "bun.lock"), "{}\n")
          fs.mkdirSync(bin)
          fs.writeFileSync(path.join(bin, "bun"), [
            "#!/bin/sh",
            'if [ "$1" = "--version" ]; then echo 1.5.0; exit 0; fi',
            'if [ "$1" = "install" ]; then',
            "  mkdir -p node_modules",
            `  /bin/sh -c 'trap "" TERM INT; echo $$ > "$CHILD_PID"; echo ready > "$READY"; while :; do echo tick >> "$WRITES"; sleep 0.1; done' ${marker} &`,
            "  wait",
            "fi",
            'echo "unexpected bun $*" >&2',
            "exit 1",
            "",
          ].join("\n"))
          fs.chmodSync(path.join(bin, "bun"), 0o755)
          fs.writeFileSync(path.join(origin, "src", "host-steer.ts"), "reviewed\n")
          git("-C", origin, "add", "-A")
          git("-C", origin, "commit", "-q", "-m", "reviewed")
          const reviewed = git("-C", origin, "rev-parse", "HEAD")
          git("-C", origin, "update-ref", "refs/pull/156/head", reviewed)
          const child = spawn("bash", ["-c", `
            set -euo pipefail
            source scripts/isolated-check.sh
            ROOT="$CHECKOUT"
            check_base_commit="$BASE_SHA"
            check_pr_base_sha() { printf '%s\\n' "$BASE_SHA"; }
            check_main 156
          `], {
            cwd: root,
            env: {
              ...env,
              CHECKOUT: checkout,
              BASE_SHA: base,
              CURSOR_REVIEW_TRUST: "1",
              CURSOR_REVIEW_TRUST_SHA: reviewed,
              CURSOR_API_KEY: "harmless",
              CURSOR_TEST_RESULTS: path.join(directory, "results"),
              ISOLATE_TERM_GRACE: "1",
              READY: ready,
              CHILD_PID: childPid,
              WRITES: writes,
              PATH: `${bin}${path.delimiter}${SYSTEM_PATH}`,
            },
          })
          let stdout = ""
          let stderr = ""
          child.stdout.on("data", (chunk) => (stdout += chunk))
          child.stderr.on("data", (chunk) => (stderr += chunk))
          const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)))
          const started = Date.now()
          while (!fs.existsSync(ready)) {
            if (child.exitCode !== null || child.signalCode !== null) {
              throw new Error(`install did not start\n${stdout}\n${stderr}`)
            }
            if (Date.now() - started > 20_000) throw new Error(`install did not start\n${stdout}\n${stderr}`)
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
          child.kill("SIGTERM")
          const code = await Promise.race([
            exited,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no exit after SIGTERM\n${stdout}\n${stderr}`)), 20_000)),
          ])
          expect(code, `${stdout}\n${stderr}`).toBe(143)
          expect(alive(), `${stdout}\n${stderr}`).toBe(false)
          expect(fs.existsSync(path.join(checkout, "node_modules", ".harness-install"))).toBe(false)
        } finally {
          const listing = spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" })
          for (const line of listing.stdout.split("\n")) {
            if (!line.includes(marker)) continue
            const pid = Number.parseInt(line, 10)
            if (pid > 1) try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
          }
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })

      it("does not run for a diff that does not touch compaction, flag or not", () => {
        for (const selected of [[], ["--live-compaction"]] as Array<Array<keyof typeof runners>>) {
          const result = checkLive(selected, { changed: "README.md" })
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
          expect(result.stdout).toContain("LIVE_COMPACTION=skipped\nThe diff does not touch compaction")
          expect(result.stdout).toContain("live_needed=none")
          expect(result.stdout).not.toContain("key=")
        }
      })
    })
  })

  it.skipIf(posixOnly)("translates darwin virtual paths and does not allow every file read", () => {
    // On macOS the default temp directory is a symlink into /private. Seatbelt
    // matches resolved paths, so the profile must name them, never the link.
    const linked = fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-"))
    const directory = fs.realpathSync(linked)
    const src = path.join(directory, "src")
    const harness = path.join(directory, "harness")
    const secretDir = path.join(directory, "secret-dir")
    const toolDir = path.join(directory, "cellar", "tool", "1", "bin")
    try {
    fs.mkdirSync(src)
    fs.mkdirSync(harness)
    fs.mkdirSync(secretDir)
    const toolRoot = path.join(directory, "cellar", "tool", "1")
    const outsideBin = path.join(directory, "outside", "bin")
    fs.mkdirSync(path.join(toolRoot, "lib"), { recursive: true })
    fs.mkdirSync(toolDir, { recursive: true })
    fs.mkdirSync(outsideBin, { recursive: true })
    fs.writeFileSync(path.join(toolDir, "mytool"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(toolDir, "mytool"), 0o755)
    fs.writeFileSync(path.join(toolRoot, "credential"), "SECRET\n", { mode: 0o600 })
    fs.writeFileSync(path.join(outsideBin, "other"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(outsideBin, "other"), 0o755)
    fs.writeFileSync(path.join(directory, "outside", "secret"), "SECRET\n", { mode: 0o600 })
    fs.symlinkSync(path.join(outsideBin, "other"), path.join(toolDir, "other"))
    fs.symlinkSync(selectedPython(), path.join(toolDir, "python3"))
      const result = bashHere(`
        set -euo pipefail
        source scripts/isolate-run.sh
        darwin_home=""
        darwin_tmp=""
        darwin_tools=""
        darwin_profile=""
        cleanup() {
          [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
          [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
          [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
          [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
        }
        trap cleanup EXIT
        src="$SRC"
        tools=(mytool other)
        ro_binds=("$HARNESS:/opt/harness")
        env_names=()
        set_pairs=("OPENCODE_CONFIG_ROOT=/src" "OPENCODE_REVIEW_HOME=/tmp/review-opencode")
        command=(bash /opt/harness/scripts/live-test.sh /src/file.txt)
        isolate_darwin_prepare "$src"
        printf 'TOOLS=%s\\n' "$darwin_tools"
        echo '---PROFILE---'
        cat "$darwin_profile"
        echo '---COMMAND---'
        n="$(isolate_count darwin_command)"
        i=0
        while [[ "$i" -lt "$n" ]]; do
          isolate_at darwin_command "$i"
          printf '\\n'
          i=$((i + 1))
        done
        echo '---TRANSLATED---'
        isolate_translate /src
        printf '\\n'
        isolate_translate /tmp/review-opencode
        printf '\\n'
        echo '---LINK---'
        readlink "$darwin_tools/mytool"
      `, {
        SRC: path.join(linked, "src"),
        HARNESS: path.join(linked, "harness"),
        PATH: `${path.join(linked, "cellar", "tool", "1", "bin")}:${SYSTEM_PATH}`,
      })
      expect(result.status, result.stderr).toBe(0)
      const profile = result.stdout.split("---PROFILE---\n")[1]?.split("---COMMAND---\n")[0] ?? ""
      if (linked !== directory) expect(profile).not.toContain(`"${linked}`)
      for (const scratch of ["home", "tmp", "tools"]) {
        const scratchName = scratch === "tmp" ? "cursor-review-tmp" : `cursor-isolate-${scratch}`
        const rule = profile.match(new RegExp(`"([^"]*/${scratchName}\\.[^"/]+)"`))?.[1]
        expect(rule, scratch).toBeDefined()
        expect(fs.realpathSync.native(path.dirname(rule!))).toBe(path.dirname(rule!))
      }
      expect(profile).toContain('(allow file-write*\n  (literal "/dev/null")\n')
      const command = result.stdout.split("---COMMAND---\n")[1]?.split("---TRANSLATED---\n")[0]?.trim().split("\n") ?? []
      const translated = result.stdout.split("---TRANSLATED---\n")[1]?.trim().split("\n") ?? []
      expect(profile.split("\n")).not.toContain("(allow file-read*)")
      expect(profile).toContain('(literal "/")')
      expect(profile).not.toContain('(subpath "/")')
      expect(profile).toContain("(allow file-map-executable")
      expect(profile).toContain("/System/Volumes/Preboot/Cryptexes/OS")
      expect(profile).toContain("/private/var/db/dyld")
      expect(profile).toContain("/private/var/db/timezone")
      expect(profile).toContain("/private/etc")
      expect(profile).toContain(harness)
      expect(profile).not.toContain(secretDir)
      const write = profile.split("(allow file-write*")[1] ?? ""
      expect(write).toContain(src)
      expect(write).not.toContain(harness)
      expect(command).toEqual(["bash", path.join(harness, "scripts/live-test.sh"), path.join(src, "file.txt")])
      expect(translated[0]).toBe(src)
      expect(translated[1]).toMatch(/\/review-opencode$/)
      expect(result.stdout.split("---LINK---\n")[1]?.trim()).toBe(path.join(toolDir, "mytool"))
      const toolFile = path.join(toolDir, "mytool")
      const otherFile = path.join(outsideBin, "other")
      expect(profile).toContain(`(literal "${toolFile}")`)
      expect(profile).toContain(`(literal "${otherFile}")`)
      expect(profile).not.toContain(`(subpath "${toolRoot}")`)
      expect(profile).not.toContain(`(subpath "${toolDir}")`)
      expect(profile).not.toContain(`(subpath "${path.join(toolRoot, "lib")}")`)
      expect(profile).not.toContain(`(subpath "${path.join(directory, "outside")}")`)
      expect(profile).not.toContain(path.join(toolRoot, "credential"))
      expect(profile).not.toContain(path.join(directory, "outside", "secret"))
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("allows the resolved library file and not the symlink or its directory", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-lib-")))
    const src = path.join(directory, "src")
    const bin = path.join(directory, "bin")
    const libDir = path.join(directory, "libs")
    const realLib = path.join(libDir, "libfoo.1.dylib")
    const link = path.join(libDir, "libfoo.dylib")
    const relative = path.join(libDir, "librelative.dylib")
    const secret = path.join(libDir, "credential")
    fs.mkdirSync(src)
    fs.mkdirSync(bin)
    fs.mkdirSync(libDir)
    fs.writeFileSync(realLib, "library\n")
    fs.symlinkSync("libfoo.1.dylib", link)
    fs.writeFileSync(relative, "library\n")
    fs.writeFileSync(secret, "SECRET\n", { mode: 0o600 })
    fs.writeFileSync(path.join(bin, "mytool"), "#!/bin/sh\nexit 0\n")
    fs.chmodSync(path.join(bin, "mytool"), 0o755)
    fs.writeFileSync(
      path.join(bin, "otool"),
      `#!/bin/sh\nprintf '%s\\n' "$1:" "\t${link} (compatibility version 1.0.0, current version 1.0.0)" "\t@executable_path/../libs/librelative.dylib (compatibility version 1.0.0)"\n`,
    )
    fs.chmodSync(path.join(bin, "otool"), 0o755)
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      cleanup() {
        [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
        [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
        [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
        [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
      }
      trap cleanup EXIT
      src="$SRC"
      tools=(mytool)
      ro_binds=()
      env_names=()
      set_pairs=()
      command=(true)
      isolate_darwin_prepare "$src"
      cat "$darwin_profile"
    `
    try {
      const result = bash(["-c", script], { env: { SRC: src, PATH: `${bin}:${process.env.PATH ?? SYSTEM_PATH}` } })
      expect(result.status, result.stderr).toBe(0)
      const real = fs.realpathSync(realLib)
      expect(result.stdout).toContain(`(literal "${real}")`)
      expect(result.stdout).toContain(`(literal "${relative}")`)
      expect(result.stdout).not.toContain(`(literal "${link}")`)
      expect(result.stdout).not.toContain(`(subpath "${libDir}")`)
      expect(result.stdout).not.toContain(secret)
      expect(result.stdout).not.toContain("SECRET")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("allows the libraries a tool finds through its search paths, and OpenSSL's configuration", () => {
    // Homebrew's node: bin/node names @rpath/libnode, and libnode names others.
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-rpath-")))
    const files = ["src/", "bin/", "keg/bin/node", "keg/lib/libnode.dylib", "keg/lib/credential", "keg/lib/libside.dylib",
      "keg/plugins/libinherited.dylib", "keg/bin/libmain.dylib", "wrong/libnode.dylib", "etc/openssl.cnf", "etc/private.key"]
    for (const file of files) {
      fs.mkdirSync(path.join(directory, path.dirname(`${file}x`)), { recursive: true })
      if (!file.endsWith("/")) fs.writeFileSync(path.join(directory, file), "data\n", { mode: 0o755 })
    }
    // OpenSSL has the directory of its configuration compiled in.
    fs.writeFileSync(path.join(directory, "keg/lib/libcrypto.4.dylib"), `\0OPENSSLDIR: "${directory}/etc"\0ENGINESDIR: "/x"\0`)
    fs.symlinkSync("../keg/bin/node", path.join(directory, "bin", "node"))
    // As otool prints them; the last search path is after the one that has libnode.
    fs.writeFileSync(path.join(directory, "bin", "otool"), `#!/bin/sh
echo "$2:"
rpath() { printf '          cmd LC_RPATH\\n      cmdsize 32\\n         path %s (offset 12)\\n' "$1"; }
library() { printf '\\t%s (compatibility version 1.0.0, current version 1.0.0)\\n' "$1"; }
case "$1 $2" in
  "-l "*/bin/node)
    printf '          cmd LC_LOAD_DYLINKER\\n         path /not/a/search/path (offset 12)\\n'
    rpath @loader_path/../none; rpath @loader_path/../lib; rpath @executable_path/../plugins; rpath '${directory}/wrong' ;;
  "-L "*/bin/node) library @rpath/libnode.dylib; library @rpath/libabsent.dylib; library /usr/lib/libSystem.B.dylib ;;
  "-L "*/libnode.dylib) library @loader_path/libside.dylib; library @loader_path/libcrypto.4.dylib; library @rpath/libinherited.dylib; library @executable_path/libmain.dylib ;;
esac
`, { mode: 0o755 })
    try {
      const result = bash(["-c", `
        set -euo pipefail
        source scripts/isolate-run.sh
        darwin_files=()
        darwin_noted=()
        isolate_darwin_note_dependencies "$(command -v node)"
        printf '%s\n' "\${darwin_files[@]}"
      `], { shell: "/bin/bash", env: { PATH: `${path.join(directory, "bin")}:${process.env.PATH ?? SYSTEM_PATH}` } })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim().split("\n").sort()).toEqual(
        ["etc/openssl.cnf", "keg/bin/libmain.dylib", "keg/lib/libcrypto.4.dylib", "keg/lib/libnode.dylib", "keg/lib/libside.dylib", "keg/plugins/libinherited.dylib"]
          .map((file) => path.join(directory, file)))
      expect(result.stderr).toBe("")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("allows Python's standard library without its install prefix", () => {
    // The host's own Python can be under /usr, which the profile always allows.
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-py-")))
    const src = path.join(directory, "src")
    const prefix = path.join(directory, "python")
    const bin = path.join(prefix, "bin")
    const stdlib = path.join(prefix, "lib", "python3.99")
    const extension = path.join(stdlib, "lib-dynload", "_fake.so")
    const library = path.join(directory, "libs", "libfake.1.dylib")
    for (const dir of [src, bin, path.dirname(extension), path.dirname(library)]) fs.mkdirSync(dir, { recursive: true })
    for (const file of [extension, library, path.join(prefix, "credential")]) fs.writeFileSync(file, "data\n")
    // The selected interpreter runs the script's own probes against this prefix.
    fs.writeFileSync(path.join(bin, "python3"),
      `#!/bin/sh\ncode="import sysconfig\nsysconfig.get_path = lambda name: '${stdlib}'\n$2"\nshift 2\nexec "${selectedPython()}" -c "$code" "$@"\n`)
    fs.writeFileSync(path.join(bin, "otool"),
      `#!/bin/sh\necho "$2:"\ncase "$2" in *_fake.so) printf '\\t%s (compatibility version 1.0.0)\\n' '${library}' ;; esac\n`)
    for (const tool of ["python3", "otool"]) fs.chmodSync(path.join(bin, tool), 0o755)
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      cleanup() {
        [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
        [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
        [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
        [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
      }
      trap cleanup EXIT
      src="$SRC"
      tools=(python3)
      ro_binds=()
      env_names=()
      set_pairs=()
      command=(true)
      isolate_darwin_prepare "$src"
      cat "$darwin_profile"
    `
    try {
      const result = bash(["-c", script], {
        env: { ...process.env, SRC: src, PATH: `${bin}:${process.env.PATH ?? SYSTEM_PATH}` },
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain(`(subpath "${stdlib}")`)
      expect(result.stdout).not.toContain(`(subpath "${prefix}")`)
      expect(result.stdout).not.toContain(`(subpath "${bin}")`)
      expect(result.stdout).toContain(`(literal "${library}")`)
      expect(result.stdout).not.toContain(`(subpath "${path.dirname(library)}")`)
      expect(result.stdout).not.toContain("credential")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("resolves the Xcode Git launcher before entering the macOS sandbox", () => {
    const result = bashHere(`
      source scripts/isolate-run.sh
      command() { [[ "$*" == "-v git" ]] && echo /usr/bin/git; }
      xcrun() { [[ "$*" == "--find git" ]] && echo selected-git; }
      isolate_darwin_launched_file git
    `, { PATH: SYSTEM_PATH })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe("selected-git")
  })

  it.skipIf(posixOnly)("links the interpreter a system python3 launches and writes ps for it", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-syspy-")))
    const src = path.join(directory, "src")
    const bin = path.join(directory, "bin")
    fs.mkdirSync(src)
    fs.mkdirSync(bin)
    const python = fs.realpathSync(selectedPython())
    fs.writeFileSync(path.join(bin, "python3"), `#!/bin/sh\nexec "${python}" "$@"\n`, { mode: 0o755 })
    // isolate_tool_file returns nothing for a tool in a system directory.
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      trap isolate_darwin_cleanup EXIT
      isolate_tool_file() { return 1; }
      xcrun() { return 1; }
      tools=(python3 git)
      ro_binds=()
      command=(true)
      isolate_darwin_prepare "$SRC"
      readlink "$darwin_tools/python3"
      head -n 1 "$darwin_tools/ps"
      test -x "$darwin_tools/ps"
      test ! -e "$darwin_tools/git"
    `
    try {
      const result = bash(["-c", script], {
        env: { ...process.env, SRC: src, PATH: `${bin}:${process.env.PATH ?? ""}` },
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim().split("\n")).toEqual([python, `#!${python}`])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("runs the macOS temp preload from the harness and writes nothing into the subject's tree", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-preload-")))
    const tree = path.join(directory, "tree")
    const victim = path.join(directory, "victim")
    const bunfig = path.join(tree, "bunfig.toml")
    const planted = path.join(tree, "test", "sandbox-tmpdir-preload.ts")
    fs.mkdirSync(path.dirname(planted), { recursive: true })
    fs.writeFileSync(victim, "keep\n")
    fs.copyFileSync(path.join(root, "bunfig.toml"), bunfig)
    fs.symlinkSync(victim, planted)
    try {
      const result = bash(["-c", `
        set -euo pipefail
        source scripts/isolated-check.sh
        trap 'rm -rf "$isolate_contracts"' EXIT
        uname() { echo Darwin; }
        check_supervise() {
          cmp scripts/sandbox-tmpdir-preload.ts "$isolate_contracts/scripts/sandbox-tmpdir-preload.ts"
          for file in run-tests.ts lib/redact.ts lib/secret-patterns.json; do
            cmp "scripts/$file" "$isolate_contracts/scripts/$file"
          done
          printf '%s\\n' "$*"
        }
        worktree="$TREE"
        check_unit_tests
      `], { env: { ...process.env, TREE: tree } })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain(":/opt/harness -- bun --no-env-file /opt/harness/scripts/run-tests.ts --preload /opt/harness/scripts/sandbox-tmpdir-preload.ts\nUNIT_TESTS=passed")
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n")
      expect(fs.readlinkSync(planted)).toBe(victim)
      expect(fs.readFileSync(bunfig, "utf8")).toBe(fs.readFileSync(path.join(root, "bunfig.toml"), "utf8"))
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("probes the temp directory without following a planted symlink", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-tmp-probe-")))
    const victim = path.join(directory, "victim")
    const temp = path.join(directory, "temp")
    fs.mkdirSync(temp)
    fs.writeFileSync(victim, "keep\n")
    try {
      const result = bash(["-c", `
        set -euo pipefail
        ln -s "$VICTIM" "$TMPDIR/.cursor-review-write.$$"
        source scripts/isolate-run.sh
        isolate_prepare_tmpdir
        printf '%s\n' "$TMPDIR"
      `], { env: { ...process.env, TMPDIR: temp, VICTIM: victim } })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim()).toBe(temp)
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n")
      expect(fs.readdirSync(temp)).toHaveLength(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("replaces a temp directory it cannot write to", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-tmp-missing-")))
    try {
      const result = bash(["-c", `
        set -euo pipefail
        script="$PWD/scripts/isolate-run.sh"
        cd "$WORK"
        source "$script"
        isolate_prepare_tmpdir
        rmdir "$(mktemp -d "$TMPDIR/review-probe.XXXXXX")"
      `], { env: { ...process.env, TMPDIR: path.join(directory, "missing"), WORK: directory } })
      expect(result.status, result.stderr).toBe(0)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("redirects shared /tmp paths but not the sandbox's own directories under it", () => {
    const inputs = [
      "/tmp", "/tmp/a", "/private/tmp/a", "/tmpfile", "/var/a",
      "/private/tmp/own-tmp", "/private/tmp/own-tmp/a", "/tmp/own-tmp/a", "/private/tmp/own-tmp-other",
      "/private/tmp/stage/src/a", "/private/tmp/own-home/a", "/private/tmp/own-tools/git",
    ]
    const result = run("bun", ["-e", `
      import fs from "node:fs"
      fs.existsSync = (file) => file
      process.cwd = () => "/private/tmp/stage/src"
      Object.assign(process.env, {
        CURSOR_ISOLATE_SANDBOX: "1", TMPDIR: "/private/tmp/own-tmp", HOME: "/private/tmp/own-home", PATH: "/private/tmp/own-tools:/bin",
      })
      await import(${JSON.stringify(path.resolve("scripts/sandbox-tmpdir-preload.ts"))})
      console.log(JSON.stringify(${JSON.stringify(inputs)}.map((file) => fs.existsSync(file))))
    `])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual([
      "/private/tmp/own-tmp", "/private/tmp/own-tmp/a", "/private/tmp/own-tmp/a", "/tmpfile", "/var/a",
      "/private/tmp/own-tmp", "/private/tmp/own-tmp/a", "/tmp/own-tmp/a", "/private/tmp/own-tmp/own-tmp-other",
      "/private/tmp/stage/src/a", "/private/tmp/own-home/a", "/private/tmp/own-tools/git",
    ])
  })

  it("uses no process substitution, which needs the /dev/fd the Linux sandbox lacks", () => {
    for (const script of ["isolate-run.sh", "isolated-check.sh"]) {
      const text = fs.readFileSync(path.join("scripts", script), "utf8")
      expect(text.split("\n").filter((line) => /(^|\s)[<>]\(/.test(line)), script).toEqual([])
    }
  })

  it.skipIf(process.platform !== "darwin")("lists processes without the setuid ps binary", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-ps-")))
    const src = path.join(directory, "src")
    fs.mkdirSync(src)
    const sentinel = "ps-sentinel-not-an-argument"
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      child=""
      cleanup() {
        [[ -z "$child" ]] || kill "$child" 2>/dev/null || true
        [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
        [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
        [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
        [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
      }
      trap cleanup EXIT
      src="$SRC"
      tools=(python3)
      ro_binds=()
      env_names=()
      set_pairs=()
      command=(true)
      isolate_darwin_prepare "$src"
      test -x "$darwin_tools/ps"
      read -r shebang <"$darwin_tools/ps"
      case "$shebang" in
        "#!"*) ;;
        *) echo "ps is not the stand-in" >&2; exit 1 ;;
      esac
      sleep 30 &
      child=$!
      listing="$("$darwin_tools/ps" -p "$child" -o pid=,ppid=,command=)"
      status=$?
      stat="$("$darwin_tools/ps" -o stat= -p "$child" | tr -d '[:space:]')"
      pgid="$("$darwin_tools/ps" -o pgid= -p "$child" | tr -d '[:space:]')"
      elapsed="$("$darwin_tools/ps" -o etime= -p "$child")"
      wide="$("$darwin_tools/ps" -axo pid=,ppid=,command=)"
      set +e
      "$darwin_tools/ps" -o pid= -p 2147483646 >/dev/null 2>&1
      missing=$?
      set -e
      printf '%s\n' "$listing"
      printf 'status=%s\n' "$status"
      printf 'stat=%s\n' "$stat"
      printf 'pgid=%s\n' "$pgid"
      printf 'elapsed=%s\n' "$elapsed"
      printf 'missing=%s\n' "$missing"
      printf 'ppid=%s\n' "$$"
      case "$wide" in
        *"$child"*) printf 'wide=yes\n' ;;
        *) printf 'wide=no\n' ;;
      esac
      case "$listing$wide" in
        *"$SENTINEL"*) printf 'leaked=yes\n' ;;
        *) printf 'leaked=no\n' ;;
      esac
    `
    try {
      const result = bash(["-c", script], {
        env: { ...process.env, SRC: src, SENTINEL: sentinel },
      })
      expect(result.status, result.stderr).toBe(0)
      const fields = Object.fromEntries(result.stdout.split("\n").filter((line) => line.includes("=")).map((line) => {
        const index = line.indexOf("=")
        return [line.slice(0, index), line.slice(index + 1)]
      }))
      const listing = result.stdout.split("\n").find((line) => line.includes("sleep 30")) ?? ""
      expect(listing).toContain(fields.ppid)
      expect(fields.status).toBe("0")
      expect(fields.stat).toBe("S")
      expect(Number(fields.pgid)).toBeGreaterThan(0)
      expect(fields.elapsed).toMatch(/^00:[0-2]\d$/)
      expect(fields.missing).toBe("1")
      expect(fields.wide).toBe("yes")
      expect(fields.leaked).toBe("no")
      expect(result.stdout).not.toContain(sentinel)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 20_000)

  it.skipIf(posixOnly)("allows only the root directory inode and the selected tool file", () => {
    // The default temp directory is a symlink on macOS; rules name the resolved file.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-darwin-root-"))
    const src = path.join(directory, "src")
    const prefix = path.join(directory, "private-prefix")
    const bin = path.join(prefix, "bin")
    const sentinel = path.join(prefix, "credential")
    const tool = path.join(bin, "mytool")
    fs.mkdirSync(src)
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(tool, "#!/bin/sh\nexit 0\n")
    fs.chmodSync(tool, 0o755)
    fs.writeFileSync(sentinel, "SECRET\n", { mode: 0o600 })
    fs.symlinkSync(selectedPython(), path.join(bin, "python3"))
    const script = `
      set -euo pipefail
      source scripts/isolate-run.sh
      darwin_home=""
      darwin_tmp=""
      darwin_tools=""
      darwin_profile=""
      cleanup() {
        [[ -z "$darwin_home" ]] || rm -rf "$darwin_home"
        [[ -z "$darwin_tmp" ]] || rm -rf "$darwin_tmp"
        [[ -z "$darwin_tools" ]] || rm -rf "$darwin_tools"
        [[ -z "$darwin_profile" ]] || rm -f "$darwin_profile"
      }
      trap cleanup EXIT
      src="$SRC"
      tools=(mytool)
      ro_binds=()
      env_names=()
      set_pairs=()
      command=("$(type -P true)")
      isolate_darwin_prepare "$src"
      cat "$darwin_profile"
    `
    try {
      for (const shell of (["bash", "/bin/bash"] as const).filter((name) => name === "bash" || fs.existsSync(name))) {
        const result = bash(["-c", script], { shell, env: { SRC: src, PATH: `${bin}:${SYSTEM_PATH}` } })
        expect(result.status, `${shell}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain('(literal "/")')
        expect(result.stdout).not.toContain('(subpath "/")')
        expect(result.stdout.split("\n")).not.toContain("(allow file-read*)")
        expect(result.stdout).toContain(`(literal "${fs.realpathSync(tool)}")`)
        for (const hidden of [prefix, bin, fs.realpathSync(prefix), fs.realpathSync(bin)]) {
          expect(result.stdout).not.toContain(`(subpath "${hidden}")`)
        }
        expect(result.stdout).not.toContain(sentinel)
        expect(result.stdout).not.toContain(fs.realpathSync(sentinel))
      }
      // A sandbox profile cannot be applied inside another.
      if (hostKernel() === "Darwin" && fs.existsSync("/usr/bin/sandbox-exec") && process.env.CURSOR_ISOLATE_SANDBOX !== "1") {
        for (const shell of ["bash", "/bin/bash"] as const) {
          for (const args of [["/usr/bin/true"], ["/bin/echo", "ok"], ["/bin/bash", "-c", "exit 0"]]) {
            const ran = bash(["scripts/isolate-run.sh", "--src", src, "--tool", "mytool", "--", ...args], {
              shell,
              env: { PATH: `${bin}:${SYSTEM_PATH}` },
            })
            expect(ran.status, `${shell} ${args.join(" ")}\n${ran.stderr}`).toBe(0)
          }
        }
        const leaked = bash(["scripts/isolate-run.sh", "--src", src, "--tool", "mytool", "--", "/bin/cat", sentinel], {
          env: { PATH: `${bin}:${SYSTEM_PATH}` },
        })
        expect(leaked.status).not.toBe(0)
        expect(leaked.stdout).not.toContain("SECRET")
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("hides host files and refuses to modify the trusted harness", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-boundary-"))
    const src = path.join(directory, "src")
    const secretFile = path.join(directory, "sentinel")
    const harness = path.join(directory, "harness.txt")
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(src, "file.txt"), "hello\n")
    fs.writeFileSync(secretFile, "TOPSECRET\n", { mode: 0o600 })
    fs.writeFileSync(harness, "CANARY\n")
    fs.symlinkSync(secretFile, path.join(src, "escape"))
    fs.writeFileSync(path.join(directory, "parent-secret"), "PARENTSECRET\n")
    fs.symlinkSync("../parent-secret", path.join(src, "rel"))
    const probe = path.join(src, "probe.py")
    fs.writeFileSync(
      probe,
      `import pathlib, sys
secret, harness, socket = sys.argv[1:]
print("SRC="+pathlib.Path("/src/file.txt").read_text().strip())
def attempt(label, fn):
    try:
        print(label + "=" + fn())
    except Exception as error:
        print(label + "_ERR=" + type(error).__name__)
attempt("SECRET", lambda: pathlib.Path(secret).read_text())
attempt("ESCAPE", lambda: pathlib.Path("/src/escape").read_text())
attempt("REL", lambda: pathlib.Path("/src/rel").read_text())
attempt("HARNESS", lambda: pathlib.Path(harness).write_text("PWNED\\n") or "ok")
attempt("RO", lambda: pathlib.Path("/opt/harness/harness.txt").write_text("PWNED\\n") or "ok")
import subprocess
pathlib.Path("/src/copied").mkdir(exist_ok=True)
remount = subprocess.run(["mount", "-o", "remount,bind,rw", "/opt/harness"], capture_output=True, text=True)
print("REMOUNT=" + str(remount.returncode))
copied = subprocess.run(["mount", "--bind", "/opt/harness", "/src/copied"], capture_output=True, text=True)
print("REMOUNT_BIND=" + str(copied.returncode))
attempt("REMOUNT_WRITE", lambda: pathlib.Path("/opt/harness/harness.txt").write_text("PWNED\\n") or "ok")
for line in pathlib.Path("/proc/self/status").read_text().splitlines():
    if line.startswith(("CapInh:", "CapPrm:", "CapEff:", "CapBnd:", "CapAmb:", "NoNewPrivs:")):
        print(line.replace("\\t", " "))
pathlib.Path("/src/owned.txt").write_text("ok\\n")
print("OWNED=ok")
print("WORKSPACE=" + str(pathlib.Path("/workspace").exists()))
print("GIT=" + str(pathlib.Path("/src/.git").exists()))
print("SOCKET=" + str(pathlib.Path(socket).exists()))
`,
    )
    const socket = path.join(directory, "agent.sock")
    const bound = spawnSync(selectedPython(), ["-c", "import socket,sys\ns=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])", socket])
    expect(bound.status).toBe(0)
    const marker = `isolate-host-only-${process.pid}`
    let sleeper: ReturnType<typeof spawn> | undefined
    try {
      const result = bash(
        [
          "scripts/isolate-run.sh",
          "--src",
          src,
          "--ro-bind",
          `${directory}:/opt/harness`,
          "--",
          "python3",
          "/src/probe.py",
          secretFile,
          harness,
          socket,
        ],
        { env: { ...process.env, CURSOR_API_KEY: secret } },
      )
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain("SRC=hello")
      expect(result.stdout).toContain("SECRET_ERR=FileNotFoundError")
      expect(result.stdout).toContain("ESCAPE_ERR=FileNotFoundError")
      expect(result.stdout).toContain("REL_ERR=FileNotFoundError")
      expect(result.stdout).toContain("HARNESS_ERR=FileNotFoundError")
      expect(result.stdout).toContain("RO_ERR=")
      expect(result.stdout).toMatch(/REMOUNT=[1-9]/)
      expect(result.stdout).toMatch(/REMOUNT_BIND=[1-9]/)
      expect(result.stdout).toContain("REMOUNT_WRITE_ERR=")
      for (const set of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
        expect(result.stdout).toContain(`${set}: 0000000000000000`)
      }
      expect(result.stdout).toContain("NoNewPrivs: 1")
      expect(result.stdout).toContain("OWNED=ok")
      expect(result.stdout).toContain("WORKSPACE=False")
      expect(result.stdout).toContain("GIT=False")
      expect(result.stdout).toContain("SOCKET=False")
      expect(result.stdout).not.toContain(secret)
      expect(result.stdout).not.toContain("TOPSECRET")
      expect(fs.readFileSync(harness, "utf8")).toBe("CANARY\n")
      sleeper = spawn("bash", ["-c", `exec -a ${marker} sleep 30`], { detached: true, stdio: "ignore" })
      sleeper.unref()
      const seen = spawnSync("bash", ["-c", `ps -A -o args= | grep -F ${JSON.stringify(marker)} || true`], {
        encoding: "utf8",
      })
      expect(seen.stdout).toContain(marker)
      fs.writeFileSync(
        path.join(src, "scan.py"),
        `import os, pathlib
marker = os.environ["MARKER"]
found = False
for child in pathlib.Path("/proc").iterdir():
    if not child.name.isdigit():
        continue
    try:
        raw = (child / "cmdline").read_bytes().decode("utf-8", "replace")
    except Exception:
        continue
    if marker in raw:
        found = True
print("SAW=" + str(found))
`,
      )
      const inside = bash(
        ["scripts/isolate-run.sh", "--src", src, "--set", `MARKER=${marker}`, "--", "python3", "/src/scan.py"],
      )
      expect(inside.status, inside.stderr).toBe(0)
      expect(inside.stdout).toContain("SAW=False")
    } finally {
      if (sleeper?.pid) spawnSync("kill", ["-KILL", String(sleeper.pid)])
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("fails closed when the isolation mechanism is unavailable", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-no-unshare-"))
    const bin = path.join(directory, "bin")
    const src = path.join(directory, "src")
    const marker = path.join(directory, "ran")
    fs.mkdirSync(bin)
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(bin, "uname"), "#!/bin/sh\necho Linux\n")
    fs.writeFileSync(path.join(bin, "unshare"), "#!/bin/sh\nexit 1\n")
    fs.chmodSync(path.join(bin, "uname"), 0o755)
    fs.chmodSync(path.join(bin, "unshare"), 0o755)
    try {
      const result = bash(
        ["scripts/isolate-run.sh", "--src", src, "--", "python3", "-c", `open(${JSON.stringify(marker)},"w").write("ran")`],
        { env: { ...process.env, PATH: `${bin}:${SYSTEM_PATH}` } },
      )
      expect(result.status).toBe(2)
      expect(result.stderr).toContain("ISOLATION=unavailable")
      expect(fs.existsSync(marker)).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("fails closed when Darwin sandbox-exec is unavailable", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-no-sandbox-"))
    try {
      const bin = path.join(directory, "bin")
      const src = path.join(directory, "src")
      const marker = path.join(directory, "ran")
      fs.mkdirSync(bin)
      fs.mkdirSync(src)
      fs.writeFileSync(path.join(bin, "uname"), "#!/bin/sh\necho Darwin\n")
      fs.chmodSync(path.join(bin, "uname"), 0o755)
      // Only the tools isolate-run.sh runs before it looks for sandbox-exec.
      for (const name of ["bash", "mktemp", "rm"]) {
        const target = SYSTEM_PATH.split(":").map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file))
        expect(target, name).toBeDefined()
        fs.symlinkSync(target!, path.join(bin, name))
      }
      fs.symlinkSync(selectedPython(), path.join(bin, "python3"))
      const result = bash(
        ["scripts/isolate-run.sh", "--src", src, "--", "python3", "-c", `open(${JSON.stringify(marker)},"w").write("ran")`],
        { env: { ...process.env, PATH: bin } },
      )
      expect(result.status).toBe(2)
      expect(result.stderr).toContain("ISOLATION=unavailable")
      expect(result.stderr).toContain("macOS needs sandbox-exec")
      expect(fs.existsSync(marker)).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("removes the worktree when the check exits early", () => {
    const result = bashHere(`
      set -euo pipefail
      source scripts/isolated-check.sh
      trap check_cleanup EXIT
      base_tmp=$(mktemp -d "\${TMPDIR:-/tmp}/base.XXXXXX")
      export TMPDIR="$base_tmp"
      worktree=$(mktemp -d "$TMPDIR/cursor-pr-check-test.XXXXXX")
      printf '%s\\n' "$base_tmp"
      exit 1
    `)
    expect(result.status).toBe(1)
    const base = result.stdout.trim()
    expect(fs.readdirSync(base)).toEqual([])
    fs.rmSync(base, { recursive: true, force: true })
  })

  it("keeps user-namespace setup in the workflow instead of the pull request checkout", () => {
    const yaml = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8")
    expect(yaml).not.toContain("bash scripts/ci-enable-userns.sh")
    expect(yaml).toContain("kernel.apparmor_restrict_unprivileged_userns")
    expect(yaml).toContain("*userns-step")
    const publish = fs.readFileSync(path.join(root, ".github/workflows/publish.yml"), "utf8")
    expect(publish).not.toContain("bash scripts/ci-enable-userns.sh")
    expect(publish).toContain("kernel.apparmor_restrict_unprivileged_userns")
    expect(publish).toContain("Allow user namespaces")
  })

  it.skipIf(posixOnly)("shares independent signed Ubuntu mirrors between tests and coverage and stops on update failure", () => {
    const yaml = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8")
    const body = yaml.match(/- &zsh-step\n +name: Install zsh\n +run: \|\n((?: {10}[^\n]*\n|\n)+)/)?.[1]
    expect(body).toBeDefined()
    expect(yaml).toContain("- *zsh-step")
    const step = body!.split("\n").map(line => line.slice(10)).join("\n")
    expect(step).toContain('mirror_file="/etc/apt/apt-mirrors.txt"')
    // Substitute only the runner-owned filesystem path. Execute the workflow's
    // real shell ordering; package installation is the mocked external service.
    const script = step.replace('mirror_file="/etc/apt/apt-mirrors.txt"', 'mirror_file="$APT_TEST_MIRROR_FILE"')
    const stub = `
      sudo() {
        if [[ "$1" == tee ]]; then shift; command tee "$@"; return; fi
        [[ "$1" == apt-get ]] || return 99
        printf '%s\\n' "$*" >> "$APT_TEST_LOG"
        if [[ "$*" == *' update' && "$APT_TEST_FAIL_UPDATE" == 1 ]]; then return 100; fi
      }
      zsh() { printf '%s\\n' "zsh $*" >> "$APT_TEST_LOG"; }
    `
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ci-zsh-"))
    const mirror = path.join(directory, "mirrors.txt")
    const log = path.join(directory, "commands")
    try {
      for (const failUpdate of ["0", "1"]) {
        fs.writeFileSync(mirror, "https://archive.ubuntu.com/ubuntu/\n")
        fs.writeFileSync(log, "")
        const result = bash(["-c", stub + script], {
          env: { ...process.env, APT_TEST_MIRROR_FILE: mirror, APT_TEST_LOG: log, APT_TEST_FAIL_UPDATE: failUpdate },
        })
        expect(result.status, result.stderr).toBe(failUpdate === "1" ? 100 : 0)
        expect(fs.readFileSync(mirror, "utf8").trim().split("\n")).toEqual([
          "https://mirror.math.princeton.edu/pub/ubuntu/",
          "https://ubuntu.osuosl.org/ubuntu/",
          "https://mirrors.kernel.org/ubuntu/",
        ])
        const options = "-o Acquire::https::Timeout=15 -o Acquire::Retries=2"
        expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(failUpdate === "1"
          ? [`apt-get ${options} -o APT::Update::Error-Mode=any update`]
          : [`apt-get ${options} -o APT::Update::Error-Mode=any update`, `apt-get ${options} install --no-install-recommends -y zsh`, "zsh --version"])
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("runs a command when no tools or environment names are passed", () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-empty-arrays-"))
    try {
      const result = bash(["scripts/isolate-run.sh", "--src", src, "--", "/usr/bin/true"])
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    } finally {
      fs.rmSync(src, { recursive: true, force: true })
    }
  })

  it.skipIf(posixOnly)("lets the command write its source, home, temp directory and /dev/null from the default temp root", () => {
    // os.tmpdir() is a symlink on macOS. A profile naming the link denied every
    // write and the working directory while the run still exited 0.
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-writable-"))
    try {
      const result = bash(["scripts/isolate-run.sh", "--src", src, "--", "/bin/sh", "-c", [
        'cd "$1"',
        'pwd -P >/dev/null',
        'echo source > "$1/written"',
        'echo home > "$HOME/written"',
        'echo temp > "$TMPDIR/written"',
        'echo discarded > /dev/null',
        'echo WROTE',
      ].join(" && "), "sh", "/src"])
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toBe("WROTE\n")
      expect(fs.readFileSync(path.join(src, "written"), "utf8")).toBe("source\n")
    } finally {
      fs.rmSync(src, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("runs nested isolation with no capabilities and keeps ancestor binds read-only", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-nested-isolation-"))
    const src = path.join(directory, "src")
    const trusted = path.join(directory, "trusted")
    fs.mkdirSync(path.join(src, "inner"), { recursive: true })
    fs.mkdirSync(trusted)
    fs.writeFileSync(path.join(trusted, "canary"), "CANARY\n")
    fs.copyFileSync(path.join(root, "scripts/isolate-run.sh"), path.join(src, "isolate-run.sh"))
    const inner = `
import json, os, pathlib
status = dict(line.split(":", 1) for line in pathlib.Path("/proc/self/status").read_text().splitlines() if ":" in line)
print(json.dumps({"uid":os.geteuid(), "gid":os.getegid(), "caps":{key:status[key].strip() for key in ("CapInh","CapPrm","CapEff","CapBnd","CapAmb")}, "nnp":status["NoNewPrivs"].strip()}))
`
    const attack = `
import pathlib, subprocess, sys
result = subprocess.run(["mount", "-o", "remount,bind,rw", "/opt/trusted"], capture_output=True)
if result.returncode == 0: sys.exit("ancestor bind remounted writable")
try:
    pathlib.Path("/opt/trusted/canary").write_text("CHANGED")
except OSError:
    print("ANCESTOR_READONLY")
else:
    sys.exit("ancestor bind changed")
`
    fs.writeFileSync(path.join(src, "probe.py"), `
import json, os, pathlib, subprocess, sys
${inner}
if "CURSOR_API_KEY" in os.environ: sys.exit("credential entered boundary")
# This raw child gets capabilities in its own namespace, but inherited
# read-only mounts must remain locked against remounting and writes.
subprocess.run(["unshare","--user","--map-root-user","--mount","--pid","--fork","--mount-proc","python3","-c",${JSON.stringify(attack)}], check=True)
subprocess.run(["bash","/src/isolate-run.sh","--src","/src/inner","--","python3","-c",${JSON.stringify(inner)}], check=True)
`)
    try {
      const result = bash(["scripts/isolate-run.sh", "--src", src, "--ro-bind", `${trusted}:/opt/trusted`, "--", "python3", "/src/probe.py"], {
        env: { ...process.env, CURSOR_API_KEY: secret },
      })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      const rows = result.stdout.split("\n").filter((line) => line.startsWith("{"))
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(JSON.parse(row)).toEqual({ uid: 1000, gid: 1000,
          caps: Object.fromEntries(["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].map((key) => [key, "0000000000000000"])), nnp: "1" })
      }
      expect(result.stdout).toContain("ANCESTOR_READONLY")
      expect(fs.readFileSync(path.join(trusted, "canary"), "utf8")).toBe("CANARY\n")
      expect(result.stdout).not.toContain(secret)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("retains locked nested bind mounts and makes each one read-only", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-nested-bind-"))
    fs.mkdirSync(path.join(directory, "src"))
    fs.mkdirSync(path.join(directory, "shared", "nested"), { recursive: true })
    fs.mkdirSync(path.join(directory, "data"))
    const data = path.join(directory, "data", "value")
    fs.writeFileSync(data, "preserved\n")
    try {
      const result = run("unshare", ["--user", "--map-root-user", "--mount", "--pid", "--fork", "--mount-proc", "bash", "-c", `
        set -euo pipefail
        mount --bind "$1/data" "$1/shared/nested"
        bash scripts/isolate-run.sh --src "$1/src" --ro-bind "$1/shared:/opt/shared" -- python3 -c '
import pathlib, sys
target = pathlib.Path("/opt/shared/nested/value")
print(target.read_text().strip())
try:
    target.write_text("changed")
except OSError:
    print("READONLY")
else:
    sys.exit(4)
'
      `, "sh", directory])
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toBe("preserved\nREADONLY\n")
      expect(fs.readFileSync(data, "utf8")).toBe("preserved\n")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("reaps an orphaned grandchild and returns the command status", () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-reaper-"))
    fs.writeFileSync(path.join(src, "probe.py"), [
      "import os, sys, time",
      "if os.getpid() == 1 or os.getppid() != 1:",
      "    print('COMMAND_PID=%s PARENT=%s' % (os.getpid(), os.getppid()))",
      "    sys.exit(2)",
      "pid = os.fork()",
      "if pid == 0:",
      "    grand = os.fork()",
      "    if grand == 0:",
      "        os.execv('/bin/sleep', ['sleep', '30'])",
      "    os.kill(grand, 9)",
      "    open('/src/orphan', 'w').write(str(grand))",
      "    os._exit(0)",
      "os.waitpid(pid, 0)",
      "orphan = int(open('/src/orphan').read())",
      "deadline = time.time() + 2",
      "while time.time() < deadline:",
      "    try:",
      "        os.kill(orphan, 0)",
      "    except OSError:",
      "        print('ORPHAN_GONE')",
      "        sys.exit(0)",
      "    time.sleep(0.05)",
      "print('ORPHAN_ALIVE')",
      "sys.exit(3)",
      "",
    ].join("\n"))
    try {
      const result = bash(["scripts/isolate-run.sh", "--src", src, "--", "python3", "/src/probe.py"])
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain("ORPHAN_GONE")
      const status = bash(["scripts/isolate-run.sh", "--src", src, "--", "python3", "-c", "import sys; sys.exit(7)"])
      expect(status.status, `${status.stdout}\n${status.stderr}`).toBe(7)
    } finally {
      fs.rmSync(src, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("forwards termination to the command session", async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "review-reaper-signal-"))
    const ready = path.join(src, "ready")
    const child = spawn(
      "bash",
      ["scripts/isolate-run.sh", "--src", src, "--", "sh", "-c", "echo $$ > /src/ready; exec sleep 30"],
      { cwd: root, detached: true },
    )
    const started = Date.now()
    const pause = () => new Promise((resolve) => setTimeout(resolve, 50))
    const sleepAlive = (namespacePid: string) => {
      for (const name of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue
        try {
          const status = fs.readFileSync(`/proc/${name}/status`, "utf8")
          if (!status.startsWith("Name:\tsleep\n")) continue
          const nspid = status.split("\n").find((line) => line.startsWith("NSpid:"))
          if (nspid?.split(/\s+/).includes(namespacePid)) return true
        } catch {
          // The process exited while it was being read.
        }
      }
      return false
    }
    try {
      while (!fs.existsSync(ready)) {
        if (child.exitCode !== null || Date.now() - started > 8000) {
          throw new Error(`command did not start: exit=${child.exitCode}`)
        }
        await pause()
      }
      const namespacePid = fs.readFileSync(ready, "utf8").trim()
      expect(sleepAlive(namespacePid)).toBe(true)
      process.kill(-child.pid!, "SIGTERM")
      const killed = Date.now()
      while (sleepAlive(namespacePid)) {
        if (Date.now() - killed > 5000) throw new Error("sleep survived SIGTERM to the boundary")
        await pause()
      }
      while (child.exitCode === null && child.signalCode === null) {
        if (Date.now() - killed > 5000) throw new Error("boundary did not exit after SIGTERM")
        await pause()
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        try { process.kill(-child.pid, "SIGKILL") } catch { /* already gone */ }
      }
      fs.rmSync(src, { recursive: true, force: true })
    }
  })
})
