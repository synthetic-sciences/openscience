import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { inspectWatchRoot } from "../../src/file/watch-budget"
import { tmpdir } from "../fixture/fixture"

test("a bounded preflight declines oversized Linux watcher roots before native subscription", async () => {
  await using tmp = await tmpdir()
  for (const name of ["src", "build", "build/hidden", "build/hidden/deep"]) await mkdir(path.join(tmp.path, name))
  await Bun.write(path.join(tmp.path, "src/paper.md"), "one")
  const limits = { directories: 2, entries: 1000, signal: new AbortController().signal, ignore: () => false }
  expect(await inspectWatchRoot(tmp.path, limits)).toBe("directories")
  expect(await inspectWatchRoot(tmp.path, { ...limits, ignore: (relative) => relative === "build" })).toBe("ready")
  expect(await inspectWatchRoot(tmp.path, { ...limits, directories: 100, entries: 2 })).toBe("entries")
  expect(await inspectWatchRoot(tmp.path, { ...limits, signal: AbortSignal.abort() })).toBe("deadline")
})
