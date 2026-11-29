import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/lib/context-window.py")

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
