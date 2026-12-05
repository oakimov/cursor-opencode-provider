import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/lib/context-window.py")

// Static probe. Paths arrive as argv, not as a shell command.
const PLANTED_BUN_PROBE = `
import importlib.util, os, sys
from pathlib import Path

script, home = sys.argv[1], sys.argv[2]
os.environ["PATH"] = "/usr/bin:/bin"
os.environ["BUN"] = ""
os.environ["HOME"] = home
spec = importlib.util.spec_from_file_location("context_window_probe", script)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
planted = Path("/opt/tools/bun")

def is_file(self):
    return self == planted

def access(target, mode):
    return Path(target) == planted

Path.is_file = is_file
os.access = access
found = module.resolve_bun()
if found != "bun":
    raise SystemExit("resolved a filesystem bun while PATH and the home candidates were empty")
print("not-planted")
`

function windowFor(model: string, cache?: string) {
  const args = [script, model]
  if (cache !== undefined) args.push(cache)
  return spawnSync("python3", args, {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  })
}

test("the compact turn uses that model's limit, not another model's checkpoint", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-window-"))
  try {
    const debug = [
      "outbound Run: model=composer-2.5 opencodeModel=composer-2.5",
      "checkpoint: stored 1B for conversationId=abc context=23061/200000 categories=rules=1",
      "outbound Run: model=gpt-5.6-luna opencodeModel=gpt-5.6-luna",
      "checkpoint: stored 1B for conversationId=other context=100/272000 categories=rules=1",
    ].join("\n")
    fs.writeFileSync(path.join(dir, "provider-debug.log"), debug)
    const cache = path.join(dir, "cursor-models.json")
    fs.writeFileSync(cache, JSON.stringify({
      fetchedAt: 1,
      models: [
        { id: "default", variants: [], maxContext: 300000 },
        { id: "composer-2.5", variants: [], maxContext: 200000 },
        {
          id: "claude-opus-4-8",
          maxContext: 200000,
          maxContextForMaxMode: 1000000,
          variants: [
            {
              key: "base",
              displayName: "Opus",
              parameterValues: [],
              isDefaultNonMax: true,
              isDefaultMax: false,
            },
            {
              key: "max",
              displayName: "Opus 1M",
              parameterValues: [{ id: "context", value: "1m" }],
              isDefaultNonMax: false,
              isDefaultMax: true,
            },
          ],
        },
      ],
    }))
    const auto = windowFor("cursor/default", cache)
    expect(auto.status, auto.stderr).toBe(0)
    expect(auto.stdout.trim()).toBe("300000")
    const composer = windowFor("cursor/composer-2.5#fast", cache)
    expect(composer.status, composer.stderr).toBe(0)
    expect(composer.stdout.trim()).toBe("200000")
    const uncached = windowFor("cursor/default", path.join(dir, "missing-cache.json"))
    expect(uncached.status, uncached.stderr).toBe(0)
    expect(uncached.stdout.trim()).toBe("256000")

    const evalScript = fs.readFileSync(path.join(root, "scripts/compaction-eval.sh"), "utf8")
    const live = fs.readFileSync(path.join(root, "scripts/live-compaction.sh"), "utf8")
    expect(evalScript).toContain('context_window "$MODEL"')
    expect(live).toContain('context_window "$model"')
    expect(evalScript).not.toContain("context_window \"$debug_file\"")
    expect(live).not.toContain("context_window \"$debug_file\"")
    expect(live).not.toContain("print(window or 200000)")

    const long = windowFor("cursor/claude-opus-4-8-1m", cache)
    expect(long.status, long.stderr).toBe(0)
    expect(long.stdout.trim()).toBe("1000000")
    const base = windowFor("cursor/claude-opus-4-8", cache)
    expect(base.status, base.stderr).toBe(0)
    expect(base.stdout.trim()).toBe("200000")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("context-window still finds bun when PATH dropped the directory shared with opencode", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-window-path-"))
  try {
    const cache = path.join(dir, "cursor-models.json")
    fs.writeFileSync(cache, JSON.stringify({
      fetchedAt: 1,
      models: [{ id: "default", variants: [], maxContext: 300000 }],
    }))
    // Same shape as compaction harness tests: no bun on PATH.
    const result = spawnSync("python3", [script, "cursor/default", cache], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: "/usr/bin:/bin",
        BUN: "",
        PYTHONDONTWRITEBYTECODE: "1",
      },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe("300000")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a planted /opt/tools/bun is not run when bun is absent from PATH", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "context-window-home-"))
  try {
    const result = spawnSync("python3", ["-c", PLANTED_BUN_PROBE, script, home], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", BUN: "", HOME: home, PYTHONDONTWRITEBYTECODE: "1" },
    })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(result.stdout.trim()).toBe("not-planted")
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("the harness layout loads this checkout's catalog, including a generated long-context id", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-window-harness-"))
  const harness = path.join(dir, "opt", "harness")
  try {
    fs.mkdirSync(path.join(harness, "scripts", "lib"), { recursive: true })
    fs.cpSync(path.join(root, "src"), path.join(harness, "src"), { recursive: true })
    fs.symlinkSync(
      path.join(root, "node_modules"),
      path.join(harness, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    )
    for (const name of ["context-window.py", "model-context-limit.ts"]) {
      fs.copyFileSync(
        path.join(root, "scripts", "lib", name),
        path.join(harness, "scripts", "lib", name),
      )
    }
    const cache = path.join(dir, "cursor-models.json")
    fs.writeFileSync(cache, JSON.stringify({
      fetchedAt: 1,
      models: [{
        id: "claude-opus-4-8",
        maxContext: 200000,
        maxContextForMaxMode: 1000000,
        variants: [
          {
            key: "base",
            displayName: "Opus",
            parameterValues: [],
            isDefaultNonMax: true,
            isDefaultMax: false,
          },
          {
            key: "max",
            displayName: "Opus 1M",
            parameterValues: [{ id: "context", value: "1m" }],
            isDefaultNonMax: false,
            isDefaultMax: true,
          },
        ],
      }],
    }))
    const script = path.join(harness, "scripts", "lib", "context-window.py")
    const long = spawnSync("python3", [script, "cursor/claude-opus-4-8-1m", cache], {
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    })
    expect(long.status, long.stderr).toBe(0)
    expect(long.stdout.trim()).toBe("1000000")
    const missing = spawnSync("python3", [script, "cursor/default", path.join(dir, "missing.json")], {
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    })
    expect(missing.status, missing.stderr).toBe(0)
    expect(missing.stdout.trim()).toBe("256000")

    const helper = fs.readFileSync(path.join(root, "scripts/lib/model-context-limit.ts"), "utf8")
    expect(helper).toContain("modelsToConfig")
    expect(helper).not.toContain('from "/src/')
    const isolated = fs.readFileSync(path.join(root, "scripts/isolated-check.sh"), "utf8")
    const compaction = isolated.slice(isolated.indexOf("check_run_live_compaction()"))
    const live = isolated.slice(isolated.indexOf("check_run_live()"), isolated.indexOf("check_run_live_compaction()"))
    expect(compaction).toContain('--ro-bind "$ROOT/src:/opt/harness/src"')
    expect(compaction).toContain('--ro-bind "$ROOT/node_modules:/opt/harness/node_modules"')
    expect(live).not.toContain('--ro-bind "$ROOT/src:/opt/harness/src"')
    expect(live).not.toContain('--ro-bind "$ROOT/node_modules:/opt/harness/node_modules"')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
