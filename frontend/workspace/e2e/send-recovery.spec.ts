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
