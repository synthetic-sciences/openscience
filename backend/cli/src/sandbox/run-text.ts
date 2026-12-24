import fs from "node:fs/promises"
import { SafeFileIO } from "../file/safe-io"
import { RunPaths } from "./run-paths"

/**
 * Text of a file that the project names: instructions, skills, commands and
 * config. This process reads it for the prompt and follows links, so with path
 * rules a link to a hidden file must be refused.
 */
export namespace RunText {
  /** Throws RunPaths.RefusedError for a hidden file. The bytes come from the
   * file that was checked, also when another one takes its name meanwhile. */
  export async function read(file: string, options?: { maxBytes?: number }) {
    if (!RunPaths.active()) return Bun.file(file).text()
    const target = await fs.realpath(file)
    RunPaths.assert(target, "read")
    return new TextDecoder().decode((await SafeFileIO.read(target, options)).bytes)
  }

  /** Whether this run may use the file. One that cannot be resolved may not. */
  export async function visible(file: string) {
    if (!RunPaths.active()) return true
    const target = await fs.realpath(file).catch(() => undefined)
    return target !== undefined && !RunPaths.refuses(target, "read")
  }
}
