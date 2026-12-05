import { spawnSync } from "child_process"
import { existsSync } from "fs"
import { join } from "path"

/** Forwards to src/benchmarks/dolphinbench/mb_run.py, using the Python environment that `dolphinbench setup` builds */
export async function dolphinbenchCommand(args: string[]): Promise<void> {
  const root = join(import.meta.dir, "../../..")
  const venvPython = join(root, "data/dolphinbench/.venv/bin/python")
  const python = existsSync(venvPython) ? venvPython : "python3"
  const script = join(root, "src/benchmarks/dolphinbench/mb_run.py")
  const result = spawnSync(python, [script, ...args], { stdio: "inherit" })
  if (result.error) {
    console.error(`Could not start ${python}: ${result.error.message}`)
  }
  process.exit(result.status ?? 1)
}
