import { expect, test } from "./fixtures"
import { serverUrl } from "./utils"

test("the number of changed lines is read again when the live connection comes back", async ({
  page,
  directory,
  openSession,
}) => {
  const server = new URL(serverUrl)
  const diff = (additions: number) => [{ file: "notes.md", before: "", after: "", additions, deletions: 0 }]
  const live = { connections: 0, send: (_: string) => {}, drop: () => {} }
  await page.routeWebSocket(
    (url) => url.port === server.port && url.pathname.endsWith("/global/event"),
    (socket) => {
      socket.connectToServer()
      live.connections += 1
      live.send = (message) => socket.send(message)
      live.drop = () => void socket.close()
    },
  )
  const sessionID = await openSession()
  await page.getByRole("button", { name: "Open side panel", exact: true }).click()
  const changes = page.getByRole("menuitem", { name: /^Changes/ })
  live.send(JSON.stringify({ directory, payload: { type: "session.diff", properties: { sessionID, diff: diff(3) } } }))
  await expect(changes).toContainText("+3")

  // The turn that changed the file again ended while the page was away.
  await page.route(`**/session/${sessionID}/diff**`, (route) => route.fulfill({ json: diff(7) }))
  const before = live.connections
  live.drop()
  await expect.poll(() => live.connections, { timeout: 15_000 }).toBeGreaterThan(before)
  await expect(changes).toContainText("+7")
})
