import z from "zod"
import { Tool } from "./tool"
import { Ripgrep } from "../file/ripgrep"

import DESCRIPTION from "./grep.txt"
import { Instance } from "../project/instance"
import path from "path"
import fs from "node:fs/promises"
import { assertExternalDirectory, sessionToolDirectory } from "./external-directory"
import { SafeFileIO } from "../file/safe-io"
import { RunSearch } from "../sandbox/run-search"
import { SignInStorage } from "../sign-in-storage"

const MAX_LINE_LENGTH = 2000
const MAX_MATCHES = 100

/** `--no-messages` silences stderr for exactly the failures this branch exists
 *  to explain, so an empty detail still has to reach the generic text: `??` only
 *  falls through on null and undefined, never on an empty string. */
export function searchFailure(missing: string | undefined, detail: string) {
  return `Search failed: ${missing ?? (detail || "Some paths could not be searched.")}`
}

async function output(proc: { stdout: ReadableStream<Uint8Array>; kill(): void }, abort: AbortSignal) {
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  const state = { buffer: "", lines: [] as string[], stopped: false }
  try {
    while (state.lines.length <= MAX_MATCHES) {
      abort.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      state.buffer += decoder.decode(chunk.value, { stream: true })
      const lines = state.buffer.split(/\r?\n/)
      state.buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (!line) continue
        state.lines.push(line)
        if (state.lines.length <= MAX_MATCHES) continue
        state.stopped = true
        proc.kill()
        break
      }
    }
    if (!state.stopped && state.buffer) state.lines.push(state.buffer)
    return state
  } finally {
    reader.releaseLock()
  }
}

