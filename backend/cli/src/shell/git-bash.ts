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

  const home = () => path.join(Global.Path.data, "git", RELEASE.version)
  const shellOf = (folder: string) => path.join(folder, "bin", "bash.exe")

  /** The Git Bash that {@link install} made. */
  export function managed(): string | undefined {
    const file = shellOf(home())
    return fs.existsSync(file) ? file : undefined
  }

  /** The installation of a bash: its programs and libraries are beside it. */
  export function root(bash: string) {
    const parent = path.dirname(path.dirname(bash))
    return path.basename(parent).toLowerCase() === "usr" ? path.dirname(parent) : parent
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
    const target = home()
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    const staging = await fs.promises.mkdtemp(path.join(path.dirname(target), ".new-"))
    try {
      const response = await fetch(release.url)
      if (!response.ok) throw new Error(`The download of Git Bash failed: ${response.status} ${response.statusText}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== release.sha256)
        throw new Error("The download of Git Bash is not the expected file, so it was not installed")
      const archive = path.join(staging, "git.exe")
      await fs.promises.writeFile(archive, bytes)
      const folder = path.join(staging, "git")
      const unpack = Bun.spawn([archive, "-y", `-o${folder}`], {
        env: process.env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      })
      if ((await unpack.exited) !== 0) throw new Error("Git Bash could not be unpacked")
      if (!works(shellOf(folder))) throw new Error("The new Git Bash does not work in the sandbox of this computer")
      await fs.promises.rm(target, { recursive: true, force: true })
      await fs.promises.rename(folder, target)
      return shellOf(target)
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    }
  }
}
