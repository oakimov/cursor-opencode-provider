import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  cursorTeamCacheDir,
  ensureOpencodeProjectDir,
  getHostCacheDirOverride,
  hostPlanFilePath,
  hostPlansDir,
  opencode2PlanDir,
  setNativePlansDir,
  opencodeGlobalCacheDir,
  opencodeGlobalConfigDir,
  opencodeGlobalDataDir,
  opencodeProjectDir,
  resolveHostCacheDir,
  setHostCacheDirOverride,
  slugifyWorkspacePath,
} from "../src/context/paths.js"

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalXdgCache = process.env.XDG_CACHE_HOME
const originalXdgData = process.env.XDG_DATA_HOME
const originalXdgConfig = process.env.XDG_CONFIG_HOME

afterEach(() => {
  setHostCacheDirOverride(undefined)
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalXdgCache === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalXdgCache
  if (originalXdgData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = originalXdgData
  if (originalXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = originalXdgConfig
})

describe("opencodeGlobalCacheDir", () => {
  it("defaults to $HOME/.cache/opencode", () => {
    process.env.HOME = "/tmp/fake-home"
    delete process.env.XDG_CACHE_HOME
    delete process.env.XDG_CONFIG_HOME
    expect(opencodeGlobalCacheDir()).toBe(path.join("/tmp/fake-home", ".cache", "opencode"))
  })

  it("uses $XDG_CACHE_HOME/opencode when set", () => {
    process.env.HOME = "/tmp/fake-home"
    process.env.XDG_CACHE_HOME = "/tmp/xdg-cache"
    process.env.XDG_CONFIG_HOME = "/tmp/xdg-config-empty"
    expect(opencodeGlobalCacheDir()).toBe(path.join("/tmp/xdg-cache", "opencode"))
  })

  it("falls back to USERPROFILE when HOME is unset", () => {
    delete process.env.HOME
    process.env.USERPROFILE = "/tmp/win-home"
    delete process.env.XDG_CACHE_HOME
    delete process.env.XDG_CONFIG_HOME
    expect(opencodeGlobalCacheDir()).toBe(path.join("/tmp/win-home", ".cache", "opencode"))
  })

  it("honors setHostCacheDirOverride over XDG heuristics", () => {
    process.env.HOME = "/tmp/fake-home"
    delete process.env.XDG_CACHE_HOME
    setHostCacheDirOverride("/tmp/host-path-cache")
    const expected = path.resolve("/tmp/host-path-cache")
    expect(opencodeGlobalCacheDir()).toBe(expected)
    expect(getHostCacheDirOverride()).toBe(expected)
  })
})

describe("resolveHostCacheDir", () => {
  it("uses the native OpenCode XDG cache root", () => {
    expect(resolveHostCacheDir({ HOME: "/tmp/fake-home", XDG_CACHE_HOME: "/tmp/xdg-cache" }))
      .toBe(path.join("/tmp/xdg-cache", "opencode"))
  })

  it("falls back to HOME when XDG_CACHE_HOME is absent", () => {
    expect(resolveHostCacheDir({ HOME: "/tmp/fake-home" }))
      .toBe(path.join("/tmp/fake-home", ".cache", "opencode"))
  })

  it("adopts an optional bridge cache without knowing its host", () => {
    const key = Symbol.for("opencode.host.path-bridge")
    const previous = (globalThis as Record<PropertyKey, unknown>)[key]
    ;(globalThis as Record<PropertyKey, unknown>)[key] = {
      projectConfigDirs: () => [],
      globalConfigDirs: () => [],
      globalCacheDir: () => "/tmp/bridge-cache",
    }
    try {
      expect(resolveHostCacheDir({ HOME: "/tmp/fake-home" })).toBe(path.resolve("/tmp/bridge-cache"))
    } finally {
      if (previous === undefined) delete (globalThis as Record<PropertyKey, unknown>)[key]
      else (globalThis as Record<PropertyKey, unknown>)[key] = previous
    }
  })
})

describe("hostPlansDir", () => {
  beforeEach(() => setNativePlansDir(undefined))
  afterEach(() => setNativePlansDir(undefined))

  it("uses OpenCode 2.0's Plan directory once its entrypoint selects it", () => {
    const env = { HOME: "/tmp/fake-home", XDG_DATA_HOME: "/tmp/xdg-data" }
    expect(hostPlansDir(undefined, env)).toBe(path.join("/tmp/xdg-data", "opencode", "plans"))
    expect(opencode2PlanDir({ OPENCODE_TEST_HOME: "/tmp/oc-home" })).toBe(path.join("/tmp/oc-home", ".opencode", "plan"))
    setNativePlansDir(opencode2PlanDir({ OPENCODE_TEST_HOME: "/tmp/oc-home" }))
    expect(hostPlansDir(undefined, env)).toBe(path.resolve("/tmp/oc-home", ".opencode", "plan"))
  })

  it("lets an installed bridge own host paths", () => {
    const key = Symbol.for("opencode.host.path-bridge")
    const previous = (globalThis as Record<PropertyKey, unknown>)[key]
    setNativePlansDir("/tmp/oc-home/.opencode/plan")
    ;(globalThis as Record<PropertyKey, unknown>)[key] = {
      projectConfigDirs: () => [],
      globalConfigDirs: () => [],
      globalDataDir: () => "/tmp/bridge-data",
    }
    try {
      expect(hostPlansDir()).toBe(path.resolve("/tmp/bridge-data", "plans"))
    } finally {
      if (previous === undefined) delete (globalThis as Record<PropertyKey, unknown>)[key]
      else (globalThis as Record<PropertyKey, unknown>)[key] = previous
    }
  })
})

describe("hostPlanFilePath", () => {
  const key = Symbol.for("opencode.host.path-bridge")
  const input = { worktree: "/repo", vcs: true, created: 17, slug: "calm-wizard" }

  it("follows OpenCode's Session.plan location without a bridge", () => {
    const env = { HOME: "/tmp/fake-home", XDG_DATA_HOME: "/tmp/xdg-data" }
    expect(hostPlanFilePath(input, env)).toBe(path.resolve("/repo", ".opencode", "plans", "17-calm-wizard.md"))
    expect(hostPlanFilePath({ ...input, vcs: false }, env))
      .toBe(path.join("/tmp/xdg-data", "opencode", "plans", "17-calm-wizard.md"))
    expect(hostPlanFilePath({ ...input, slug: "../x" }, env)).toBeUndefined()
    expect(hostPlanFilePath({ ...input, created: 0 }, env)).toBeUndefined()
  })

  it("defers to an installed bridge, which may define no plan file", () => {
    const previous = (globalThis as Record<PropertyKey, unknown>)[key]
    try {
      ;(globalThis as Record<PropertyKey, unknown>)[key] = { projectConfigDirs: () => [], globalConfigDirs: () => [] }
      expect(hostPlanFilePath(input)).toBeUndefined()
      ;(globalThis as Record<PropertyKey, unknown>)[key] = {
        projectConfigDirs: () => [],
        globalConfigDirs: () => [],
        planFile: () => "/bridge/plans/p.md",
      }
      expect(hostPlanFilePath(input)).toBe(path.resolve("/bridge/plans/p.md"))
    } finally {
      if (previous === undefined) delete (globalThis as Record<PropertyKey, unknown>)[key]
      else (globalThis as Record<PropertyKey, unknown>)[key] = previous
    }
  })
})

describe("opencodeGlobalConfigDir", () => {
  it("defaults to $HOME/.config/opencode", () => {
    process.env.HOME = "/tmp/fake-home"
    delete process.env.XDG_CONFIG_HOME
    expect(opencodeGlobalConfigDir()).toBe(path.join("/tmp/fake-home", ".config", "opencode"))
  })

  it("uses $XDG_CONFIG_HOME/opencode when set, as OpenCode does", () => {
    process.env.HOME = "/tmp/fake-home"
    process.env.XDG_CONFIG_HOME = "/tmp/xdg-config"
    expect(opencodeGlobalConfigDir()).toBe(path.join("/tmp/xdg-config", "opencode"))
  })

  it("ignores an empty XDG_CONFIG_HOME", () => {
    expect(opencodeGlobalConfigDir({ HOME: "/tmp/fake-home", XDG_CONFIG_HOME: "" }))
      .toBe(path.join("/tmp/fake-home", ".config", "opencode"))
  })
})

describe("opencodeGlobalDataDir", () => {
  it("defaults to $HOME/.local/share/opencode", () => {
    process.env.HOME = "/tmp/fake-home"
    delete process.env.XDG_DATA_HOME
    expect(opencodeGlobalDataDir()).toBe(path.join("/tmp/fake-home", ".local", "share", "opencode"))
  })

  it("uses $XDG_DATA_HOME/opencode when set", () => {
    process.env.HOME = "/tmp/fake-home"
    process.env.XDG_DATA_HOME = "/tmp/xdg-data"
    expect(opencodeGlobalDataDir()).toBe(path.join("/tmp/xdg-data", "opencode"))
  })
})

describe("opencodeProjectDir", () => {
  // A local workspace's drive is part of its cache key. Pin it independently of the checkout drive.
  const [drive, prefix] = process.platform === "win32" ? ["C:", "C-"] : ["", ""]
  const workspacePath = `${drive}/Users/a/b`
  const projectSlug = `${prefix}Users-a-b`

  it("slugifies workspace paths like Cursor", () => {
    expect(slugifyWorkspacePath(workspacePath)).toBe(projectSlug)
    expect(slugifyWorkspacePath(`${drive}/tmp/foo_bar/baz`)).toBe(`${prefix}tmp-foo-bar-baz`)
    expect(slugifyWorkspacePath(`${drive}/Users/foo_bar//baz--qux`)).toBe(`${prefix}Users-foo-bar-baz-qux`)
  })

  it("collapses long separator runs without backtracking", () => {
    expect(slugifyWorkspacePath(`${drive}/${"-".repeat(50_000)}`)).toBe(drive ? "C" : "")
  })

  it("lives under ~/.cache/opencode/projects/<slug>", () => {
    process.env.HOME = "/tmp/fake-home"
    delete process.env.XDG_CACHE_HOME
    delete process.env.XDG_CONFIG_HOME
    expect(opencodeProjectDir(workspacePath)).toBe(
      path.join("/tmp/fake-home", ".cache", "opencode", "projects", projectSlug),
    )
  })

  it("honors $XDG_CACHE_HOME for project metadata", () => {
    process.env.HOME = "/tmp/fake-home"
    process.env.XDG_CACHE_HOME = "/tmp/xdg-cache"
    process.env.XDG_CONFIG_HOME = "/tmp/xdg-config-empty"
    expect(opencodeProjectDir(workspacePath)).toBe(
      path.join("/tmp/xdg-cache", "opencode", "projects", projectSlug),
    )
  })

  it("shortens long project dirs with a hash suffix", () => {
    process.env.HOME = "/tmp/fake-home"
    delete process.env.XDG_CACHE_HOME
    delete process.env.XDG_CONFIG_HOME
    const longRoot = `/Users/${"x".repeat(120)}/project`
    const dir = opencodeProjectDir(longRoot)
    expect(dir.length).toBeLessThanOrEqual(92)
    expect(dir).toMatch(/-[0-9a-f]{7}$/)
    expect(dir.startsWith(path.join("/tmp/fake-home", ".cache", "opencode", "projects"))).toBe(true)
  })

  it("keeps a shortened project dir inside a long cache root", () => {
    const cacheRoot = `/tmp/${"c".repeat(90)}`
    process.env.XDG_CACHE_HOME = cacheRoot
    process.env.XDG_CONFIG_HOME = "/tmp/xdg-config-empty"
    const projectsRoot = path.join(cacheRoot, "opencode", "projects")
    const dir = opencodeProjectDir("/Users/a/b")
    expect(path.dirname(dir)).toBe(projectsRoot)
    expect(path.basename(dir)).toMatch(/^[0-9a-f]{7}$/)
    const medium = `/tmp/${"m".repeat(40)}`
    process.env.XDG_CACHE_HOME = medium
    const shortened = opencodeProjectDir(`/Users/${"x".repeat(60)}/project`)
    expect(path.dirname(shortened)).toBe(path.join(medium, "opencode", "projects"))
    expect(shortened).toMatch(/^.{1,84}-[0-9a-f]{7}$/)
  })

  it.each([[83, "-"], [84, ""]])("names a project folder under a %i-character projects root by its hash", (length, prefix) => {
    const cacheRoot = `/tmp/${"b".repeat(length - "/tmp/".length - "/opencode/projects".length)}`
    process.env.XDG_CACHE_HOME = cacheRoot
    process.env.XDG_CONFIG_HOME = "/tmp/xdg-config-empty"
    const projectsRoot = path.join(cacheRoot, "opencode", "projects")
    expect(projectsRoot).toHaveLength(length)
    const workspace = `/Users/${"y".repeat(40)}/project`
    const full = path.join(projectsRoot, slugifyWorkspacePath(workspace))
    const hash = createHash("sha256").update(full).digest("hex").slice(0, 7)
    // At 83 the old cut already ended at `projects/`: that folder keeps its name.
    expect(opencodeProjectDir(workspace)).toBe(path.join(projectsRoot, `${prefix}${hash}`))
    if (length === 83) expect(opencodeProjectDir(workspace)).toBe(`${full.slice(0, 84)}-${hash}`)
  })

  it("keeps the shortened name an existing project folder already has", () => {
    process.env.HOME = "/tmp/fake-home"
    delete process.env.XDG_CACHE_HOME
    delete process.env.XDG_CONFIG_HOME
    const longRoot = `/Users/${"x".repeat(120)}/project`
    const full = path.join("/tmp/fake-home", ".cache", "opencode", "projects", slugifyWorkspacePath(longRoot))
    const hash = createHash("sha256").update(full).digest("hex").slice(0, 7)
    // The name the whole-path cut gave before; existing folders must not move.
    expect(opencodeProjectDir(longRoot)).toBe(`${full.slice(0, 84)}-${hash}`)
  })

  it("ensureOpencodeProjectDir creates the metadata root", () => {
    const cacheRoot = path.join(os.tmpdir(), `cursor-project-cache-${process.pid}-${Date.now()}`)
    process.env.XDG_CACHE_HOME = cacheRoot
    process.env.XDG_CONFIG_HOME = path.join(cacheRoot, "config")
    try {
      const dir = ensureOpencodeProjectDir("/Users/a/b")
      // A long temp root shortens the folder. The other cases cover that name.
      expect(dir).toBe(opencodeProjectDir("/Users/a/b"))
      expect(existsSync(dir)).toBe(true)
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true })
    }
  })
})

it("scopes team caches only for valid numeric Cursor team headers", () => {
  const root = os.tmpdir()
  expect(cursorTeamCacheDir(root)).toBe(root)
  for (const id of ["0", "../other", "9007199254740992", "1.5"]) {
    expect(cursorTeamCacheDir(root, { "x-cursor-team-id": id })).toBe(root)
  }
  expect(cursorTeamCacheDir(root, { "x-cursor-team-id": "42" })).toBe(path.join(root, "team-42"))
})
