import { afterAll, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import solid from "vite-plugin-solid"
import { createTestServer } from "../../../test/vite"

const saved = { network: "deny" }
const writes: unknown[] = []
const reply = () => ({
  config: { enabled: true, ...saved },
  status: { platform: "linux", backend: "bubblewrap", available: true, networkIsolation: "deny_all" },
})
const platform = {
  fetch: async (_url: string, init?: RequestInit) => {
    await Bun.sleep(5)
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as typeof saved
      writes.push(body)
      Object.assign(saved, body)
    }
    return Response.json(reply())
  },
}
Object.assign(globalThis, { sandboxTestPlatform: platform })

const stubs: Record<string, string> = {
  "/src/context/global-sdk.tsx": `export const useGlobalSDK = () => ({ url: "http://127.0.0.1" })`,
  "/src/context/platform.tsx": `export const usePlatform = () => globalThis.sandboxTestPlatform`,
}
const vite = await createTestServer({
  root: fileURLToPath(new URL("../../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [
    {
      name: "sandbox-test-contexts",
      enforce: "pre",
      load: (id: string) => Object.entries(stubs).find(([file]) => id.endsWith(file))?.[1],
    },
    solid({ ssr: false, dev: false }),
  ],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const web = (await vite.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const { default: Sandbox } = (await vite.ssrLoadModule(
  "/src/components/settings/Sandbox.tsx",
)) as typeof import("./Sandbox")

afterAll(() => {
  Reflect.deleteProperty(globalThis, "sandboxTestPlatform")
  return vite.close()
})

test("one choice of the network access is saved one time", async () => {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = web.render(() => web.createComponent(Sandbox, {}), host)
  const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="Network access"]')
  for (let i = 0; i < 100 && !trigger(); i++) await Bun.sleep(10)
  trigger()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
  // Each save replaces the page's data. That must not count as a new choice.
  await Bun.sleep(300)
  expect(writes).toEqual([{ network: "allowlist" }])
  expect(host.textContent).toContain("Edit hosts")
  dispose()
  host.remove()
})
