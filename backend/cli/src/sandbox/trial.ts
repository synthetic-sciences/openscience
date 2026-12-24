import path from "node:path"
import { Config } from "@/config/config"
import { OpenScience } from "@/openscience"
import { Instance } from "@/project/instance"
import { ProcessOutput } from "@/util/process-output"
import { Sandbox } from "./sandbox"

/** Try a program that may come from the project (`tool --help`) the way it will
 * later run: in the sandbox, unless the user turned that off. */
export async function trial(argv: [string, ...string[]], options: { timeoutMs?: number; maxBytes?: number } = {}) {
  const wrapped = Sandbox.wrapArgv({
    file: argv[0],
    args: argv.slice(1),
    workspace: [],
    readable: [
      Instance.directory,
      Instance.worktree,
      ...(path.isAbsolute(argv[0]) ? [path.dirname(argv[0]), path.dirname(path.dirname(argv[0]))] : []),
    ],
    unreadable: OpenScience.kernelSensitivePaths(),
    options: { ...(await Config.trustedSandbox()), network: "deny" },
  })
  try {
    const child = Bun.spawn([wrapped.file, ...wrapped.args], {
      env: OpenScience.kernelEnv(process.env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    })
    const result = await ProcessOutput.collect(child, {
      maxBytes: options.maxBytes ?? 256 * 1024,
      timeoutMs: options.timeoutMs ?? 10_000,
    })
    return { code: result.timedOut ? null : result.code, output: result.bytes.toString() }
  } finally {
    Sandbox.cleanup(wrapped)
  }
}
