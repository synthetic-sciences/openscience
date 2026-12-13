// How a DNS query for a name reads in strace's output (`-s 512`, default
// quoting), for the visual smoke's resolver checks. In the query the name is
// its labels, each after a length byte, straight after the 12-byte header.
// strace prints a byte as itself when printable (`&` for 38), as \t \n \v \f \r
// \" \\ for those, else in octal: as few digits as it takes, or three when an
// octal digit follows (`\34f`, but `\0041hsg`).

const NAMED = { 9: "\\t", 10: "\\n", 11: "\\v", 12: "\\f", 13: "\\r", 34: '\\"', 92: "\\\\" }
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The name as DNS wire bytes: each label after its length byte (no root label). */
function wireBytes(name) {
  const bytes = []
  for (const label of name.split(".").filter(Boolean)) {
    const encoded = Buffer.from(label, "ascii")
    if (encoded.length > 63) throw new Error(`a DNS label is at most 63 bytes: ${label}`)
    bytes.push(encoded.length, ...encoded)
  }
  return bytes
}

/**
 * A pattern for a query for `name` as strace prints it: the name from its first
 * label, right after the header's last byte (ARCOUNT's, 0 or 1 with EDNS: an
 * octal escape either way). So `example.com` does not match inside
 * `os-canary-x.example.com`, and a name is matched label by label.
 * @param {string} name
 */
export function dnsQueryPattern(name) {
  const bytes = wireBytes(name)
  let source = ""
  for (const [i, byte] of bytes.entries()) {
    if (NAMED[byte]) source += escapeRegExp(NAMED[byte])
    else if (byte >= 32 && byte < 127) source += escapeRegExp(String.fromCharCode(byte))
    else {
      // The shortest octal form, or three digits: which one depends on the next byte.
      const digits = byte.toString(8)
      const next = bytes[i + 1]
      const octalNext = next !== undefined && next >= 0x30 && next <= 0x37
      source += octalNext ? `\\\\${digits.padStart(3, "0")}` : `\\\\0{0,${3 - digits.length}}${digits}`
    }
  }
  return new RegExp(`\\\\[0-7]{1,3}${source}`)
}
