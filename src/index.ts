import { cli } from "./cli"

const args = process.argv.slice(2)
cli(args).catch((err) => {
  console.error(err)
  process.exit(1)
})
