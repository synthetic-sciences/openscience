import { expect, test } from "bun:test"
import { networkChoice, networkChoices, networkSummary } from "./sandbox-network"

test("a working sandbox offers no network or only the listed hosts", () => {
  expect(networkChoices(true).map((choice) => choice.value)).toEqual(["deny", "allowlist"])
  expect(networkChoice("deny", true).value).toBe("deny")
  expect(networkChoice("allowlist", true).label).toBe("Only listed hosts")
  // The sandbox gives no sockets for "allow" either, so the page must not say that it does.
  expect(networkChoice("allow", true).value).toBe("deny")
  expect(networkChoice(undefined, true).value).toBe("deny")
})

test("without a working sandbox every stored value stays visible", () => {
  for (const value of ["allow", "deny", "allowlist"] as const) expect(networkChoice(value, false).value).toBe(value)
})

test("the page says that all access is denied only when it is", () => {
  expect(networkSummary("deny", true)).toContain("All network access is denied")
  expect(networkSummary("allowlist", true)).not.toContain("denied")
  expect(networkSummary("allowlist", true)).toContain("Network page")
  // The list of a new installation is not empty.
  expect(networkSummary("allowlist", true)).toContain("All service groups there are on")
  expect(networkSummary("allowlist", false)).toBe("Network isolation is unavailable.")
})
