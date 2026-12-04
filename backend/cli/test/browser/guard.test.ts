import { expect, test } from "bun:test"
import { BrowserGuard } from "../../src/browser/guard"
import { VisualUnit } from "../../src/harness/visual"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { tmpdir } from "../fixture/fixture"

async function deleted(id: string) {
  const hooks = await VisualUnit({} as Parameters<typeof VisualUnit>[0])
  await hooks.event?.({
    event: { type: "session.deleted", properties: { info: { id } } },
  } as Parameters<NonNullable<typeof hooks.event>>[0])
}

test("the guard is per conversation", async () => {
  await BrowserGuard.refuse("ses_a", "Evil.Example.")
  await BrowserGuard.markSignedInRead("ses_a")

  expect(await BrowserGuard.refused("ses_a", "evil.example")).toBe(true)
  expect(await BrowserGuard.refused("ses_a", "EVIL.example.")).toBe(true)
  expect(await BrowserGuard.refused("ses_a", "other.example")).toBe(false)
  expect(await BrowserGuard.signedInRead("ses_a")).toBe(true)

  expect(await BrowserGuard.refused("ses_b", "evil.example")).toBe(false)
  expect(await BrowserGuard.signedInRead("ses_b")).toBe(false)

  BrowserGuard.clear("ses_a")
  expect(await BrowserGuard.refused("ses_a", "evil.example")).toBe(false)
  expect(await BrowserGuard.signedInRead("ses_a")).toBe(false)
})

test("a refused Unicode host matches its punycode form and back", async () => {
  await BrowserGuard.refuse("ses_idn", "bücher.example")
  expect(await BrowserGuard.refused("ses_idn", "xn--bcher-kva.example")).toBe(true)
  await BrowserGuard.refuse("ses_idn", "xn--mnchen-3ya.example")
  expect(await BrowserGuard.refused("ses_idn", "München.Example.")).toBe(true)
  BrowserGuard.clear("ses_idn")
})

test("deleting a conversation clears its guard", async () => {
  await BrowserGuard.refuse("ses_gone", "evil.example")
  await BrowserGuard.markSignedInRead("ses_gone")
  await BrowserGuard.markSignedInRead("ses_kept")
  await deleted("ses_gone")
  expect(await BrowserGuard.refused("ses_gone", "evil.example")).toBe(false)
  expect(await BrowserGuard.signedInRead("ses_gone")).toBe(false)
  expect(await BrowserGuard.signedInRead("ses_kept")).toBe(true)
  BrowserGuard.clear("ses_kept")
})

test("the guard belongs to the root conversation: workers share it, deleting the root clears it", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const lead = await Session.create({})
      const worker = await Session.create({ parentID: lead.id })
      const nested = await Session.create({ parentID: worker.id })
      const other = await Session.create({})
      expect(await BrowserGuard.root(nested.id)).toBe(lead.id)

      // The lead's browsing reaches its workers.
      await BrowserGuard.refuse(lead.id, "refused.example")
      await BrowserGuard.markSignedInRead(lead.id)
      expect(await BrowserGuard.refused(worker.id, "refused.example")).toBe(true)
      expect(await BrowserGuard.signedInRead(nested.id)).toBe(true)

      // A worker's refusal is the conversation's too.
      await BrowserGuard.refuse(nested.id, "worker-refused.example")
      expect(await BrowserGuard.refused(lead.id, "worker-refused.example")).toBe(true)
      expect(await BrowserGuard.refused(other.id, "refused.example")).toBe(false)

      // Deleting a worker leaves the conversation's guard; deleting the root clears it.
      await deleted(worker.id)
      expect(await BrowserGuard.signedInRead(lead.id)).toBe(true)
      await deleted(lead.id)
      expect(await BrowserGuard.signedInRead(lead.id)).toBe(false)
      expect(await BrowserGuard.refused(lead.id, "refused.example")).toBe(false)
    },
  })
})
