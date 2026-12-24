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
    readable: [
      ...folders,
      ...(input.readable ?? []),
      ...(path.isAbsolute(argv[0]) ? [path.dirname(argv[0]), path.dirname(path.dirname(argv[0]))] : []),
    ],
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
      new Response(child.stderr).text().catch(() => ""),
    ])
    return { code: result.timedOut ? null : result.code, output: result.bytes.toString(), errors }
  } finally {
    Sandbox.cleanup(wrapped)
  }
}
