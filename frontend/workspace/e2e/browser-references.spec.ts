import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures"
import { createSdk, openFileRow, openFilesSources, openWorkspaceFile, promptSelector } from "./utils"
import type { VisualBridge, VisualState } from "../src/atlas/visual/bridge"

test("a web workspace does not offer the desktop browser", async ({ page, openSession }) => {
  await openSession()
  await expect(page.getByRole("button", { name: "Open browser references", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Open the browser", exact: true })).toHaveCount(0)
})

test("opens a public article, pauses for manual sign-in and saves a revisitable, removable excerpt", async ({
  page,
  context,
  openSession,
}) => {
  // Supply the same desktop capability as a local window without the native engine.
  // All reference persistence and retrieval still go through the running server.
  await page.addInitScript(() => {
    Object.defineProperty(window, "openscienceDesktop", { value: { openWorkspace: async () => false } })
  })
  await page.reload()
  const article = "https://arxiv.org/abs/1706.03762v1"
  const excerpt = "The fixture compares two methods on a held-out sample."
  await context.route(article, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><title>Public reference fixture</title><main><h1>Reference study</h1><p>${excerpt}</p><button onclick="this.textContent='Signed in to fixture'">Sign in to fixture</button></main>`,
    }),
  )
  await openSession()
  await expect(page.getByRole("button", { name: "Open browser references" })).toHaveCount(0)
  const open = async () => {
    const add = page.getByRole("button", { name: "Add side tab" })
    if (!(await add.isVisible())) await page.getByRole("button", { name: "Open project files", exact: true }).click()
    await add.click()
    await page.getByRole("menuitem", { name: /^Browser references/ }).click()
  }
  await open()
  const view = page.getByRole("region", { name: "Browser references", exact: true })
  await view.getByLabel("Public article URL").fill(article + "?tracking=fixture#figure")
  await view.getByRole("button", { name: "Start reference review" }).click()
  const link = view.getByRole("link", { name: "Open article in browser" })
  await expect(link).toHaveAttribute("href", article)
  const popup = context.waitForEvent("page")
  await link.click()
  const reader = await popup
  await expect(reader.getByRole("heading", { name: "Reference study" })).toBeVisible()
  const passage = await reader.locator("p").innerText()
  await view.getByRole("button", { name: "Pause for sign-in" }).click()
  await reader.getByRole("button", { name: "Sign in to fixture" }).click()
  await expect(reader.getByRole("button", { name: "Signed in to fixture" })).toBeVisible()
  await reader.close()
  await expect(view.getByLabel("Selected passage")).toHaveCount(0)
  await page.reload()
  if (!(await view.isVisible())) await open()
  await expect(view.getByText("Paused for sign-in")).toBeVisible()
  await view.getByRole("button", { name: "Resume reading" }).click()
  await view.getByLabel("Selected passage").fill(passage)
  await view.getByRole("button", { name: "Save excerpt" }).click()
  const saved = view.getByRole("region", { name: "Saved excerpts" })
  await expect(saved.getByText(excerpt)).toBeVisible()
  await page.reload()
  if (!(await view.isVisible())) await open()
  await expect(saved.getByRole("link", { name: "Revisit source" })).toHaveAttribute("href", article)
  await expect(saved.locator("time")).toHaveAttribute("datetime", /^\d{4}-/)
  await saved.getByRole("button", { name: "Remove excerpt" }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove excerpt" }).click()
  await expect(saved.getByText("No excerpts saved in this conversation.")).toBeVisible()
  await view.getByLabel("Public article URL").fill(article)
  await view.getByRole("button", { name: "Start reference review" }).click()
  await view.getByLabel("Selected passage").fill("An unsubmitted reading note")
  await view.getByRole("button", { name: "Discard review" }).click()
  await expect(view.getByLabel("Public article URL")).toBeVisible()
  await expect(view).not.toContainText("An unsubmitted reading note")
})

// Native desktop jobs exercise Chromium navigation. This fixture supplies
// the shell's IPC responses while the workspace and server run normally.
function desktopBrowser(page: Page, openError?: string) {
  return page.addInitScript((failure) => {
    const listeners = new Set<(state: VisualState) => void>()
    const push = (state: VisualState) => listeners.forEach((listener) => listener(structuredClone(state)))
    const tab = {
      id: "web_a",
      zoom: 100,
      url: "https://example.org/paper",
      title: "An example paper",
      loaded: true,
      signedIn: false,
      saveable: true,
      canGoBack: true,
      canGoForward: false,
    }
    const state: VisualState = {
      sessionID: "",
      tabs: [],
      view: "web",
      control: "person",
      shownElsewhere: false,
      persistent: false,
      web: {
        tabs: [tab],
        active: tab.id,
      },
    }
    const visual: VisualBridge = {
      onState: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      report: () => {},
      zoomFactor: () => 1,
      control: async (sessionID, action) => {
        if (action !== "hand_back" || state.sessionID !== sessionID || state.control !== "person") return
        state.control = "agent"
        push(state)
        return { control: "agent", noted: true }
      },
      open: async () => {
        if (failure) throw new Error(failure)
      },
      signOut: async () => {},
      profile: async () => ({ persistent: false, backend: "basic_text" }),
      exportAs: async () => ({ ok: false, error: "Unsupported" }),
      web: async (sessionID, action, args) => {
        state.sessionID = sessionID
        if (action === "open_address" && args?.url === "spectra of distant galaxies") return push(state)
        if (action === "new_tab") {
          const second = { ...tab, id: "web_b", title: "", url: "about:blank", saveable: false, canGoBack: false }
          state.web.tabs.push(second)
          state.web.active = second.id
          push(state)
          return { tab: second.id }
        }
        if (action === "navigate" && args?.tab === "web_b" && args.url === "https://another.example.org/read") {
          Object.assign(state.web.tabs[1], { title: "Page two", url: args.url + "?token=hidden" })
          return push(state)
        }
        if (action === "switch_tab" && typeof args?.tab === "string") {
          state.web.active = args.tab
          return push(state)
        }
        if (action === "zoom" && args?.tab === "web_b") {
          state.web.tabs[1].zoom = args.direction === "in" ? 110 : 100
          return push(state)
        }
        if (args?.tab !== tab.id) throw new Error("Unexpected tab")
        if (action === "find" && args.text === "redshift")
          return push({ ...state, find: { tab: tab.id, active: 1, matches: 2, final: true } })
        if (action === "stop_find") return push({ ...state, closeFind: true })
        if (action === "navigate" && args.url === "https://example.org/offline")
          return push({
            ...state,
            web: { ...state.web, tabs: [{ ...tab, loadError: "Check your connection.", canRetry: true }] },
          })
        if (action === "retry") return push(state)
        throw new Error("Unexpected action")
      },
    }
    Object.defineProperty(window, "openscienceDesktop", { value: { openWorkspace: async () => false, visual } })
  }, openError)
}

test("a failed HTML open stays visible in the Files list, document preview and project tree", async ({ page }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "requires the isolated local server")
  await page.setViewportSize({ width: 1530, height: 900 })
  await desktopBrowser(page, "Error invoking remote method 'openscience:visual-open': Error: Access denied")
  const project = (await createSdk().global.project.create({ name: "Rejected visual" })).data!
  const sdk = createSdk(project.worktree)
  try {
    for (const path of ["visuals/chart.html", "report.html"]) {
      const result = await sdk.file.write({ path, content: "<h1>Sample chart</h1>" })
      expect(result.error).toBeUndefined()
    }
    const session = (await sdk.session.create({ title: "HTML previews" })).data!
    await page.goto("/" + project.id + "/session/" + session.id)
    await expect(page.locator(promptSelector)).toBeVisible()
    await openFilesSources(page)
    await openFileRow(page, "visuals")
    await openFileRow(page, "chart.html")
    const message = "chart.html could not open in Browser. Access denied"
    await expect(page.getByRole("region", { name: "Files", exact: true }).getByRole("alert")).toHaveText(message)
    const report = await openWorkspaceFile(page, "report.html")
    const preview = page.locator('[data-component="file-view"]:visible')
    await preview.getByRole("button", { name: "Open in Browser" }).click()
    await expect(preview.getByRole("alert")).toHaveText("Couldn’t open in Browser: Access denied")
    const tree = page.getByRole("complementary", { name: "Project tree" })
    await tree.getByRole("treeitem", { name: "visuals" }).click()
    await tree.getByRole("treeitem", { name: "chart.html" }).click()
    await expect(tree.getByRole("alert")).toHaveText(message)
    await expect(report).toHaveAttribute("aria-selected", "true")
    await expect(preview.frameLocator("iframe").getByRole("heading", { name: "Sample chart" })).toBeVisible()
  } finally {
    await sdk.project.update({ projectID: project.id, archived: true })
  }
})

test("the workspace opens a search, finds text locally and handles page recovery from the desktop bridge", async ({
  page,
  openSession,
}) => {
  await page.setViewportSize({ width: 965, height: 670 })
  await desktopBrowser(page)
  await openSession()
  await page.getByRole("button", { name: "Open the browser", exact: true }).click()
  const start = page.getByRole("textbox", { name: "Search Google or enter a URL" })
  await expect(start).toBeFocused()
  const pane = page.locator('[data-component="visual-pane"]')
  await expect(pane.getByRole("textbox")).toHaveCount(1)
  await expect(pane.getByRole("heading")).toHaveCount(0)
  const top = await pane.boundingBox()
  const fieldBox = await start.boundingBox()
  expect(fieldBox!.y - top!.y).toBeLessThan(32)
  await start.fill("draft")
  await start.press("Escape")
  await expect(start).toHaveValue("")
  await expect(start).toBeFocused()
  await start.press("Escape")
  await expect(start).toBeHidden()
  await page.getByRole("button", { name: "Open the browser", exact: true }).click()
  await expect(start).toBeFocused()
  await start.fill("spectra of distant galaxies")
  await start.press("Enter")
  const address = page.getByRole("textbox", { name: "Address", exact: true })
  await expect(address).toHaveValue("https://example.org/paper")
  await address.fill("different words")
  await address.press("Escape")
  await expect(address).toHaveValue("https://example.org/paper")
  await expect(address).toBeFocused()
  const tool = (name: string) => pane.getByRole("button", { name, exact: true })
  const browserMenu = tool("Browser menu")
  const dropdown = page.getByRole("dialog", { name: "Browser menu", exact: true })
  const placeholder = pane.locator('[data-slot="visual-placeholder"]')
  const controls = [tool("Back"), tool("Forward"), tool("Reload"), address, tool("New tab"), browserMenu]
  // One page should leave the entire pane below the address row for the article.
  for (const width of [320, 360, 965]) {
    await page.setViewportSize({ width, height: 670 })
    await expect(pane.getByRole("button")).toHaveCount(5)
    await expect(pane.getByRole("tab")).toHaveCount(0)
    await expect(pane.getByRole("textbox")).toHaveCount(1)
    await expect(pane.getByText(/^(Agent idle|You're in control|An example paper)$/)).toBeHidden()
    // A fixed overlay must fit inside the layout viewport even with classic scrollbars.
    const frame = page.locator(".session-right-pane")
    await expect
      .poll(async () => {
        const box = await frame.boundingBox()
        return box && box.x >= 0 && box.x + box.width <= width
      })
      .toBe(true)
    for (const control of controls) await expect(control).toBeInViewport({ ratio: 0.99 })
    const row = await Promise.all(controls.map(async (control) => (await control.boundingBox())!))
    const centers = row.map((box) => box.y + box.height / 2)
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(4)
    for (let i = 1; i < row.length; i++) expect(row[i]!.x).toBeGreaterThanOrEqual(row[i - 1]!.x + row[i - 1]!.width - 1)
    const content = await placeholder.boundingBox()
    expect(content!.y - (await pane.boundingBox())!.y).toBeLessThan(60)

    // Without the native menu bridge, the dropdown must float over the page without resizing it.
    await browserMenu.click()
    await expect(dropdown).toBeInViewport({ ratio: 1 })
    await expect(pane.getByRole("dialog", { name: "Browser menu" })).toHaveCount(0)
    const trigger = row.at(-1)!
    const panel = (await dropdown.boundingBox())!
    expect(Math.abs(panel.y - (trigger.y + trigger.height + 5))).toBeLessThanOrEqual(1)
    // At the window edge the popover can shift inward to preserve its viewport padding.
    expect(Math.abs(panel.x + panel.width - (trigger.x + trigger.width))).toBeLessThanOrEqual(8)
    const overflow = await dropdown.evaluate((node) => ({
      x: node.scrollWidth - node.clientWidth,
      y: node.scrollHeight - node.clientHeight,
    }))
    expect(overflow).toEqual({ x: 0, y: 0 })
    expect(await placeholder.boundingBox()).toEqual(content)

    const actions = dropdown.getByRole("button")
    const tops = await actions.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top))
    for (let i = 1; i < tops.length; i++) expect(tops[i]!).toBeGreaterThan(tops[i - 1]!)
    await expect(actions.first()).toBeFocused()
    await page.keyboard.press("ArrowDown")
    await expect(actions.nth(1)).toBeFocused()
    await page.keyboard.press("ArrowUp")
    await expect(actions.first()).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(dropdown).toBeHidden()
    await expect(browserMenu).toBeFocused()
    expect(await placeholder.boundingBox()).toEqual(content)
  }
  await tool("New tab").click()
  await expect(address).toBeFocused()
  await expect(address).toHaveValue("")
  await address.fill("https://another.example.org/read")
  await address.press("Enter")
  await expect(address).toHaveValue(/another\.example\.org\/read\?token=/)
  await pane.getByRole("tab", { name: /An example paper/ }).click()
  await expect(address).toHaveValue("https://example.org/paper")
  const tabs = page.getByRole("button", { name: "All tabs" })
  await tabs.press("Enter")
  const menu = page.getByRole("menu", { name: "All tabs" })
  await expect(menu).toBeVisible()
  await expect(menu).not.toContainText("token=")
  await expect(menu.locator('[aria-current="page"]')).toContainText("An example paper")
  await expect(menu.getByRole("menuitem").first()).toBeFocused()
  await page.keyboard.press("End")
  await expect(menu.getByRole("menuitem").last()).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(address).toHaveValue(/another\.example\.org/)
  await browserMenu.click()
  await dropdown.getByRole("button", { name: "Page zoom 100%", exact: true }).click()
  const zoom = pane.getByRole("group", { name: "Page zoom", exact: true })
  await expect(zoom).toContainText("100%")
  await expect(page.getByRole("button", { name: "Page zoom 100%", exact: true })).toHaveCount(0)
  await zoom.getByRole("button", { name: "Zoom in" }).click()
  await expect(zoom).toContainText("110%")
  await expect(zoom.getByRole("button", { name: "Actual size" })).toBeEnabled()
  await zoom.getByRole("button", { name: "Actual size" }).click()
  await expect(zoom).toContainText("100%")
  await expect(zoom.getByRole("button", { name: "Close zoom" })).toBeVisible()
  await zoom.getByRole("button", { name: "Zoom out" }).press("Escape")
  await expect(zoom).toHaveCount(0)
  await tabs.click()
  await page.getByRole("menuitem", { name: /An example paper/ }).click()
  await expect(address).toHaveValue("https://example.org/paper")
  await browserMenu.click()
  await dropdown.getByRole("button", { name: "Find in page", exact: true }).click()
  const field = page.getByRole("textbox", { name: "Find in page" })
  await expect(field).toBeFocused()
  await field.fill("redshift")
  await expect(page.getByRole("search", { name: "Find in page" })).toContainText("1 / 2")
  await field.press("Escape")
  await expect(field).toHaveCount(0)
  await expect(address).toBeFocused()
  await address.fill("https://example.org/offline")
  await address.press("Enter")
  await expect(page.getByText("Check your connection.", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Try again", exact: true }).click()
  await expect(page.getByText("Check your connection.", { exact: true })).toHaveCount(0)
})

test("handing back sends just the continuation to the right chat and keeps the pending draft", async ({
  page,
  sdk,
  openSession,
}) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "requires the deterministic local model")
  await desktopBrowser(page)
  const sessionID = await openSession()
  const main = page.locator(promptSelector).first()
  await main.click()
  await page.keyboard.type("My unfinished message")
  await page.getByRole("button", { name: "Open the browser", exact: true }).click()
  const address = page.getByRole("textbox", { name: "Search Google or enter a URL" })
  await address.fill("spectra of distant galaxies")
  await address.press("Enter")
  const resume = page.getByRole("button", { name: "Hand back and continue", exact: true })
  const menu = page.getByRole("button", { name: "Browser menu", exact: true })
  await expect(menu).toBeVisible()
  await expect(resume).toHaveCount(0)
  await menu.click()
  await resume.click()
  await expect(resume).toHaveCount(0)
  await expect
    .poll(async () => {
      const messages = (await sdk.session.messages({ sessionID })).data ?? []
      return messages
        .filter((m) => m.info.role === "user")
        .map((m) => m.parts.flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : [])))
    })
    .toEqual([["Continue."]])
  await expect(main).toContainText("My unfinished message")
})

test("the browser side tab shows a transient public title and keeps its keyboard and close names", async ({
  page,
  openSession,
}) => {
  await desktopBrowser(page)
  await openSession()
  await page.getByRole("button", { name: "Open the browser", exact: true }).click()
  const tabs = page.getByRole("tablist", { name: "Contextual work tabs" })
  const browser = tabs.getByRole("tab", { name: "Browser", exact: true })
  await expect(browser).toHaveText("Browser")
  const field = page.getByRole("textbox", { name: "Search Google or enter a URL" })
  await field.fill("spectra of distant galaxies")
  await field.press("Enter")
  await expect(browser).toHaveText("An example paper")
  await expect(tabs.locator(".inspector-tab-pair[data-active=true]")).toHaveAttribute(
    "title",
    "Browser · An example paper",
  )
  const close = tabs.getByRole("button", { name: "Close Browser", exact: true })
  await expect(close).toBeVisible()
  const address = page.getByRole("textbox", { name: "Address", exact: true })
  await address.fill("https://example.org/offline")
  await address.press("Enter")
  await expect(browser).toHaveText("Browser")
  await page.getByRole("button", { name: "Try again", exact: true }).click()
  await expect(browser).toHaveText("An example paper")
  await close.click()
  await expect(browser).toHaveCount(0)
})
