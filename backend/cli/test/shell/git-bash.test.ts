import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "../../src/global"
import { GitBash } from "../../src/shell/git-bash"

describe("Git Bash of OpenScience", () => {
  test.each([
    ["not the expected file", 200],
    ["404", 404],
  ])("a download that is wrong (%s) installs nothing", async (message, status) => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("something else", { status }) })
    try {
      await expect(GitBash.install({ ...GitBash.RELEASE, url: server.url.href })).rejects.toThrow(message)
    } finally {
      server.stop(true)
    }
    expect(GitBash.managed()).toBeUndefined()
    expect(await fs.readdir(path.join(Global.Path.data, "git"))).toEqual([])
  })

  test("no bash that works names the way to get one", () => {
    expect(() => GitBash.select([])).toThrow("openscience sandbox setup")
    expect(() => GitBash.select([path.join(Global.Path.data, "bash.exe")])).toThrow("does not work in the sandbox")
  })
})
