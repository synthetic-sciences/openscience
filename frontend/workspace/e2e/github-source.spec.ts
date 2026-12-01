import { test, expect } from "./fixtures"
import { createSdk, openSettings, promptSelector } from "./utils"

test("connects one GitHub file, refreshes its branch and opens the original revision from a chat", async ({ page }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "Uses the isolated deterministic research model.")
  const project = (await createSdk().global.project.create({ name: "GitHub source fixtures" })).data!
  const sdk = createSdk(project.worktree)
  const session = (await sdk.session.create({ title: "Source revisions" })).data!
  const selection = "151c0905-8fff-4e7b-8d1a-e71c51c4c250",
    first = "a".repeat(40),
    next = "b".repeat(40)
  const path = "src/fit.py",
    repository = "lab-fixture/analysis",
    ref = "study",
    state = { selected: false, allowed: true, revision: first }
  const source = (revision: string) => ({
    selection,
    ref,
    repository,
    path,
    access: "public",
    repositoryID: 91,
    visibility: "public",
    commit: revision,
    blob: "d".repeat(40),
    size: 7,
    checked: 100,
    url: "https://github.com/" + repository + "/blob/" + revision + "/" + path,
  })
  await page.route(/\/project\/current\/github-files(?:\/|\?|$)/, async (route) => {
    const req = route.request(),
      url = new URL(req.url())
    if (url.pathname.endsWith("/content")) {
      if (!state.selected || !state.allowed)
        return route.fulfill({
          status: 403,
          json: { message: "GitHub no longer permits this connection to read the selected path." },
        })
      const rev = url.searchParams.get("commit")!
      return route.fulfill({ json: { source: source(rev), text: rev === first ? "score = 5" : "score = 7" } })
    }
    if (req.method() === "POST" && url.pathname.endsWith("/refresh")) {
      state.revision = next
      return route.fulfill({ json: source(next) })
    }
    if (req.method() === "POST") {
      expect(req.postDataJSON()).toEqual({ repository, path, ref, access: "public" })
      state.selected = true
      return route.fulfill({ json: source(first) })
    }
    return route.fulfill({ json: state.selected ? [source(state.revision)] : [] })
  })
  try {
    const answer = (
      await sdk.session.prompt({
        sessionID: session.id,
        model: { providerID: "e2e", modelID: "echo" },
        parts: [{ type: "text", text: "Check the code." }],
      })
    ).data!
    const part = answer.parts.find((p) => p.type === "text")!
    await sdk.part.update({
      sessionID: session.id,
      messageID: answer.info.id,
      partID: part.id,
      part: {
        ...part,
        type: "text",
        text: "Read the [selected implementation](#github-file-" + selection + "-" + first + ").",
      },
    })
    await page.goto("/" + project.id + "/session/" + session.id)
    await expect(page.locator(promptSelector)).toBeVisible()
    const settings = await openSettings(page)
    await settings.getByRole("button", { name: "Workspaces", exact: true }).click()
    await settings.getByText("Add a GitHub file", { exact: true }).click()
    await settings.getByLabel("Repository", { exact: true }).fill(repository)
    await settings.getByLabel("Branch or commit", { exact: true }).fill(ref)
    await settings.getByLabel("File path", { exact: true }).fill(path)
    await settings.getByRole("button", { name: "Connect GitHub file", exact: true }).click()
    await expect(settings.getByText(path, { exact: true })).toBeVisible()
    await settings.getByRole("button", { name: "Refresh file", exact: true }).click()
    await expect(settings.getByText(new RegExp(next.slice(0, 12)))).toBeVisible()
    await settings.getByRole("button", { name: "Close", exact: true }).click()
    await page.getByRole("link", { name: "selected implementation" }).click()
    const dialog = page.getByRole("dialog", { name: "GitHub source file" })
    await expect(dialog.getByText("score = 5")).toBeVisible()
    await expect(dialog.getByRole("link", { name: "Open this revision on GitHub" })).toHaveAttribute(
      "href",
      source(first).url,
    )
    state.allowed = false
    await page.reload()
    await expect(dialog.getByRole("alert")).toContainText("no longer permits")
    await expect(dialog.getByText("score = 5")).toHaveCount(0)
  } finally {
    await sdk.project.update({ projectID: project.id, archived: true })
  }
})
