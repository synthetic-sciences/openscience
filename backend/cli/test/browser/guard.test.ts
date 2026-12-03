import { expect, test } from "bun:test"
import { BrowserGuard } from "../../src/browser/guard"
import { VisualUnit } from "../../src/harness/visual"

test("the guard is per conversation", () => {
  BrowserGuard.refuse("ses_a", "Evil.Example.")
  BrowserGuard.markSignedInRead("ses_a")

  expect(BrowserGuard.refused("ses_a", "evil.example")).toBe(true)
  expect(BrowserGuard.refused("ses_a", "EVIL.example.")).toBe(true)
  expect(BrowserGuard.refused("ses_a", "other.example")).toBe(false)
  expect(BrowserGuard.signedInRead("ses_a")).toBe(true)

  expect(BrowserGuard.refused("ses_b", "evil.example")).toBe(false)
  expect(BrowserGuard.signedInRead("ses_b")).toBe(false)

  BrowserGuard.clear("ses_a")
  expect(BrowserGuard.refused("ses_a", "evil.example")).toBe(false)
  expect(BrowserGuard.signedInRead("ses_a")).toBe(false)
})

test("deleting a conversation clears its guard", async () => {
  BrowserGuard.refuse("ses_gone", "evil.example")
  BrowserGuard.markSignedInRead("ses_gone")
  BrowserGuard.markSignedInRead("ses_kept")
  const hooks = await VisualUnit({} as Parameters<typeof VisualUnit>[0])
  await hooks.event?.({
    event: { type: "session.deleted", properties: { info: { id: "ses_gone" } } },
  } as Parameters<NonNullable<typeof hooks.event>>[0])
  expect(BrowserGuard.refused("ses_gone", "evil.example")).toBe(false)
  expect(BrowserGuard.signedInRead("ses_gone")).toBe(false)
  expect(BrowserGuard.signedInRead("ses_kept")).toBe(true)
  BrowserGuard.clear("ses_kept")
})
