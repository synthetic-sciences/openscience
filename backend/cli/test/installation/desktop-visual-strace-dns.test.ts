import { expect, test } from "bun:test"
import { dnsQueryPattern } from "../../../../frontend/desktop/script/strace-dns.mjs"

// Query buffers exactly as `strace -s 512` printed them: from the packaged app's
// run (Chromium's resolver), and from glibc's `getent ahosts` (with
// RES_OPTIONS=edns0 for the EDNS ones, whose header ends in ARCOUNT 1).
const chromium = {
  static: String.raw`iov_base="\271\376\1\0\0\1\0\0\0\0\0\0\34fake-secret-42-static-3c75ea\7example\3com\0\0\1\0\1"`,
  searchDomain: String.raw`iov_base="\271\313\1\0\0\1\0\0\0\0\0\0&fake-secret-42-link-dnsprefetch-3c75ea\7example\3com\ntail55279b\2ts\3net\0\0\1\0\1"`,
  control: String.raw`iov_base="mW\1\0\0\1\0\0\0\0\0\0\16control-3c75ea\7example\3com\0\0\1\0\1"`,
  github: String.raw`iov_base="\316\301\1\0\0\1\0\0\0\0\0\0\3api\6github\3com\0\0\1\0\1"`,
}
const glibc = {
  stun: String.raw`iov_base="N'\1\0\0\1\0\0\0\0\0\0\4stun\1l\6google\3com\0\0\1\0\1"`,
  // A length byte before a digit: three octal digits.
  digit: String.raw`iov_base="` + "`" + String.raw`\344\1\0\0\1\0\0\0\0\0\0\0041hsg\7example\3com\0\0\1\0\1"`,
  ednsExample: String.raw`iov_base=">y\1\0\0\1\0\0\0\0\0\1\7example\3com\0\0\1\0\1\0\0)\4\260\0\0\0\0\0\0"`,
  ednsSub: String.raw`iov_base="\26\330\1\0\0\1\0\0\0\0\0\1\1x\7example\3com\0\0\1\0\1\0\0)\4\260\0\0\0\0\0\0"`,
}
const all = [...Object.values(chromium), ...Object.values(glibc)]
const matching = (name: string) => all.filter((line) => dnsQueryPattern(name).test(line))

test("a query is found by its every label, as strace prints the length bytes", () => {
  expect(matching("fake-secret-42-static-3c75ea.example.com")).toEqual([chromium.static])
  // A printable length byte (38 is "&"), and the resolver's search domain appended.
  expect(matching("fake-secret-42-link-dnsprefetch-3c75ea.example.com")).toEqual([chromium.searchDomain])
  expect(matching("control-3c75ea.example.com")).toEqual([chromium.control])
  // The name the old check built as "stun\7example\3com" and so never found.
  expect(matching("stun.l.google.com")).toEqual([glibc.stun])
  expect(matching("1hsg.example.com")).toEqual([glibc.digit])
  expect(matching("x.example.com")).toEqual([glibc.ednsSub])
})

test("example.com is its own query, after a header ending in ARCOUNT 0 or 1, never a suffix of another name", () => {
  expect(matching("example.com")).toEqual([glibc.ednsExample])
  const plain = String.raw`iov_base="ab\1\0\0\1\0\0\0\0\0\0\7example\3com\0\0\1\0\1"`
  expect(dnsQueryPattern("example.com").test(plain)).toBe(true)
  // A different name with the same labels in it is not a match.
  expect(matching("example.co")).toEqual([])
  expect(matching("github.com")).toEqual([])
  expect(matching("l.google.com")).toEqual([])
})

test("labels longer than 63 bytes are refused", () => {
  expect(() => dnsQueryPattern(`${"a".repeat(64)}.example.com`)).toThrow("at most 63 bytes")
})
