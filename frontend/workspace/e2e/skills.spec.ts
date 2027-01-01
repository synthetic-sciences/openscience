import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { projectPathname, projectSegment } from "../src/utils/project-route"
import { test, expect } from "./fixtures"
import { createSdk, openSettings, promptSelector, trustProject } from "./utils"

async function openSkills(page: import("@playwright/test").Page) {
  // Skills live in the settings dialog now, not a top-level tab.
  const dialog = await openSettings(page)
  await dialog.getByRole("button", { name: "Skills", exact: true }).click()
  await expect(dialog.getByRole("region", { name: "Skills settings" })).toBeVisible()
  return dialog
}

test("skills can be searched and disabled", async ({ page, gotoSession }) => {
  await gotoSession()
  const dialog = await openSkills(page)

  // The tallies live on the view switch: "All 368", "Core 18", ...
  await expect(dialog.getByRole("button", { name: /^All \d+$/ })).toBeVisible()
  await expect(dialog.getByRole("button", { name: /^Library \d+$/ })).toBeVisible()

  const search = dialog.getByPlaceholder("Search skills")
  // Exercise search against the catalog the runtime actually returned. Skill
  // bundles can differ across source, packaged, and signed-in installations.
  const firstSkill = dialog.getByRole("listitem").first()
  const details = firstSkill.getByRole("button", { name: /^Details for / })
  await expect(firstSkill.locator("code")).toBeHidden()
  await details.press("Enter")
  await expect(details).toHaveAttribute("aria-expanded", "true")
  await expect(firstSkill.locator("code")).toBeVisible()
  const slug = ((await firstSkill.locator("code").textContent()) ?? "").trim()
  expect(slug).toMatch(/^\/[a-z0-9-]+$/)
  await details.press("Space")
  await expect(firstSkill.locator("code")).toBeHidden()
  const knownSkill = slug.slice(1)
  await search.fill(knownSkill)
  const skill = dialog.getByRole("listitem").filter({ hasText: `/${knownSkill}` })
  await expect(skill).toBeVisible()

  const toggle = skill.locator('[data-action="skill-toggle"]')
  await expect(toggle).toBeVisible()
  const initiallyEnabled = (await toggle.getAttribute("data-checked")) !== null
  await toggle.click()
  await expect.poll(async () => (await toggle.getAttribute("data-checked")) !== null).toBe(!initiallyEnabled)
  await toggle.click()
  await expect.poll(async () => (await toggle.getAttribute("data-checked")) !== null).toBe(initiallyEnabled)
  // The checked state is optimistic. Wait until both serialized config writes
  // (and their instance disposals) have completed before this browser context
  // closes, otherwise the next spec can bootstrap against an in-flight reset.
  await expect(skill).not.toHaveAttribute("aria-busy", "true", { timeout: 15_000 })
  await search.clear()
  const sources = dialog.getByRole("button", { name: /^Sources \d+ folders?/ })
  await expect(sources).toHaveAttribute("aria-expanded", "false")
  await sources.press("Enter")
  await expect(sources).toHaveAttribute("aria-expanded", "true")
  await sources.press("Space")
  await expect(sources).toHaveAttribute("aria-expanded", "false")
})

test("long skill descriptions, policy and duplicate paths stay readable at phone width", async ({
  page,
  gotoSession,
}) => {
  const name = "long-personal-skill-name"
  const path = `/projects/${"catalog".repeat(30)}`
  const location = `${path}/${name}/SKILL.md`
  const description = `Read a **report**. Details follow at ${location}`
  await page.route(
    (url) => url.pathname === "/skill",
    (route) => route.fulfill({ json: [{ name, description, location, origin: "user", permission_action: "deny" }] }),
  )
  await page.route(
    (url) => url.pathname === "/settings/skills/paths",
    (route) =>
      route.fulfill({
        json: {
          roots: [{ path, kind: "runtime", skills: 1, shadowed: 1 }],
          shadowed: [{ name, location: `/other/${name}/SKILL.md`, by: location }],
        },
      }),
  )
  await gotoSession()
  const dialog = await openSkills(page)
  const skill = dialog.getByRole("listitem").filter({ hasText: "Long personal skill name" })
  const details = skill.getByRole("button", { name: /^Details for / })
  await expect(details).toContainText("Read a report")
  await details.click()
  await dialog.getByRole("button", { name: /^Sources \d+ folders?/ }).click()
  await dialog.getByRole("button", { name: "Duplicate skills" }).click()
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 })
    await expect(skill.getByText("Blocked by policy")).toBeVisible()
    await expect(skill.getByText(description)).toBeVisible()
    await expect(skill.getByRole("switch")).toBeDisabled()
    await expect(dialog.getByRole("button", { name: `Remove ${path}` })).toBeVisible()
    const duplicates = dialog.getByRole("list", { name: "Duplicate skills" })
    await expect(duplicates.getByText(location, { exact: true })).toBeVisible()
    for (const item of [skill, duplicates, dialog.getByRole("listitem").filter({ hasText: "Registered" })]) {
      expect(await item.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
    }
  }
})

