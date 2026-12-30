import { expect, test } from "bun:test"
import { networkStatus } from "../../src/cli/cmd/sandbox"

test("the status says what the network setting does, not that it is open", () => {
  // The sandbox closes the network with both, so `allow` alone would mislead.
  for (const setting of ["allow", "deny", undefined] as const)
    expect(networkStatus(setting), String(setting)).toBe("closed (a command that needs it asks you first)")
  expect(networkStatus("allowlist")).toBe("only the hosts in Settings → Network (another host asks you first)")
})
