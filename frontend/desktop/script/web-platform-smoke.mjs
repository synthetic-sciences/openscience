// Website checks for the real desktop app on macOS and Windows. Only the
// website partition's DNS and HTTP responses are fixtures. The workspace,
// preload, sandbox, navigation gate and website WebContentsView are real.
import assert from "node:assert/strict"
import path from "node:path"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { checkStage } from "../src/visual/staging.mjs"

const workspace = createRequire(new URL("../../workspace/package.json", import.meta.url))
const { expect } = workspace("@playwright/test")

export async function checkNativeBrowser(app, base, directory) {
  const window = app.windows().find((page) => page.url().startsWith(base + "/"))
  assert(window, "Workspace window missing")
  window.setDefaultTimeout(10_000)
  assert.equal(await window.evaluate(() => window.openscienceDesktop?.visual?.websitesOnly), false)
  const resize = (width, height) =>
    app.evaluate(
      ({ BrowserWindow }, { base, width, height }) => {
        const window = BrowserWindow.getAllWindows().find((item) => item.webContents.getURL().startsWith(base + "/"))
        window.setContentSize(width, height)
      },
      { base, width, height },
    )
  await resize(1280, 800)
  await app.evaluate(async ({ session }) => {
    const engine = globalThis.__smokeEngine()
    const ses = engine.web.session
    if (ses === session.defaultSession) throw new Error("Embedded websites require a separate session")
    const hosts = new Set(["www.google.com", "journal.smoke.test"])
    ses.resolveHost = async (host) => {
      if (!hosts.has(host)) throw new Error("Outside the local fixture")
      return { endpoints: [{ address: "93.184.215.14", family: "ipv4" }] }
    }
    ses.protocol.handle("https", async (request) => {
      const url = new URL(request.url)
      if (!hosts.has(url.host)) return new Response("No fixture", { status: 404 })
      const google = url.host === "www.google.com"
      const html = google
        ? "<title>Search results</title><main>Search fixture</main>"
        : "<title>Sample journal</title><main>Galaxy spectra</main><a href='/next'>Next section</a>"
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
    })
  })
  const headers = { "x-openscience-directory": encodeURIComponent(directory), "Content-Type": "application/json" }
  const created = await fetch(base + "/session", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Desktop browser check" }),
  })
  assert.equal(created.status, 200)
  const session = await created.json()
  const id = session.id
  assert(id && session.projectID, "Missing conversation")
  await window.evaluate(
    ({ directory, base }) => {
      const key = "openscience.global.dat:server"
      const current = JSON.parse(localStorage.getItem(key) ?? "{}")
      localStorage.setItem(
        key,
        JSON.stringify({
          ...current,
          projects: {
            local: [{ worktree: directory, expanded: true }],
            [base]: [{ worktree: directory, expanded: true }],
          },
        }),
      )
    },
    { base, directory },
  )
  await window.goto(base + "/" + encodeURIComponent(session.projectID) + "/session/" + encodeURIComponent(id))
  const button = (name) => window.getByRole("button", { name, exact: true })
  const pane = window.locator('[data-component="visual-pane"]')
  const menu = button("Browser menu")
  const openMenu = async () => {
    await menu.click()
    await expect(button("Find in page")).toBeVisible()
  }
  const inspect = () =>
    app.evaluate(
      ({ BrowserWindow }, { base, id }) => {
        const window = BrowserWindow.getAllWindows().find((item) => item.webContents.getURL().startsWith(base + "/"))
        const sites = globalThis.__smokeEngine().web.pages
        return sites.list(id).map((tab) => {
          const contents = sites.contents(id, tab.id)
          const view = window.contentView.children.find((item) => item.webContents === contents)
          return {
            visible: Boolean(view?.getVisible() && view.getBounds().width > 0 && view.getBounds().height > 0),
            top: view?.getBounds().y,
            url: contents.getURL(),
            loading: contents.isLoadingMainFrame(),
            sandbox: contents.getLastWebPreferences().sandbox,
          }
        })
      },
      { base, id },
    )
  await button("Open the browser").click()
  const start = pane.getByRole("textbox", { name: "Search Google or enter a URL" })
  await expect(start).toBeFocused()
  await expect(pane.getByRole("textbox")).toHaveCount(1)
  await start.fill("galaxy spectra")
  await start.press("Enter")
  const search = "https://www.google.com/search?q=galaxy+spectra"
  await expect.poll(inspect, { timeout: 10000 }).toMatchObject([{ url: search, loading: false, sandbox: true }])
  const address = pane.getByRole("textbox", { name: "Address", exact: true })
  await expect(address).toHaveValue(search)
  await expect(button("Back")).toBeDisabled()
  await address.fill("journal.smoke.test/paper")
  await address.press("Enter")
  const url = "https://journal.smoke.test/paper"
  await expect.poll(inspect, { timeout: 10000 }).toMatchObject([{ url, loading: false, sandbox: true }])
  await expect(address).toHaveValue(url)
  await expect(pane.getByRole("button")).toHaveCount(5)
  await expect(pane.getByRole("tab")).toHaveCount(0)
  await expect(pane.getByText("Agent idle", { exact: true })).toBeHidden()
  await expect(menu).toBeVisible()
  await button("Back").click()
  await expect(address).toHaveValue(search)
  await button("Forward").click()
  await expect(address).toHaveValue(url)
  await expect.poll(inspect).toMatchObject([{ url, loading: false }])
  await button("Reload").click()
  await expect.poll(inspect).toMatchObject([{ url, loading: false }])
  const bookmark = button("Save page in this conversation")
  await openMenu()
  await expect(button("Export")).toHaveCount(0)
  await expect(button("Save a capture")).toBeVisible()
  await expect(button("Download this file")).toBeVisible()
  await expect(bookmark).toHaveAttribute("aria-pressed", "false")
  const menuBottom = await pane
    .getByRole("dialog", { name: "Browser menu" })
    .evaluate((el) => Math.round(el.getBoundingClientRect().bottom * window.openscienceDesktop.visual.zoomFactor()))
  await expect.poll(async () => (await inspect())[0]?.top ?? 0).toBeGreaterThanOrEqual(menuBottom)
  await expect.poll(inspect).toMatchObject([{ url, visible: true }])
  await bookmark.click()
  await expect(bookmark).toHaveCount(0)
  await expect.poll(inspect).toMatchObject([{ url, visible: true }])
  await openMenu()
  await expect(bookmark).toHaveAttribute("aria-pressed", "true")
  await bookmark.click()
  await expect(bookmark).toHaveCount(0)
  await openMenu()
  await expect(bookmark).toHaveAttribute("aria-pressed", "false")
  await button("Find in page").click()
  const field = pane.getByRole("textbox", { name: "Find in page" })
  await field.fill("Galaxy")
  await expect(pane.getByRole("search", { name: "Find in page" })).toContainText("1 / 1")
  await field.press("Escape")
  await expect(address).toBeFocused()
  await openMenu()
  await expect(button("Page zoom 100%")).toHaveCount(0)
  await button("Take over").click()
  await openMenu()
  await button("Page zoom 100%").click()
  const zoom = pane.getByRole("group", { name: "Page zoom", exact: true })
  await expect(zoom).toContainText("100%")
  await button("Zoom in").click()
  await expect(zoom).toContainText("110%")
  await button("Actual size").click()
  await expect(zoom).toContainText("100%")
  await button("Zoom out").press("Escape")
  await expect(zoom).toHaveCount(0)
  await expect.poll(inspect).toMatchObject([{ url, visible: true }])
  const pageState = await app.evaluate(async (_, id) => {
    const pages = globalThis.__smokeEngine().web.pages
    const tab = pages.list(id)[0]
    const contents = pages.contents(id, tab.id)
    return contents.executeJavaScript(
      "({visible:document.visibilityState, node:typeof require, bridge:typeof window.openscienceDesktop, text:document.querySelector('main')?.innerText})",
    )
  }, id)
  assert.deepEqual(pageState, { visible: "visible", node: "undefined", bridge: "undefined", text: "Galaxy spectra" })
  if (process.platform === "win32") {
    const profile = await app.evaluate(({ app }) => app.getPath("userData"))
    for (const kind of ["download", "upload"]) {
      const stage = path.join(profile, "web-" + kind + "s")
      checkStage(stage, kind)
      // A plain child inherits the owner ACE but lacks its own protected DACL.
      const inherited = path.join(stage, "test d’accès")
      await mkdir(inherited)
      assert.throws(() => checkStage(inherited, kind), /not private/)
    }
  }
  const capture = await app.evaluate((_, id) => globalThis.__smokeEngine().exportAs(id, "capture"), id)
  assert.deepEqual((await readFile(capture)).subarray(1, 4).toString(), "PNG")
  // The native view sits above the renderer. It must yield to the menu and other tabs.
  await expect.poll(inspect).toMatchObject([{ url, visible: true }])
  await button("Add side tab").click()
  const tasks = window.getByRole("menuitem", { name: /^Background tasks/ })
  await expect(tasks).toBeVisible()
  await expect.poll(inspect).toMatchObject([{ url, visible: false }])
  await tasks.click()
  await expect(button("New task")).toBeVisible()
  await expect.poll(inspect).toMatchObject([{ url, visible: false }])
  await window.getByRole("tab", { name: "Browser", exact: true }).click()
  await expect(address).toBeFocused()
  await expect.poll(inspect).toMatchObject([{ url, visible: true }])
  await button("New tab").click()
  await expect(address).toHaveValue("")
  await address.fill("spectroscopy")
  await address.press("Enter")
  await expect
    .poll(inspect)
    .toMatchObject([{ url }, { url: "https://www.google.com/search?q=spectroscopy", loading: false, sandbox: true }])
  await button("All tabs").click()
  await window.getByRole("menuitem", { name: /Sample journal/ }).click()
  await expect(address).toHaveValue(url)
  await button("Close Search results").click()
  await expect.poll(inspect).toMatchObject([{ url }])
  await openMenu()
  await button("Hand back").click()
  await openMenu()
  await expect(button("Take over")).toBeEnabled()
  await button("Take over").click()
  await openMenu()
  await expect(button("Hand back")).toBeEnabled()
  // This isolated profile can browse without a model. It cannot send a continuation.
  await expect(button("Hand back and continue")).toHaveCount(0)
  await button("Hand back").press("Escape")
  await expect(button("Hand back")).toHaveCount(0)
  await resize(970, 668)
  await expect(button("Back to conversation")).toBeVisible()
  await expect(pane.getByRole("button")).toHaveCount(5)
  await expect(pane.getByText("You're in control", { exact: true })).toBeHidden()
  await expect(button("Close Sample journal")).toHaveCount(0)
  await address.fill("http://127.0.0.1:9999/private")
  await address.press("Enter")
  await expect(pane.getByRole("alert")).toBeVisible()
  await expect.poll(inspect).toMatchObject([{ url }])
  await address.press("Escape")
  await expect(address).toHaveValue(url)
  await expect(pane.getByRole("alert")).toHaveCount(0)
  await openMenu()
  await button("Close Sample journal").click()
  await expect(start).toBeVisible()
  await expect.poll(inspect).toHaveLength(0)
  await start.fill("unfinished search")
  await start.press("Escape")
  await expect(start).toHaveValue("")
  await expect(start).toBeFocused()
  await start.press("Escape")
  await expect(start).toBeHidden()

  const location = path.join(directory, "visuals", "sample")
  const file = path.join(location, "index.html")
  await mkdir(location, { recursive: true })
  await writeFile(file, '<!doctype html><title>Native file check</title><p id="sample">Small chart</p>')
  await window.evaluate(({ id, directory, file }) => window.openscienceDesktop.visual.open(id, directory, file), {
    id,
    directory,
    file,
  })
  await expect
    .poll(() => app.evaluate((_, id) => globalThis.__smokeEngine().pages.contents(id)?.getTitle(), id))
    .toBe("Native file check")
  const output = await app.evaluate((_, id) => globalThis.__smokeEngine().exportAs(id, "offline"), id)
  assert.equal(path.basename(output), "sample.html")
  assert.match(await readFile(output, "utf8"), /Small chart/)
  const again = await app.evaluate((_, id) => globalThis.__smokeEngine().exportAs(id, "offline"), id)
  assert.equal(path.basename(again), "sample-2.html")
  console.log("Native project file rendering and exclusive export passed")
  console.log(
    "Native browser passed search, navigation, sandbox, history, find, zoom, tabs and hand-back on " + process.platform,
  )
}
