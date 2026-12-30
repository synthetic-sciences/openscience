import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { addWxcExec, WXC_EXEC } from "../../script/wxc-exec"
import { tmpdir } from "../fixture/fixture"

const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

test("a Windows package gets wxc-exec only with the expected hash", async () => {
  await using tmp = await tmpdir()
  const server = Bun.serve({ port: 0, fetch: (request) => new Response(path.basename(request.url)) })
  try {
    const release = server.url.origin
    await expect(
      addWxcExec(tmp.path, { release, files: { ...WXC_EXEC.files, "wxc-exec.exe": hash("x") } }),
    ).rejects.toThrow("SHA-256")
    expect(await fs.readdir(tmp.path)).toEqual([])
    const files = {
      "wxc-exec.exe": hash("wxc-exec.exe"),
      "wxc-exec.LICENSE.md": hash("wxc-exec.LICENSE.md"),
    }
    await addWxcExec(tmp.path, { release, files })
    expect((await fs.readdir(tmp.path)).toSorted()).toEqual(["wxc-exec.LICENSE.md", "wxc-exec.exe"])
  } finally {
    server.stop(true)
  }
})