export const GrepTool = Tool.define("grep", {
  description: DESCRIPTION,
  parameters: z.object({
    pattern: z.string().describe("The regex pattern to search for in file contents"),
    path: z.string().optional().describe("The directory to search in. Defaults to the current working directory."),
    include: z.string().optional().describe('File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")'),
  }),
  async execute(params, ctx) {
    if (!params.pattern) {
      throw new Error("pattern is required")
    }

    await ctx.ask({
      permission: "grep",
      patterns: [params.pattern],
      always: ["*"],
      metadata: {
        pattern: params.pattern,
        path: params.path,
        include: params.include,
      },
    })

    const directory = await sessionToolDirectory(ctx)
    let searchPath = params.path ?? directory
    searchPath = path.isAbsolute(searchPath) ? searchPath : path.resolve(directory, searchPath)
    using authorized = await assertExternalDirectory(ctx, searchPath, { kind: "directory" })
    searchPath = authorized?.path ?? searchPath

    const rgPath = await Ripgrep.filepath()
    const args = [
      "-nH",
      "--hidden",
      // Stabilize traversal before the bounded reader chooses the result set.
      "--sort=path",
      "--no-messages",
      "--max-columns",
      String(MAX_LINE_LENGTH),
      "--max-columns-preview",
      "--field-match-separator=|",
      "--regexp",
      params.pattern,
    ]
    if (params.include) {
      args.push("--glob", params.include)
    }
    searchPath = (await authorized?.revalidate()) ?? searchPath
    // After the include glob, which a later glob overrides; anchored globs
    // match from ripgrep's working directory, so it runs in the folder.
    const profile = await SignInStorage.exclusions(searchPath)
    for (const glob of profile.globs) args.push("--glob", glob)

    // With path rules, one file is read here and given to ripgrep, and a folder
    // is searched in the sandbox: ripgrep opens a name again after the check.
    const roots = await RunSearch.roots(ctx.sessionID, authorized?.authorization)
    const single = roots && (await fs.stat(searchPath).catch(() => undefined))?.isFile()
    const source = single ? await SafeFileIO.open(searchPath) : undefined
    args.push(source ? "-" : searchPath)

    ctx.abort.throwIfAborted()
    using wrapped = roots && !source ? await RunSearch.wrap([rgPath, ...args], searchPath, roots) : undefined
    const proc = Bun.spawn(wrapped?.argv ?? [rgPath, ...args], {
      // Only with exclusions: they exist only for a folder, and a file search
      // path cannot be a working directory. Output paths stay absolute either way.
      cwd: profile.globs.length && !wrapped ? searchPath : undefined,
      stdin: source ? new Response(source.stream()) : undefined,
      stdout: "pipe",
      stderr: "pipe",
      signal: ctx.abort,
    })

    const error = new Response(proc.stderr).text()
    const collected = await output(proc, ctx.abort)
    const [errorOutput, exitCode] = await Promise.all([error, proc.exited])
    ctx.abort.throwIfAborted()

    // Exit codes: 0 = matches found, 1 = no matches, 2 = errors (but may still have matches)
    // With --no-messages, we suppress error output but still get exit code 2 for broken symlinks etc.
    // Invalid patterns and inaccessible roots are failures, not proof that no
    // files exist. A valid content search can also find files but no matching
    // lines; keep that distinct from a filename search.
    if (exitCode === 2 && collected.lines.length === 0) {
      // "Some paths could not be searched" sent leads hunting for a permission
      // problem when the path simply was not there, and one of them rebuilt by
      // hand what the missing directory would have told it. Say which it is.
      const missing = await fs
        .stat(searchPath)
        .then(() => undefined)
        .catch(() => `No such file or directory: ${searchPath}`)
      throw new Error(searchFailure(missing, errorOutput.trim()))
    }
    if (exitCode === 1) {
      return {
        title: params.pattern,
        metadata: { matches: 0, truncated: false },
        output: "No matching content found",
      }
    }

    if (!collected.stopped && exitCode !== 0 && exitCode !== 2) {
      throw new Error(`ripgrep failed: ${errorOutput}`)
    }

    const hasErrors = exitCode === 2
    const matches = []

    for (const line of collected.lines) {
      if (!line) continue

      const [name, lineNumStr, ...lineTextParts] = line.split("|")
      const filePath = source ? searchPath : name
      if (!filePath || !lineNumStr || lineTextParts.length === 0) continue

      const lineNum = parseInt(lineNumStr, 10)
      const lineText = lineTextParts.join("|")
      if (profile.hides(filePath)) continue

      const file = Bun.file(filePath)
      const stats = await file.stat().catch(() => null)
      if (!stats) continue

      matches.push({
        path: filePath,
        modTime: stats.mtime.getTime(),
        lineNum,
        lineText,
      })
    }

    matches.sort((a, b) => b.modTime - a.modTime || a.path.localeCompare(b.path) || a.lineNum - b.lineNum)

    const truncated = collected.stopped || matches.length > MAX_MATCHES
    const finalMatches = truncated ? matches.slice(0, MAX_MATCHES) : matches

    if (finalMatches.length === 0) {
      return {
        title: params.pattern,
        metadata: { matches: 0, truncated: false },
        output: "No matching content found",
      }
    }

    const outputLines = [`Found ${finalMatches.length} matches`]

    let currentFile = ""
    for (const match of finalMatches) {
      if (currentFile !== match.path) {
        if (currentFile !== "") {
          outputLines.push("")
        }
        currentFile = match.path
        outputLines.push(`${match.path}:`)
      }
      const truncatedLineText =
        match.lineText.length > MAX_LINE_LENGTH ? match.lineText.substring(0, MAX_LINE_LENGTH) + "..." : match.lineText
      outputLines.push(`  Line ${match.lineNum}: ${truncatedLineText}`)
    }

    if (truncated) {
      outputLines.push("")
      outputLines.push("(Results are truncated. Consider using a more specific path or pattern.)")
    }

    if (hasErrors) {
      outputLines.push("")
      outputLines.push("(Some paths were inaccessible and skipped)")
    }

    return {
      title: params.pattern,
      metadata: {
        matches: finalMatches.length,
        truncated,
      },
      output: outputLines.join("\n"),
    }
  },
})
