import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Config } from "@/config/config"
import { OpenScience } from "@/openscience"
import { Instance } from "@/project/instance"
import { ProcessOutput } from "@/util/process-output"
import { Sandbox } from "./sandbox"

/** The open project's folders and sandbox settings. `doctor` has no project. */
async function scope() {
  const project = (() => {
    try {
      return { info: Instance.project, folders: [Instance.directory, Instance.worktree] }
    } catch {
      return undefined
    }
  })()
  if (!project) return { folders: [], options: await Config.trustedSandbox() }
  // Imported here: it reads the settings module while that one still loads.
  const { ProjectAccess } = await import("@/project/access")
  return { folders: project.folders, options: (await ProjectAccess.status(project.info)).sandbox }
}

/** The folders that an interpreter needs: its installation, for its own path and
 * for the one a link leads to. `~/.local` also holds other programs' data, so
 * only its libraries count. */
function installation(file: string) {
  if (!path.isAbsolute(file)) return []
  const found = [file, ...[file].flatMap((value) => (fs.existsSync(value) ? [fs.realpathSync(value)] : []))]
  const shared = path.join(os.homedir(), ".local")
  return found.flatMap((value) => {
    const bin = path.dirname(value)
    const prefix = path.dirname(bin)
    return [bin, path.resolve(prefix) === shared ? path.join(prefix, "lib") : prefix]
  })
}

/** The start of a stream. The rest is read and dropped, so that the program does
 * not stop on a full pipe, until the program ends. */
async function head(stream: ReadableStream<Uint8Array>, ended: Promise<unknown>, limit = 64 * 1024) {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  // A child of the program can hold the pipe open after it.
  void ended.then(() => Bun.sleep(200)).then(() => reader.cancel().catch(() => undefined))
  while (true) {
    const next = await reader.read().catch(() => ({ done: true as const, value: undefined }))
    if (next.done) return Buffer.concat(chunks).toString()
    if (size >= limit) continue
    chunks.push(next.value.slice(0, limit - size))
    size += next.value.byteLength
  }
}

/** Run a program that may load code from the project the way the agent's commands
 * run: in the sandbox, unless the user turned that off. An interpreter outside
 * the project counts too: an editable install makes it load the project's code. */
export async function trial(
  argv: [string, ...string[]],
  input: { timeoutMs?: number; maxBytes?: number; readable?: string[]; signal?: AbortSignal } = {},
) {
  const { folders, options } = await scope()
  const wrapped = Sandbox.wrapArgv({
    file: argv[0],
    args: argv.slice(1),
    workspace: [],
    readable: [...folders, ...(input.readable ?? []), ...installation(argv[0])],
    unreadable: OpenScience.kernelSensitivePaths(),
    options: { ...options, network: "deny", allowWrite: [] },
  })
  try {
    const child = Bun.spawn([wrapped.file, ...wrapped.args], {
      // `python -c` loads modules from its current folder first.
      cwd: path.parse(process.execPath).root,
      env: OpenScience.kernelEnv(process.env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [result, errors] = await Promise.all([
      ProcessOutput.collect(child, {
        maxBytes: input.maxBytes ?? 256 * 1024,
        timeoutMs: input.timeoutMs ?? 10_000,
        signal: input.signal,
      }),
      head(child.stderr, child.exited),
    ])
    return { code: result.timedOut ? null : result.code, output: result.bytes.toString(), errors }
  } finally {
    Sandbox.cleanup(wrapped)
  }
}
