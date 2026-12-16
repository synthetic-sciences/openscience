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
            bounds: view?.getBounds(),
            contents: contents.id,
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
  await expect.poll(inspect).toMatchObject([{ url, visible: true, loading: false }])
  // Playwright cannot click OS menu rows. Observe the real popup and invoke
  // the enabled MenuItem's own handler while the website is still underneath.
  const showing = () => app.evaluate(() => Boolean(globalThis.__smokeMenu))
  const popup = async (label) => {
    await app.evaluate(({ Menu }) => {
      const original = Menu.prototype.popup
      Menu.prototype.popup = function (options) {
        Menu.prototype.popup = original
        this.once("menu-will-show", () => {
          globalThis.__smokeMenu = { menu: this, owner: options.window }
        })
        this.once("menu-will-close", () => {
          delete globalThis.__smokeMenu
        })
        return original.call(this, options)
      }
    })
    const before = await inspect()
    await menu.click()
    await expect.poll(showing).toBe(true)
    await expect(menu).toHaveAttribute("aria-expanded", "true")
    const during = await inspect()
    const result = await app.evaluate((_, label) => {
      const { menu, owner } = globalThis.__smokeMenu
      const items = menu.items.filter((item) => item.visible)
      const choice = items.find((item) => item.label === label && item.enabled)
      choice?.click(choice, owner, {})
      menu.closePopup(owner)
      return {
        selected: choice?.label,
        labels: items.map((item) => (item.type === "separator" ? null : item.label)),
      }
    }, label)
    await expect.poll(showing).toBe(false)
    expect(before).toMatchObject([{ url, visible: true, loading: false }])
    assert.deepEqual(during, before, "Opening the native menu moved or replaced the website")
    assert.equal(result.selected, label, "Unavailable menu action: " + label + " in " + result.labels.join(", "))
    if (label !== "Close tab") await expect(menu).toHaveAttribute("aria-expanded", "false")
    if (!label) assert.deepEqual(await inspect(), before, "Dismissing the native menu changed the website")
    return result.labels
  }
  const initial = await popup()
  expect(initial).toEqual(
    expect.arrayContaining(["Save page", "Find in page", null, "Save a capture", "Download this file"]),
  )
  expect(initial).not.toContain("Export")
  expect(initial).not.toContain("Page zoom 100%")
  await popup("Save page")
  expect(await popup("Remove saved page")).toContain("Saved 1")
  expect(await popup("Find in page")).toContain("Save page")
  const field = pane.getByRole("textbox", { name: "Find in page" })
  await field.fill("Galaxy")
  await expect(pane.getByRole("search", { name: "Find in page" })).toContainText("1 / 1")
  await field.press("Escape")
  await expect(address).toBeFocused()
  await popup("Take over")
  await expect(pane).toHaveAttribute("data-control", "person")
  await popup("Page zoom 100%")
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
  // The native view must still yield to workspace menus and other tabs.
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
  await popup("Hand back")
  await expect(pane).toHaveAttribute("data-control", "agent")
  await popup("Take over")
  await expect(pane).toHaveAttribute("data-control", "person")
  const active = await popup()
  expect(active).toContain("Hand back")
  // This isolated profile can browse without a model. It cannot send a continuation.
  expect(active).not.toContain("Hand back and continue")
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
  expect(await popup()).toContain("Close tab")
  await popup("Close tab")
  await expect(start).toBeVisible()
  await expect.poll(inspect).toHaveLength(0)
  console.log("Native dropdown preserved website visibility, bounds, identity and URL at both window sizes")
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
