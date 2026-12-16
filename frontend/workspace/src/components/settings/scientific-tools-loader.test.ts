import { expect, test } from "bun:test"
import { invalidateCredentials } from "./credential-loader"
import { loadScientificTools } from "./scientific-tools-loader"

test("credential changes invalidate cached and in-flight science status", async () => {
  const url = "http://science-loader-test"
  let finish!: (response: Response) => void
  let calls = 0
  const fetcher = (async () => {
    calls++
    if (calls === 1)
      return new Promise<Response>((resolve) => {
        finish = resolve
      })
    return Response.json({ capabilities: [], revision: "connected" })
  }) as unknown as typeof fetch
  const old = loadScientificTools(url, fetcher)
  invalidateCredentials(url)
  const fresh = await loadScientificTools(url, fetcher)
  finish(Response.json({ capabilities: [], revision: "setup_needed" }))
  await old
  expect(await loadScientificTools(url, fetcher)).toBe(fresh)
  expect(calls).toBe(2)
  // A mounted Tools panel reads immediately when the credential write is announced.
  let refreshed: ReturnType<typeof loadScientificTools> | undefined
  window.addEventListener("openscience:credentials-changed", () => (refreshed = loadScientificTools(url, fetcher)), {
    once: true,
  })
  invalidateCredentials(url)
  if (!refreshed) throw new Error("Expected the credentials change event to start a refresh")
  const updated = await refreshed
  expect(updated).not.toBe(fresh)
  expect(await loadScientificTools(url, fetcher)).toBe(updated)
  expect(calls).toBe(3)
})
