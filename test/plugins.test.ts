import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test"
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { collectPlugins } from "../src/context/plugins.js"
import { loadMergedConfig } from "../src/context/rules.js"
import { buildRequestContext } from "../src/context/build.js"
import * as gitDiscovery from "../src/context/git.js"
import { withTempHostCache } from "./host-cache.js"

describe("collectPlugins", () => {
  let root: string
  let prevXdgConfig: string | undefined

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "cursor-plugins-"))
    prevXdgConfig = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = path.join(root, "xdg")
  })

  afterEach(async () => {
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdgConfig
    await rm(root, { recursive: true, force: true })
  })

  async function localPlugin(name: string): Promise<string> {
    const dir = path.join(root, ".opencode", "plugins")
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `${name}.js`)
    await writeFile(file, "export {}")
    return file
  }

  it("does not report an opt-out entry as a plugin", async () => {
    const plugins = await collectPlugins(root, {
      plugins: ["cursor-opencode-provider@0.8.0", "-opencode.provider.claude-context-caps"],
    })
    expect(plugins).toEqual([{ id: "cursor-opencode-provider@0.8.0", source: "npm" }])
  })

  it("reports ordinary entries in config order, then local plugins", async () => {
    const zeta = await localPlugin("zeta")
    const plugins = await collectPlugins(root, { plugin: ["b-plugin", "a-plugin"], plugins: ["c-plugin", "b-plugin"] })
    expect(plugins).toEqual([
      { id: "b-plugin", source: "npm" },
      { id: "a-plugin", source: "npm" },
      { id: "c-plugin", source: "npm" },
      { id: "zeta", source: "local", path: zeta },
    ])
  })

  it("drops plugins an opt-out disables, as OpenCode applies them in order", async () => {
    await localPlugin("zeta")
    const plugins = await collectPlugins(root, {
      plugins: ["foo", "acme.one", "-foo", "-acme.*", "-zeta", "bar", "-baz", "baz"],
    })
    expect(plugins.map((plugin) => plugin.id)).toEqual(["bar", "baz"])
  })

  it("re-enables a disabled plugin named again after its opt-out", async () => {
    await localPlugin("zeta")
    const plugins = await collectPlugins(root, { plugins: ["foo", "-*", "foo", "bar"] })
    expect(plugins).toEqual([
      { id: "foo", source: "npm" },
      { id: "bar", source: "npm" },
    ])
  })

  it("does not report built-in plugin selectors as packages", async () => {
    const plugins = await collectPlugins(root, {
      plugins: ["*", "opencode.*", "opencode.provider.claude-context-caps", "-", "real-plugin"],
    })
    expect(plugins.map((plugin) => plugin.id)).toEqual(["real-plugin"])
  })

  async function writeConfig(dir: string, config: Record<string, unknown>): Promise<void> {
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, "opencode.json"), JSON.stringify(config))
  }

  async function mergedPluginIds(): Promise<string[]> {
    return (await collectPlugins(root, await loadMergedConfig(root))).map((plugin) => plugin.id)
  }

  it("re-enables a plugin named again after its opt-out in one config file", async () => {
    await writeConfig(root, { plugins: ["foo", "-*", "foo", "bar"] })
    expect(await mergedPluginIds()).toEqual(["foo", "bar"])
  })

  it("applies global opt-outs before the project's entries", async () => {
    await writeConfig(path.join(root, "xdg", "opencode"), { plugins: ["baz", "-baz"] })
    await writeConfig(root, { plugins: ["baz"] })
    expect(await mergedPluginIds()).toEqual(["baz"])
  })

  it("applies a project opt-out after the global entries", async () => {
    await writeConfig(path.join(root, "xdg", "opencode"), { plugins: ["-foo", "foo"] })
    await writeConfig(root, { plugins: ["-foo"] })
    expect(await mergedPluginIds()).toEqual([])
  })

  it("keeps the opt-out out of the RequestContext built from config", () => withTempHostCache(async () => {
    const git = spyOn(gitDiscovery, "collectGit").mockResolvedValue({ repositoryInfo: [], gitRepos: [], statusComplete: true })
    try {
      await writeConfig(root, { plugins: ["some-plugin", "-opencode.provider.claude-context-caps"] })
      const context = await buildRequestContext({ workspaceRoot: root })
      expect(context.hooks_additional_context).toBe("opencode-plugin:npm:some-plugin")
    } finally {
      git.mockRestore()
    }
  }))

  it("reports the package of an entry given with options", async () => {
    const plugins = await collectPlugins(root, {
      plugin: [["legacy-plugin", { level: 1 }]],
      plugins: [{ package: "native-plugin", options: { level: 2 } }, { options: {} }, 42],
    })
    expect(plugins.map((plugin) => plugin.id)).toEqual(["legacy-plugin", "native-plugin"])
  })
})
