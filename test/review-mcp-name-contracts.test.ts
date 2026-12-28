import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noteProcess } from "./diagnostics.js"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/review-mcp-name-contracts.mjs")

function run(subject: string) {
  const env = { ...process.env }
  delete env.CURSOR_API_KEY
  delete env.OPENCODE_AUTH_CONTENT
  return noteProcess(`${path.basename(script)} ${subject}`, spawnSync("bun", [script, subject], { cwd: root, encoding: "utf8", timeout: 30_000, env }))
}

function copySubject(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-name-contract-"))
  fs.cpSync(path.join(root, "src"), path.join(directory, "src"), { recursive: true })
  fs.symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), process.platform === "win32" ? "junction" : "dir")
  fs.copyFileSync(path.join(root, "package.json"), path.join(directory, "package.json"))
  return directory
}

test("MCP name contracts accept this tree", () => {
  const result = run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  for (const scenario of [
    "prefix-repeat-roundtrip", "run-routes-advertised-identity", "combined-name-prefix-repeat",
    "dash-collision-fail-closed", "display-exec-agree", "alias-suffix-keeps-exact-host-id",
    "competing-search-tools-stay-distinct", "ordinary-mcp-control",
  ]) {
    expect(result.stdout).toContain(`MCP_NAME_CONTRACT=${scenario}:passed`)
  }
  expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=MCP_NAME_CONTRACTS:passed")
})

test("MCP name contracts flag prefix stripping, dash collisions, alias suffix theft and a display without the catalog", () => {
  const directory = copySubject()
  try {
    const mutations = [
      [
        "src/protocol/tools.ts",
        "toolName: bare.startsWith(prefix) ? opencodeName : bare,",
        "toolName: bare,",
        "prefix-repeat-roundtrip",
      ],
      [
        "src/protocol/tools.ts",
        `    const matches = descriptors.filter(d => d.name === args.name && d.tool_name)
    if (matches.length) {
      const candidates = args.provider_identifier
        ? matches.filter(d => d.provider_identifier === args.provider_identifier)
        : matches
      return candidates.length === 1 ? mcpRealToolName(candidates[0]!) : undefined
    }`,
        "    // combined names fall through to the first-dash split",
        "dash-collision-fail-closed",
      ],
      [
        "src/protocol/tools.ts",
        "  if (hostNames?.has(toolName)) return toolName\n",
        "",
        "alias-suffix-keeps-exact-host-id",
      ],
      [
        "src/protocol/tool-call-bridge.ts",
        "mcpCallToolName(args, descriptors)",
        "mcpRealToolName(args)",
        "display-exec-agree",
      ],
      [
        "src/protocol/tools.ts",
        "if (toolName.startsWith(`${provider}_`)) return toolName",
        "if (false && toolName.startsWith(`${provider}_`)) return toolName",
        "run-routes-advertised-identity",
      ],
      [
        "src/protocol/tools.ts",
        "if (!args.tool_name && args.name && descriptors) {",
        "if (false && !args.tool_name && args.name && descriptors) {",
        "combined-name-prefix-repeat",
      ],
      [
        "src/protocol/tools.ts",
        "if (candidates.length !== 1) {",
        "if (candidates.length < 1) {",
        "competing-search-tools-stay-distinct",
      ],
    ] as const
    for (const [name, before, after, scenario] of mutations) {
      const file = path.join(directory, name)
      const original = fs.readFileSync(file, "utf8")
      expect(original.split(before), before).toHaveLength(2)
      let mutated = original.replace(before, after)
      if (scenario === "competing-search-tools-stay-distinct") {
        const keep = "if (server !== \"opencode\" && tools.some(tool => tool.name === `${server}_${rule.alias}`)) continue"
        expect(mutated.split(keep), keep).toHaveLength(2)
        mutated = mutated.replace(keep, "if (false && server !== \"opencode\" && tools.some(tool => tool.name === `${server}_${rule.alias}`)) continue")
      }
      fs.writeFileSync(file, mutated)
      const result = run(directory)
      fs.writeFileSync(file, original)
      expect(result.status, result.stdout + result.stderr).toBe(1)
      expect(result.stderr).toContain(`MCP_NAME_CONTRACT=${scenario}:failed`)
      expect(result.stdout).toContain("MCP_NAME_CONTRACT=ordinary-mcp-control:passed")
      expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=MCP_NAME_CONTRACTS:failed")
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)
