import { appendFileSync } from "node:fs"
import { validShard } from "./convomem"

// The subprocesses exercise the real CLI. A provider or judge request fails the fixture.
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    appendFileSync("requests.log", url.hostname + "\n")
    if (url.hostname !== "huggingface.co") throw new Error("Unexpected service " + url.hostname)
    if (process.env.CONVOMEM_FIXTURE === "outage") return new Response(null, { status: 503 })
    return validShard(url.href)
  },
  { preconnect: globalThis.fetch.preconnect }
)
