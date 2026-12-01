import { test, expect } from "./fixtures"

test("an answer citation opens its archived passage and survives a reload", async ({ page, sdk, gotoSession }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "Uses the isolated model to seed an answer.")
  const session = await sdk.session.create({ title: "Cited edition" }).then((r) => r.data!)
  try {
    await sdk.session.prompt({
      sessionID: session.id,
      model: { providerID: "e2e", modelID: "echo" },
      parts: [{ type: "text", text: "Which page supports the result?" }],
    })
    const transcript = await sdk.session.messages({ sessionID: session.id }).then((r) => r.data!)
    const citationID = "b".repeat(64)
    for (const message of transcript) {
      if (message.info.role !== "assistant") continue
      for (const part of message.parts)
        if (part.type === "text") part.text = "The estimate increased. [Page 2](#paper-" + citationID + ")."
    }
    await page.route(new RegExp("/session/" + session.id + "/message(?:\\?|$)"), (r) => r.fulfill({ json: transcript }))
    await page.route("**/project/current/papers/citations/**", (r) =>
      r.fulfill({
        json: {
          paper: {
            id: "work",
            title: "Measuring the effect",
            sources: ["openalex"],
            identifiers: ["doi:10.1000/test"],
            notes: ["Compare estimates"],
          },
          scope: "pdf",
          reference: "https://doi.org/10.1000/test",
          digest: "a".repeat(64),
          page: 2,
          excerpt: "The adjusted estimate was 14.",
          status: "changed",
          observedAt: 1000,
        },
      }),
    )
    await gotoSession(session.id)
    await page.getByRole("link", { name: "Page 2" }).click()
    const dialog = page.getByRole("dialog", { name: "Cited passage" })
    await expect(dialog.getByText("The adjusted estimate was 14.")).toBeVisible()
    await expect(dialog.getByText(/A later read found a different edition/)).toBeVisible()
    await expect(page).toHaveURL(new RegExp("#paper-" + citationID + "$"))
    await page.reload()
    await expect(dialog.getByRole("heading", { name: "Measuring the effect" })).toBeVisible()
    await dialog.getByText("Source and edition").click()
    await expect(dialog.getByRole("link", { name: "Open source record" })).toHaveAttribute(
      "href",
      "https://doi.org/10.1000/test",
    )
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click()
    await expect(dialog).toHaveCount(0)
    await expect(page).not.toHaveURL(/#paper-/)
    await page.route("**/project/current/papers/citations/**", (route) =>
      route.fulfill({ status: 404, json: { message: "Unavailable" } }),
    )
    await page.getByRole("link", { name: "Page 2" }).click()
    await expect(dialog.getByRole("alert")).toHaveText("The citation is unavailable in this project.")
  } finally {
    await sdk.session.delete({ sessionID: session.id })
  }
})
