import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { stopProcessTree } from "./process-cleanup.js"

/** How long a copied tree may take to build. A loaded 4-core machine needs over 20 s. */
export const BUILD_TIMEOUT_MS = 90_000

/**
 * Run a copied tree's `build` script. `spawnSync`'s own timeout stops only the
 * bun parent: `tsc` then keeps writing `dist/` while the test removes the copy.
 * This stops every process of a late build before it throws.
 */
export async function buildSubject(
  directory: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = BUILD_TIMEOUT_MS,
): Promise<void> {
  const child = spawn(process.execPath, ["run", "build"], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk })
  child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk })
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), timeoutMs) })
  const status = await Promise.race([closed, late]).finally(() => clearTimeout(timer))
  if (status === "late") {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"])
    else await stopProcessTree(child.pid!)
    await closed
    throw new Error(`The copied build did not finish in ${timeoutMs} ms: ${output}`)
  }
  if (status !== 0) throw new Error(`The copied build exited ${status}: ${output}`)
}

/** This checkout's `dist/` when it was built from the current `src/`, as in CI and the harnesses. */
export function freshBuild(root: string): string | undefined {
  const dist = path.join(root, "dist")
  const source = path.join(root, "src")
  const time = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs
  const changed = Math.max(time(path.join(root, "tsconfig.json"))!, time(path.join(root, "package.json"))!)
  for (const file of fs.readdirSync(source, { recursive: true }) as string[]) {
    if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue
    const built = time(path.join(dist, file.replace(/\.ts$/, ".js")))
    if (built === undefined || built < Math.max(changed, time(path.join(source, file))!)) return undefined
  }
  return dist
}

/**
 * Write the JavaScript `tsc` would write for a copied tree's `src/` to `out`,
 * without its type check: that takes most of a build and CI runs it once on its
 * own. `test/review-model-cache-contract.test.ts` compares it with a real build.
 */
export async function emitSubject(directory: string, out = path.join(directory, "dist")): Promise<void> {
  const { default: ts } = await import("typescript")
  const config = ts.getParsedCommandLineOfConfigFile(path.join(directory, "tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
    },
  })!
  const source = path.join(directory, "src")
  for (const file of config.fileNames) {
    if (file.endsWith(".d.ts")) continue
    const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      fileName: file,
      // A single file cannot look up package.json's "type": "module".
      compilerOptions: {
        ...config.options, declaration: false, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
    })
    const target = path.join(out, path.relative(source, file)).replace(/\.ts$/, ".js")
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, outputText)
  }
}

/** Give an unchanged copy of `root`'s `src/` its `dist/`: the checkout's own when it is current, else emitted. */
export async function provideBuild(root: string, directory: string): Promise<void> {
  const built = freshBuild(root)
  if (built) fs.cpSync(built, path.join(directory, "dist"), { recursive: true })
  else await emitSubject(directory)
}
