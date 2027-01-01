import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import type { Page } from "@playwright/test"
import { expect, test } from "./fixtures"
import { promptSelector, serverUrl } from "./utils"

test.skip(
  process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1",
  "requires the deterministic model supplied by test:e2e:local (or the E2E CI harness)",
)

/** Let a test take the server away from the page. With `duringSend`, that happens
 * when the server has the first message but the page has no answer yet. */
async function breakable(page: Page, duringSend: boolean) {
  const sockets = new Set<() => void>()
  const state = {
    away: false,
    sent: 0,
    leave() {
      state.away = true
      for (const close of sockets) close()
    },
  }
  const server = new URL(serverUrl)
  await page.routeWebSocket(
    (url) => url.port === server.port,
    (socket) => {
      if (state.away) return void socket.close()
      socket.connectToServer()
      sockets.add(() => void socket.close())
    },
  )
  await page.route(
    (url) => url.port === server.port,
    async (route) => {
      if (state.away) return route.abort("connectionfailed")
      if (!new URL(route.request().url()).pathname.endsWith("/runtime/prompt")) return route.fallback()
      state.sent += 1
      if (!duringSend || state.sent > 1) return route.fallback()
      await route.fetch()
      state.leave()
      setTimeout(() => (state.away = false), 3_000)
      await route.abort("connectionreset")
    },
  )
  return state
}

for (const start of ["a saved chat", "a new chat"]) {
  test(`a message whose answer is lost is sent once from ${start}`, async ({ page, sdk, openSession }) => {
    const connection = await breakable(page, true)
    await openSession()
    if (start === "a new chat") {
      await page.getByRole("button", { name: "New chat", exact: true }).click()
      await expect(page).toHaveURL(/\/session\/new(?:\?|#|$)/)
    }

    const token = `E2E_OK_${Date.now()}`
    const prompt = page.locator(promptSelector)
    await prompt.click()
    await page.keyboard.type(`Reply with exactly: ${token}`)
    await page.keyboard.press("Enter")

    await expect(page.locator('[data-slot="session-turn-response-section"]').filter({ hasText: token })).toBeVisible({
      timeout: 25_000,
    })
    expect(connection.sent).toBeGreaterThan(1)
    await expect(prompt).not.toContainText(token)
    const sessionID = /\/session\/([^/?#]+)/.exec(page.url())![1]
    const messages = (await sdk.session.messages({ sessionID })).data ?? []
    expect(messages.filter((message) => message.info.role === "user")).toHaveLength(1)
    await sdk.session.delete({ sessionID }).catch(() => undefined)
  })
}

for (const reply of ["cut in the middle", "replaced by a proxy error"]) {
  test(`a message whose answer is ${reply} is sent once`, async ({ page, sdk, openSession }) => {
    const broken = createServer((request, response) => {
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin ?? "*")
      if (reply !== "cut in the middle") return void response.writeHead(502).end("Bad gateway")
      response.writeHead(202, { "Content-Type": "application/json", "Content-Length": "100" })
      response.write('{"runID":')
      setTimeout(() => response.destroy(), 200)
    })
    await new Promise<void>((resolve) => broken.listen(0, "127.0.0.1", resolve))
    const url = `http://127.0.0.1:${(broken.address() as AddressInfo).port}`
    const sent: string[] = []
    await page.route("**/runtime/prompt", async (route) => {
      sent.push(route.request().postData()!)
      if (sent.length > 1) return route.fallback()
      // The server takes the message; only its answer is lost on the way.
      await route.fetch()
      await route.continue({ url })
    })
    try {
      const sessionID = await openSession()
      const token = `E2E_OK_${Date.now()}`
      const prompt = page.locator(promptSelector)
      await prompt.click()
      await page.keyboard.type(`Reply with exactly: ${token}`)
      await page.keyboard.press("Enter")
      await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2)
      expect(sent[1]).toBe(sent[0])
      await expect(page.locator('[data-slot="session-turn-response-section"]').filter({ hasText: token })).toBeVisible({
        timeout: 20_000,
      })
      await expect(prompt).not.toContainText(token)
      const messages = (await sdk.session.messages({ sessionID })).data ?? []
      expect(messages.filter((message) => message.info.role === "user")).toHaveLength(1)
    } finally {
      broken.close()
      broken.closeAllConnections()
    }
  })
}

test("an open chat that was empty shows what arrived while the server was away", async ({ page, sdk, openSession }) => {
  const connection = await breakable(page, false)
  const sessionID = await openSession()
  await expect(page.locator(promptSelector)).toBeVisible()
  connection.leave()

  const token = `E2E_OK_${Date.now()}`
  await sdk.session.prompt({ sessionID, parts: [{ type: "text", text: `Reply with exactly: ${token}` }] })
  connection.away = false
  await expect(page.locator('[data-slot="session-turn-response-section"]').filter({ hasText: token })).toBeVisible({
    timeout: 20_000,
  })
})
