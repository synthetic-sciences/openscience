import fs from "node:fs"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { Global } from "@/global"
import { SafeFileIO } from "./safe-io"

/** A copy of the approved file for tools that take a path. They open it after
 * the check, when another process could have put a link to a file outside the
 * approved folder in its place. Nothing when the file does not exist. */
export async function privateCopy(filepath: string, maxBytes: number) {
  const source = await SafeFileIO.open(filepath, { maxBytes }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!source) return undefined
  const folder = await fs.promises.mkdtemp(path.join(Global.Path.state, "pdf-")).catch(async (error) => {
    await source.close()
    throw error
  })
  const remove = () => fs.promises.rm(folder, { recursive: true, force: true })
  const file = path.join(folder, "document.pdf")
  // Bun 1.3 never finishes a `Bun.write` of a response over this stream.
  await pipeline(source.stream(), fs.createWriteStream(file)).catch(async (error) => {
    await remove()
    throw error
  })
  return { file, [Symbol.asyncDispose]: remove }
}