test("skills can be authored from scratch", async ({ page, gotoSession }) => {
  await gotoSession()
  let dialog = await openSkills(page)

  // Both keyboard and pointer users must reach the menu through the dialog's
  // accessible tree. A visually open portal under aria-hidden is not enough.
  const add = dialog.getByRole("button", { name: "Add skill", exact: true })
  await add.focus()
  await add.press("ArrowDown")
  const scratch = dialog.getByRole("menuitem", { name: "Write from scratch", exact: true })
  await expect(scratch).toBeVisible()
  await page.keyboard.press("Home")
  await expect(scratch).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(dialog.getByRole("heading", { name: "Write a new skill" })).toBeVisible()
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()

  const name = `e2e-skill-${Date.now()}`
  const description = "Created by the isolated browser E2E suite"
  const body = "Run the requested check and report the result."
  const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
  await add.click()
  await scratch.click()

  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name)
  await dialog.getByLabel("Description").fill(description)
  await dialog.getByLabel("Instructions (Markdown)").fill(body)
  for (const panel of ["General", "Network", "Models", "Skills"]) {
    await dialog.getByRole("button", { name: panel, exact: true }).click()
  }
  const field = dialog.getByLabel("Name", { exact: true })
  await expect(field).toHaveValue(name)
  await expect(dialog.getByLabel("Description", { exact: true })).toHaveValue(description)
  await expect(dialog.getByLabel("Instructions (Markdown)")).toHaveValue(body)
  await field.press("Escape")
  const confirmation = dialog.getByRole("alertdialog", { name: "Discard unsaved skill changes?" })
  await expect(confirmation).toBeVisible()
  await confirmation.getByRole("button", { name: "Keep editing" }).click()
  await expect(field).toBeFocused()
  const saving = page.waitForResponse(
    (response) => response.request().method() === "PUT" && new URL(response.url()).pathname === `/skill/${name}`,
  )
  await dialog.getByRole("button", { name: "Create skill", exact: true }).click()
  const response = await saving
  expect(response.status()).toBe(200)
  expect(response.request().postDataJSON()).toEqual({ content })
  const saved = await response.json()
  expect(saved.name).toBe(name)
  expect(saved.description).toBe(description)

  const search = dialog.getByPlaceholder("Search skills")
  await expect(search).toBeVisible()
  await search.fill(name)
  await expect(
    dialog
      .getByRole("listitem")
      .filter({ hasText: `/${name}` })
      .locator("code"),
  ).toHaveText(`/${name}`)

  await page.reload()
  dialog = await openSkills(page)
  await dialog.getByPlaceholder("Search skills").fill(name)
  await expect(
    dialog
      .getByRole("listitem")
      .filter({ hasText: `/${name}` })
      .locator("code"),
  ).toHaveText(`/${name}`)

  // The Personal view lists what the user wrote, installed, or keeps in the project.
  await dialog.getByPlaceholder("Search skills").fill("")
  const personal = dialog.getByRole("group", { name: "Skill library views" }).getByRole("button", { name: /^Personal/ })
  await personal.click()
  await expect(personal).toHaveAttribute("aria-pressed", "true")
  await expect(
    dialog
      .getByRole("listitem")
      .filter({ hasText: `/${name}` })
      .locator("code"),
  ).toHaveText(`/${name}`)
  await expect(dialog.getByRole("button", { name: `Edit ${name}`, exact: true })).toBeAttached()
})

test("a skill can be switched again while the list loads after the last change", async ({ page, gotoSession }) => {
  await page.route(/\/skill(\?|$)/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    await route.continue()
  })
  await gotoSession()
  const toggle = (await openSkills(page)).locator('[data-action="skill-toggle"]').first()
  await expect(toggle).toBeVisible()
  const on = async () => (await toggle.getAttribute("data-checked")) !== null
  const start = await on()
  for (const expected of [!start, start, !start, start]) {
    await toggle.click()
    await expect.poll(on).toBe(expected)
  }
  // The last choice stays when every list has arrived.
  await page.waitForTimeout(2_500)
  expect(await on()).toBe(start)
})

test("a local folder kept for a project belongs to the open project", async ({ page, directory }) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "openscience-skill-folder-"))
  // Not the project where the server started, which hides a request without a project.
  const root = path.join(base, "project")
  const pack = path.join(base, "pack")
  const name = `folder-skill-${Date.now()}`
  await fs.mkdir(path.join(pack, name), { recursive: true })
  await fs.writeFile(
    path.join(pack, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: From a local folder\n---\n\nUse it.\n`,
  )
  await fs.mkdir(root)
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.org", ...args], { cwd: root })
  git("init", "-q")
  git("commit", "-q", "--allow-empty", "-m", "start")
  const sdk = createSdk(root)
  const listed = async (client: ReturnType<typeof createSdk>) =>
    ((await client.app.skills()).data ?? []).some((skill) => skill.name === name)
  try {
    const project = (await sdk.project.current()).data!
    await trustProject(sdk, root)
    await page.goto(projectPathname(projectSegment(project, root)))
    await expect(page.locator(promptSelector)).toBeVisible()

    const dialog = await openSkills(page)
    await dialog.getByRole("button", { name: "Add skill", exact: true }).click()
    await dialog.getByRole("menuitem", { name: "Add a local folder" }).click()
    await dialog.getByLabel("Folder path").fill(pack)
    await dialog.getByLabel("How long to keep this folder").selectOption("project")
    // The page must stay on screen while it reads the list again.
    await page.route(/\/(skill|settings\/skills\/paths)$/, async (route) => {
      if (route.request().method() === "GET") await new Promise((resolve) => setTimeout(resolve, 300))
      await route.continue()
    })
    await dialog.getByRole("button", { name: "Add folder", exact: true }).click()
    await expect(dialog.getByRole("listitem").filter({ hasText: "From a local folder" })).toBeVisible()
    expect(await listed(sdk)).toBe(true)
    expect(await listed(createSdk(directory))).toBe(false)

    await dialog.getByRole("button", { name: /^Sources \d+ folders?/ }).click()
    await dialog.getByRole("button", { name: `Remove ${pack}` }).click()
    await expect(dialog.getByRole("button", { name: `Remove ${pack}` })).toBeHidden()
    expect(await listed(sdk)).toBe(false)
    expect((await sdk.config.get()).data?.skills?.paths ?? []).not.toContain(pack)
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})
