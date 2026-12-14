import { expect, test } from "./fixtures"

test.use({ hasTouch: true })

test("touch menus preserve prompt alignment and undo and restore a reply", async ({ page, openSession, sdk }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "Requires the isolated deterministic model.")
  await page.setViewportSize({ width: 320, height: 720 })
  const sessionID = await openSession("Mobile message actions")
  await sdk.session.prompt({
    sessionID,
    model: { providerID: "e2e", modelID: "echo" },
    parts: [{ type: "text", text: "Compare annual forecasts to monthly observations. E2E_OK_401" }],
  })
  const reply = page.getByText("E2E_OK_401", { exact: true })
  await expect(reply).toBeVisible()
  const prompt = page.locator('[data-slot="user-message-row"]')
  const layout = await prompt.evaluate((row) => {
    const bubble = row.querySelector('[data-slot="user-message-content"]')!.getBoundingClientRect()
    const bar = row.querySelector('[data-slot="user-message-copy-wrapper"]')!.getBoundingClientRect()
    const buttons = Array.from(row.querySelectorAll("button"), (button) => button.getBoundingClientRect())
    return {
      aligned: Math.abs(bubble.right - bar.right) < 1 && Math.abs(row.getBoundingClientRect().right - bubble.right) < 1,
      below: bar.top >= bubble.bottom,
      touch: buttons.filter((box) => box.width > 0).every((box) => box.width >= 44 && box.height >= 44),
    }
  })
  expect(layout).toEqual({ aligned: true, below: true, touch: true })
  await prompt.getByRole("button", { name: "More prompt actions" }).tap()
  await page.getByRole("menuitem", { name: "Bookmark prompt", exact: true }).tap()
  await expect(prompt.getByRole("button", { name: "Remove prompt bookmark" })).toBeVisible()
  await page.getByRole("button", { name: "More response actions" }).tap()
  const undo = page.getByRole("menuitem", { name: "Undo from here" })
  await expect(undo).toBeInViewport({ ratio: 1 })
  await undo.tap()
  await expect(reply).toBeHidden()
  await page.getByRole("button", { name: "Restore", exact: true }).tap()
  await expect(reply).toBeVisible()
  await expect(prompt.getByRole("button", { name: "Remove prompt bookmark" })).toBeVisible()
})

test("keeps the composer and Tools menu contained at release viewports", async ({ page, openSession }) => {
  await openSession("e2e responsive composer")

  const sizes = [
    { width: 1440, height: 900 },
    { width: 760, height: 760 },
    { width: 390, height: 760 },
    { width: 320, height: 760 },
  ]

  for (const viewport of sizes) {
    await page.setViewportSize(viewport)

    const composer = page.locator("form.workspace-composer")
    await expect(composer.getByRole("group", { name: "Model, effort, and send", exact: true })).toBeVisible()
    const research = composer.locator(".workspace-composer__research-tools > summary")
    await expect(composer).toBeVisible()
    await expect(research).toHaveAccessibleName("Tools")
    await expect(composer.locator("[data-model-effort-chip]")).toHaveAccessibleName(/Provider default/)
    await research.press("Enter")

    const menu = composer.getByRole("group", { name: "Tools", exact: true })
    await expect(menu).toBeVisible()
    const geometry = await composer.evaluate((form, size) => {
      const box = (selector: string) => {
        const rect = (selector === ":scope" ? form : form.querySelector<HTMLElement>(selector))?.getBoundingClientRect()
        if (!rect) throw new Error(`Missing ${selector}`)
        return {
          x: Math.round(rect.x * 10) / 10,
          y: Math.round(rect.y * 10) / 10,
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
          right: Math.round(rect.right * 10) / 10,
          bottom: Math.round(rect.bottom * 10) / 10,
        }
      }
      return {
        viewport: size,
        composer: box(":scope"),
        controls: box('[data-slot="prompt-controls"]'),
        actions: box(".workspace-composer__actions"),
        research: box(".workspace-composer__research-tools > summary"),
        attach: box(".workspace-composer__attach"),
        effort: box("[data-model-effort-chip]"),
        model: box("[data-model-settings-trigger]"),
        send: box(".workspace-composer__send"),
        menu: box(".workspace-composer__research-tools-menu"),
        delegation: box('.workspace-composer__research-slider [role="radiogroup"]'),
      }
    }, viewport)

    console.log(`composer-geometry ${JSON.stringify(geometry)}`)
    expect(geometry.composer.x).toBeGreaterThanOrEqual(0)
    expect(geometry.composer.right).toBeLessThanOrEqual(viewport.width)
    expect(geometry.menu.x).toBeGreaterThanOrEqual(0)
    expect(geometry.menu.right).toBeLessThanOrEqual(viewport.width)
    for (const target of [geometry.attach, geometry.research, geometry.model, geometry.effort, geometry.send]) {
      expect(target.width).toBeGreaterThanOrEqual(44)
      expect(target.height).toBeGreaterThanOrEqual(44)
    }
    expect(geometry.delegation.width).toBeGreaterThanOrEqual(32)
    expect(geometry.delegation.height).toBeGreaterThanOrEqual(32)
    expect(geometry.controls.right).toBeLessThanOrEqual(geometry.actions.x)
    expect(geometry.research.y).toBeCloseTo(geometry.model.y, 0)
    expect(geometry.attach.right).toBeLessThanOrEqual(geometry.research.x)
    expect(geometry.research.right).toBeLessThanOrEqual(geometry.model.x)
    expect(geometry.model.right).toBeLessThanOrEqual(geometry.effort.x)
    expect(geometry.effort.right).toBeLessThanOrEqual(geometry.send.x)
    expect(geometry.send.right).toBeLessThanOrEqual(geometry.composer.right)

    await research.click()
    await expect(menu).toBeHidden()
  }
})
