import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildSubject, freshBuild, provideBuild } from "./build-subject.js"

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

test("a build is reused only while nothing it was made from changed", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-build-"))
  try {
    const [root, copy] = [path.join(directory, "root"), path.join(directory, "copy")]
    const write = (file: string, text: string, seconds: number) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), text)
      fs.utimesSync(path.join(root, file), seconds, seconds)
    }
    const sources = ["tsconfig.json", "package.json", "src/a.ts", "src/deep/b.ts"]
    write("tsconfig.json", '{"compilerOptions":{"rootDir":"src","outDir":"dist","target":"es2022"},"include":["src"]}', 100)
    write("package.json", '{"type":"module"}', 100)
    for (const name of ["a", "deep/b"]) {
      write(`src/${name}.ts`, `export const name: string = "source"\n`, 100)
      write(`dist/${name}.js`, "built", 200)
    }
    expect(freshBuild(root)).toBe(path.join(root, "dist"))
    const provided = async () => {
      fs.rmSync(copy, { recursive: true, force: true })
      for (const file of ["src", "tsconfig.json", "package.json"]) fs.cpSync(path.join(root, file), path.join(copy, file), { recursive: true })
      await provideBuild(root, copy)
      return fs.readFileSync(path.join(copy, "dist/deep/b.js"), "utf8")
    }
    expect(await provided()).toBe("built")
    for (const file of sources) {
      fs.utimesSync(path.join(root, file), 300, 300)
      expect(freshBuild(root), file).toBeUndefined()
      fs.utimesSync(path.join(root, file), 100, 100)
    }
    fs.rmSync(path.join(root, "dist/deep/b.js"))
    expect(freshBuild(root)).toBeUndefined()
    expect(await provided()).toBe('export const name = "source";\n')
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("a failed build reports its output", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "build-subject-"))
  try {
    fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ scripts: { build: "echo broken-build && exit 3" } }))
    await expect(buildSubject(directory, process.env)).rejects.toThrow(/exited 3: [\s\S]*broken-build/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
