import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Global } from "../../src/global"
import { EgressRules } from "../../src/sandbox/egress-rules"
import { Network } from "../../src/settings/network"

const PUBLIC = "93.184.216.34"
const resolved = async () => [PUBLIC]
const entries = (...values: string[]) => values.map(EgressRules.parse)

afterEach(async () => {
  await fs.rm(path.join(Global.Path.data, "settings", "blocked.json"), { force: true })
  await Network.set({ allowlistEnabled: false, enabled: ["package-management"], custom: [] })
})

describe("EgressRules.parse", () => {
  test("reads a host, its subdomains and a port", () => {
    expect(EgressRules.parse("pypi.org")).toEqual({ host: "pypi.org", subdomains: false, typed: "pypi.org" })
    expect(EgressRules.parse("*.pypi.org")).toEqual({ host: "pypi.org", subdomains: true, typed: "*.pypi.org" })
    expect(EgressRules.parse("pypi.org:8443")).toMatchObject({ host: "pypi.org", port: 8443 })
    expect(EgressRules.parse("PyPI.org.")).toMatchObject({ host: "pypi.org" })
  })

  test.each([
    "",
    "*",
    "*.org",
    "a.*.org",
    "*pypi.org",
    "localhost",
    "10.0.0.1",
    "[::1]",
    "https://pypi.org",
    "pypi.org/simple",
    "pypi.org:0",
    "pypi.org:70000",
    "pypi.org:",
    "pypi.org:https",
  ])("refuses %p", (value) => {
    expect(() => EgressRules.parse(value)).toThrow()
  })
})

describe("EgressRules.matches", () => {
  test("a host does not cover its subdomains, and a wildcard does not cover the host", () => {
    expect(EgressRules.matches(entries("pypi.org"), "pypi.org", 443)).toBe(true)
    expect(EgressRules.matches(entries("pypi.org"), "evil.pypi.org", 443)).toBe(false)
    expect(EgressRules.matches(entries("*.pypi.org"), "files.pypi.org", 443)).toBe(true)
    expect(EgressRules.matches(entries("*.pypi.org"), "pypi.org", 443)).toBe(false)
    expect(EgressRules.matches(entries("*.pypi.org"), "evilpypi.org", 443)).toBe(false)
  })

  test("without a port only 443 and 80 are open; with one, only that port", () => {
    expect([443, 80, 22, 8443].map((port) => EgressRules.matches(entries("pypi.org"), "pypi.org", port))).toEqual([
      true,
      true,
      false,
      false,
    ])
    expect([8443, 443].map((port) => EgressRules.matches(entries("pypi.org:8443"), "pypi.org", port))).toEqual([
      true,
      false,
    ])
  })
})

describe("EgressRules.check", () => {
  test("gives the address of a listed host", async () => {
    expect(await EgressRules.check("PyPI.org", 443, entries("pypi.org"), resolved)).toEqual({ addresses: [PUBLIC] })
  })

  test("names the host that is not on the list, and does not look it up", async () => {
    let lookups = 0
    const verdict = await EgressRules.check("evil.example", 443, entries("pypi.org"), async () => {
      lookups++
      return [PUBLIC]
    })
    expect(verdict).toEqual({ refused: "evil.example is not on the list of allowed hosts" })
    expect(lookups).toBe(0)
  })

  test("names the port when only the port is not open", async () => {
    expect(await EgressRules.check("pypi.org", 22, entries("pypi.org"), resolved)).toEqual({
      refused: "pypi.org is on the list of allowed hosts, but not with port 22",
    })
  })

  test("a blocked host stays refused, also when it is on the list", async () => {
    await Network.block("pypi.org")
    const verdict = await EgressRules.check("pypi.org", 443, entries("pypi.org"), resolved)
    expect(verdict).toEqual({ refused: "pypi.org is blocked in the Network settings" })
  })

  test("without a list, the Network page decides, with subdomains, also when its own switch is off", async () => {
    await Network.set({ allowlistEnabled: false, enabled: [], custom: ["example.org"] })
    expect(await EgressRules.check("data.example.org", 443, undefined, resolved)).toEqual({ addresses: [PUBLIC] })
    expect(await EgressRules.check("example.net", 443, undefined, resolved)).toHaveProperty("refused")
    expect(await EgressRules.check("example.org", 22, undefined, resolved)).toHaveProperty("refused")
  })

  test("an address is not a host name", async () => {
    expect(await EgressRules.check("127.0.0.1", 443, entries("pypi.org"), resolved)).toHaveProperty("refused")
    expect(await EgressRules.check("[::1]", 443, entries("pypi.org"), resolved)).toHaveProperty("refused")
  })

  test.each([
    "127.0.0.1",
    "10.0.0.5",
    "169.254.169.254",
    "100.100.100.200",
    "168.63.129.16",
    "fd00:ec2::254",
    "::ffff:127.0.0.1",
  ])("a listed name that leads to %s is refused, also beside a public address", async (address) => {
    let lookups = 0
    const verdict = await EgressRules.check("pypi.org", 443, entries("pypi.org"), async () => {
      lookups++
      return [PUBLIC, address]
    })
    expect(verdict).toHaveProperty("refused")
    expect(lookups).toBe(1)
  })

  test.each([
    ["93.184.216.99", "93.184.216.99"],
    ["93.184.216.99", "::ffff:93.184.216.99"],
    ["93.184.216.99", "64:ff9b::5db8:d863"],
    ["2606:2800:220:1::5", "2606:2800:0220:0001:0:0:0:5"],
  ])("a listed name that leads to this computer's own public address %s as %s is refused", async (own, address) => {
    const family = own.includes(":") ? "IPv6" : "IPv4"
    const interfaces = spyOn(os, "networkInterfaces").mockReturnValue({
      eth0: [{ address: own, netmask: "", family, mac: "", internal: false, cidr: null, scopeid: 0 } as never],
    })
    try {
      const verdict = await EgressRules.check("pypi.org", 443, entries("pypi.org"), async () => [address])
      expect(verdict).toHaveProperty("refused")
    } finally {
      interfaces.mockRestore()
    }
  })

  test("nothing is allowed while the blocked sites cannot be read", async () => {
    await Bun.write(path.join(Global.Path.data, "settings", "blocked.json"), "{")
    expect(await EgressRules.check("pypi.org", 443, entries("pypi.org"), resolved)).toEqual({
      refused: "pypi.org could not be checked, because the list of blocked sites cannot be read",
    })
  })
})
