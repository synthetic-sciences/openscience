// A check's own copy of a packaged build: the shipped build is checked (its
// fuses as electron-builder.mjs sets them) and copied, and only the copy gets
// the inspector fuse turned on and the test-build marker, so the check's
// debugger can drive it (Playwright's --inspect=0, the screen check's
// --inspect-brk). The shipped build is never written to: a binary or a
// resources folder that is a symlink is refused, as is a short fuse wire.
import assert from "node:assert/strict"
import { cp, lstat, readFile, realpath, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { TEST_BUILD_MARKER } from "../src/launch-switches.mjs"

// Electron's fuse wire: a sentinel, the wire version (1), the count, then one
// byte per fuse, "0" off, "1" on (FuseV1Options order).
export const FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX")
export const FUSE = { runAsNode: 0, nodeOptions: 2, inspect: 3 }

/** @param {Buffer} bytes the app binary */
export function fuseWire(bytes) {
  const at = bytes.indexOf(FUSE_SENTINEL)
  assert.ok(at >= 0 && bytes.indexOf(FUSE_SENTINEL, at + 1) < 0, "the app binary has no single fuse wire")
  const start = at + FUSE_SENTINEL.length
  assert.equal(bytes[start], 1, "an unknown fuse wire version")
  const count = bytes[start + 1]
  const needed = Math.max(...Object.values(FUSE)) + 1
  assert.ok(count >= needed && start + 2 + count <= bytes.length, `the fuse wire too short (${count} fuses)`)
  return { offset: start + 2, count }
}

/** The fuses a shipped build has off: RunAsNode is on for the macOS updater only. */
const offFuses = (platform) => Object.entries(FUSE).filter(([name]) => name !== "runAsNode" || platform !== "darwin")

async function plain(file, kind) {
  const info = await lstat(file)
  const ok = kind === "file" ? info.isFile() : info.isDirectory()
  if (!ok) throw new Error(`${file} is not a plain ${kind === "file" ? "file" : "folder"}; refusing to copy through it`)
}

/**
 * Copies the packaged build in `shipped` (the folder holding `executable` and
 * resources/) to `dest` and returns `dest`.
 * @param {string} shipped
 * @param {string} dest a new path inside the check's temporary folder
 * @param {{ executable?: string, platform?: string }} [options]
 */
export async function testCopy(shipped, dest, { executable = "openscience", platform = process.platform } = {}) {
  const source = await realpath(shipped)
  await plain(path.join(source, executable), "file")
  await plain(path.join(source, "resources"), "folder")
  const bytes = await readFile(path.join(source, executable))
  const wire = fuseWire(bytes)
  for (const [name, index] of offFuses(platform))
    assert.equal(String.fromCharCode(bytes[wire.offset + index]), "0", `the shipped build has the ${name} fuse on`)
  await cp(source, dest, { recursive: true, verbatimSymlinks: true })
  const binary = path.join(dest, executable)
  await plain(binary, "file")
  await plain(path.join(dest, "resources"), "folder")
  bytes[wire.offset + FUSE.inspect] = "1".charCodeAt(0)
  // A new file in place of the copied one; "wx" never follows a link.
  await rm(binary)
  await writeFile(binary, bytes, { flag: "wx", mode: 0o755 })
  await writeFile(path.join(dest, "resources", TEST_BUILD_MARKER), "a check's test copy\n", { flag: "wx" })
  return dest
}
