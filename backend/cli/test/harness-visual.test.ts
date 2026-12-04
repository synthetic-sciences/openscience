import { afterEach, expect, test } from "bun:test"
import type { PluginInput } from "@synsci/plugin"
import { Config } from "../src/config/config"
import { Harness } from "../src/harness"
import { HarnessState } from "../src/harness/state"
import { VisualUnit } from "../src/harness/visual"
import { Instance } from "../src/project/instance"
import { VisualNotes } from "../src/visual/notes"
import { tmpdir } from "./fixture/fixture"

afterEach(() => {
  HarnessState.reset()
  VisualNotes.clear("ses_v")
})

const at = (h: number, m: number) => new Date(2026, 0, 2, h, m).getTime()

async function lines(unit: Awaited<ReturnType<typeof VisualUnit>>, sessionID = "ses_v") {
  const output = { lines: [] as string[], status: [] as string[], rules: [] as string[] }
  await unit["env.lines"]!({ sessionID, model: {} as never }, output)
  expect(output.lines).toEqual([])
  expect(output.rules).toEqual([])
  return output.status
}

test("adds nothing for a session with no notes", async () => {
  const unit = await VisualUnit({} as PluginInput)
  expect(await lines(unit)).toEqual([])
})

test("adds one status line with the merged note, then nothing on the next request", async () => {
  const unit = await VisualUnit({} as PluginInput)
  VisualNotes.push("ses_v", "took_over", at(9, 5))
  VisualNotes.push("ses_v", "handed_back", at(9, 7))
  expect(await lines(unit)).toEqual([
    "The person used the browser and handed it back; recapture before relying on it. (09:07)",
  ])
  expect(await lines(unit)).toEqual([])
})

test("a second take-over after a hand-back is delivered again (the time suffix keeps it distinct)", async () => {
  const unit = await VisualUnit({} as PluginInput)
  VisualNotes.push("ses_v", "took_over", at(9, 5))
  const first = await lines(unit)
  VisualNotes.push("ses_v", "handed_back", at(9, 6))
  await lines(unit)
  VisualNotes.push("ses_v", "took_over", at(9, 8))
  const second = await lines(unit)
  expect(first).toEqual(["The person is using the browser; carry on with other work. (09:05)"])
  expect(second).toEqual(["The person is using the browser; carry on with other work. (09:08)"])
  // prompt.ts delivers a status when its joined text differs from the last delivered key
  expect(second.join("\n")).not.toBe(first.join("\n"))
})

test("deleting the session drops pending notes", async () => {
  const unit = await VisualUnit({} as PluginInput)
  VisualNotes.push("ses_v", "took_over", at(9, 5))
  await unit.event!({ event: { type: "session.deleted", properties: { info: { id: "ses_v" } } } as never })
  expect(await lines(unit)).toEqual([])
})

test("harness.visual=false removes the unit", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const config = await Config.get()
      expect(Harness.enabled(config, "visual")).toBe(true)
      const before = Harness.units(config)
      expect(before).toContain(VisualUnit)
      const after = Harness.units({ ...config, harness: { visual: false } })
      expect(after).not.toContain(VisualUnit)
      expect(after).toHaveLength(before.length - 1)
    },
  })
})

test("a hand-back the handover waited for leaves no line, not even an earlier take-over", async () => {
  const unit = await VisualUnit({} as PluginInput)
  VisualNotes.push("ses_v", "took_over", at(9, 5))
  const waiting = VisualNotes.waitHandBack("ses_v", new AbortController().signal, 60_000)
  VisualNotes.push("ses_v", "handed_back", at(9, 7))
  expect(await waiting).toBe("handed_back")
  expect(await lines(unit)).toEqual([])
})
