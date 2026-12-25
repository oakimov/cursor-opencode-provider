import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildSubject } from "./build-subject.js"

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

test("a late build leaves no process writing into the copied tree", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "build-subject-"))
  try {
    // Like tsc: a grandchild that keeps recreating dist/ until it is stopped.
    fs.writeFileSync(path.join(directory, "writer.mjs"), `import fs from "node:fs"
fs.writeFileSync("writer.pid", String(process.pid))
setInterval(() => { fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/out.js", "x") }, 5)
`)
    fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ scripts: { build: "node writer.mjs && node writer.mjs" } }))
    await expect(buildSubject(directory, process.env, 3000)).rejects.toThrow("did not finish in 3000 ms")
    expect(fs.existsSync(path.join(directory, "dist/out.js"))).toBe(true)
    expect(alive(Number(fs.readFileSync(path.join(directory, "writer.pid"), "utf8")))).toBe(false)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
  await Bun.sleep(100)
  expect(fs.existsSync(directory)).toBe(false)
}, 30_000)

test("a failed build reports its output", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "build-subject-"))
  try {
    fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ scripts: { build: "echo broken-build && exit 3" } }))
    await expect(buildSubject(directory, process.env)).rejects.toThrow(/exited 3: [\s\S]*broken-build/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
