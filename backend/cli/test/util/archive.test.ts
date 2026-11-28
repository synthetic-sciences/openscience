import { expect, test } from "bun:test"
import path from "node:path"
import { Archive } from "../../src/util/archive"
import { tmpdir } from "../fixture/fixture"

test("extracts an archive when paths contain apostrophes and brackets", async () => {
  await using tmp = await tmpdir({})
  const zip = path.join(tmp.path, "O'Brien’s [results].zip")
  const dest = path.join(tmp.path, "O'Brien’s [unpacked]")
  const archive =
    "UEsDBBQAAAAAAAAAIVAgMDo2BgAAAAYAAAAJAAAAaGVsbG8udHh0aGVsbG8KUEsBAhQDFAAAAAAAAAAhUCAwOjYGAAAABgAAAAkAAAAAAAAAAAAAAIABAAAAAGhlbGxvLnR4dFBLBQYAAAAAAQABADcAAAAtAAAAAAA="
  await Bun.write(zip, Buffer.from(archive, "base64"))
  await Archive.extractZip(zip, dest)
  expect(await Bun.file(path.join(dest, "hello.txt")).text()).toBe("hello\n")
})
