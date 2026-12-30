import fs from "node:fs"
import path from "node:path"
import { Global } from "@/global"
import { Mxc } from "@/sandbox/mxc"

/**
 * Git Bash for commands in the Windows sandbox.
 *
 * Before Git for Windows 2.98, its bash cannot start another program in MXC:
 * every pipe and every subshell fails. So a bash is tried first, and one that
 * works can be installed for OpenScience alone. The user's Git stays as it is.
 */
export namespace GitBash {
  export const RELEASE = {
    version: "2.98.0-rc1",
    url: "https://github.com/git-for-windows/git/releases/download/v2.98.0-rc1.windows.1/PortableGit-2.98.0-rc1-64-bit.7z.exe",
    sha256: "a9e693ec8461528e56e20e0b54512510e3f1d6ec8a8ad776feeb3e8380742001",
  }
  export const HELP =
    "Run `openscience sandbox setup`, or open Customize → Sandbox and choose Set up. This installs a Git Bash that only OpenScience uses."

  export class MissingError extends Error {
    constructor(found: boolean) {
      super(
        `${found ? "The Git Bash on this computer does not work in the sandbox" : "Commands in the sandbox need Git Bash"}. ${HELP}`,
      )
      this.name = "GitBashMissingError"
    }
  }

  const READY = ".openscience-ready"
  const home = () => path.join(Global.Path.data, "git", RELEASE.version)
  const shellOf = (folder: string) => path.join(folder, "bin", "bash.exe")

  /** The Git Bash that {@link install} made. */
  export function managed(): string | undefined {
    return fs.existsSync(path.join(home(), READY)) ? shellOf(home()) : undefined
  }

  /** The installation of a bash or a git: its programs and libraries are beside it. */
  export function root(file: string) {
    const parent = path.dirname(path.dirname(file))
    return /^(usr|mingw64|clangarm64)$/i.test(path.basename(parent)) ? path.dirname(parent) : parent
  }

  const tried = new Map<string, boolean>()

  /** Whether this bash can use a subshell and a pipe in the sandbox. */
  function works(bash: string) {
    const program = Mxc.executable()
    const found = fs.statSync(bash, { throwIfNoEntry: false })
    if (!program || !found) return false
    const key = [bash, found.size, found.mtimeMs].join("|")
    const known = tried.get(key)
    if (known !== undefined) return known
    const result = Mxc.succeeds(program, [bash, "-c", '[ "$( (echo a; echo b) | tail -n 1 )" = b ]'], [root(bash)])
    if (result !== undefined) tried.set(key, result)
    return result === true
  }

  /** The first bash that works in the sandbox. */
  export function select(candidates: string[]): string {
    const file = candidates.find(works)
    if (!file) throw new MissingError(candidates.length > 0)
    return file
  }

  const state: { installing?: Promise<string> } = {}

  /** Install the Git Bash of {@link RELEASE} for OpenScience alone. */
  export function install(release = RELEASE): Promise<string> {
    state.installing ??= download(release).finally(() => (state.installing = undefined))
    return state.installing
  }

  async function download(release: typeof RELEASE) {
    const present = managed()
    if (present && works(present)) return present
    // Not renamed into place at the end: Windows refuses that while a virus
    // scanner still has one of the new files open. READY is written last instead.
    const target = home()
    const clean = () => fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    await clean()
    await fs.promises.mkdir(target, { recursive: true })
    const archive = path.join(target, "download.exe")
    try {
      const response = await fetch(release.url)
      if (!response.ok) throw new Error(`The download of Git Bash failed: ${response.status} ${response.statusText}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== release.sha256)
        throw new Error("The download of Git Bash is not the expected file, so it was not installed")
      await fs.promises.writeFile(archive, bytes)
      const unpack = Bun.spawn([archive, "-y", `-o${target}`], {
        env: process.env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      })
      if ((await unpack.exited) !== 0) throw new Error("Git Bash could not be unpacked")
      if (!works(shellOf(target))) throw new Error("The new Git Bash does not work in the sandbox of this computer")
      await fs.promises.writeFile(path.join(target, READY), "")
    } catch (error) {
      await clean().catch(() => {})
      throw error
    }
    await fs.promises.rm(archive, { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    return shellOf(target)
  }
}
