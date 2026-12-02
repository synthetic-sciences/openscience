import { expect, test } from "bun:test"
import { CodexUsage } from "../../src/plugin/codex-usage"

test("parses the live Codex usage headers", () => {
  const h = new Headers({
    "x-codex-plan-type": "prolite",
    "x-codex-primary-used-percent": "37",
    "x-codex-primary-window-minutes": "10080",
    "x-codex-primary-reset-at": "1796797486",
    "x-codex-secondary-window-minutes": "0",
    "x-codex-secondary-reset-at": "",
    "x-codex-credits-has-credits": "False",
    "x-codex-credits-balance": "0",
    "x-codex-credits-unlimited": "False",
  })
  expect(CodexUsage.parse(h)).toEqual({
    plan: "prolite",
    windows: [{ name: "primary", usedPercent: 37, windowMinutes: 10080, resetAt: 1796797486_000 }],
    credits: { has: false, unlimited: false, balance: 0 },
  })
})

test("no usage headers parse to undefined", () => {
  expect(CodexUsage.parse(new Headers())).toBeUndefined()
  expect(CodexUsage.parse(new Headers({ "content-type": "text/event-stream" }))).toBeUndefined()
})

test("credit flags are case-insensitive", () => {
  const info = CodexUsage.parse(
    new Headers({
      "x-codex-credits-has-credits": "TRUE",
      "x-codex-credits-unlimited": "true",
      "x-codex-credits-balance": "12.5",
    }),
  )
  expect(info?.credits).toEqual({ has: true, unlimited: true, balance: 12.5 })
})

test("a non-positive reset-at omits the window", () => {
  const info = CodexUsage.parse(
    new Headers({
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": "0",
    }),
  )
  expect(info?.windows).toEqual([])
})
