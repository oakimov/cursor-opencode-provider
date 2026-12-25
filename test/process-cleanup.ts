import { listProcesses, stopProcesses, withDescendants } from "../scripts/lib/processes.js"

function killProcess(pid: number): void {
  try { process.kill(pid, "SIGKILL") } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

/** Stop descendants first, allowing their owning shell to reap them. */
export async function stopProcessTree(pid: number): Promise<void> {
  const all = listProcesses()
  const waitGone = async (pids: number[]) => {
    const end = Date.now() + 2000
    while (pids.some(pid => {
      try { process.kill(pid, 0); return true } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
        return false
      }
    })) {
      if (Date.now() >= end) throw new Error(`Test processes did not stop: ${pids.join(", ")}`)
      await Bun.sleep(25)
    }
  }
  const descendants = withDescendants(all.filter(entry => entry.pid === pid), all).slice(1).map(entry => entry.pid).reverse()
  for (const child of descendants) killProcess(child)
  await waitGone(descendants)
  killProcess(pid)
  await waitGone([pid])
}

/**
 * Before a test removes `dir`, wait for every process whose command line names
 * it (a terminal supervisor, launcher or collector), and kill those that do not
 * finish: they still write into `dir` and would recreate what was removed.
 */
export async function stopProcessesUsing(dir: string, waitMs = 3000): Promise<void> {
  const owners = () => listProcesses().filter(entry => entry.pid !== process.pid && entry.command.includes(dir))
  const end = Date.now() + waitMs
  while (owners().length > 0) {
    if (Date.now() < end) {
      await Bun.sleep(25)
      continue
    }
    const { left } = await stopProcesses(owners, 2000)
    if (left.length > 0) throw new Error(`Test processes still use the temporary directory: ${left.map(entry => entry.pid).join(", ")}`)
    return
  }
}
