import { spawnSync } from "child_process"
import { existsSync } from "fs"
import { join } from "path"

const ROOT = join(import.meta.dir, "../../..")
const VENV = join(ROOT, "data/protocol/.venv")
const PYTHON = join(VENV, "bin/python")

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): number {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: ROOT, env })
  if (result.error) {
    console.error(`Could not start ${command}: ${result.error.message}`)
  }
  return result.status ?? 1
}

/** Builds the runner's Python environment in data/protocol/.venv, at the versions the reported runs used */
function setup(): number {
  if (!existsSync(PYTHON)) {
    const created = run("uv", ["venv", VENV, "--python", "3.12"])
    if (created !== 0) return created
  }
  const lock = join(ROOT, "src/protocol/requirements.lock")
  return run("uv", ["pip", "install", "--python", PYTHON, "-r", lock, "pytest"])
}

/** Forwards to the protocol runner (src/protocol), which runs a benchmark under its authors' own protocol */
export async function protocolCommand(args: string[]): Promise<void> {
  if (args[0] === "setup") {
    process.exit(setup())
  }
  if (!existsSync(PYTHON)) {
    console.error(
      "The protocol runner's Python environment is missing. Run: bun run src/index.ts protocol setup"
    )
    process.exit(1)
  }
  const env = { ...process.env, PYTHONPATH: join(ROOT, "src") }
  process.exit(run(PYTHON, ["-m", "protocol.cli", ...args], env))
}
