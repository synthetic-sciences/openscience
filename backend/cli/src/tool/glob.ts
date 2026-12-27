import z from "zod"
import path from "path"
import { Tool } from "./tool"
import { displayPath } from "./display-path"
import DESCRIPTION from "./glob.txt"
import { Ripgrep } from "../file/ripgrep"
import { assertExternalDirectory, sessionToolDirectory } from "./external-directory"
import { SignInStorage } from "../sign-in-storage"
import { RunSearch } from "../sandbox/run-search"

export const GlobTool = Tool.define("glob", {
  description: DESCRIPTION,
  parameters: z.object({
    pattern: z.string().describe("The glob pattern to match files against"),
    path: z
      .string()
      .optional()
      .describe(
        `The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter "undefined" or "null" - simply omit it for the default behavior. Must be a valid directory path if provided.`,
      ),
  }),
  async execute(params, ctx) {
    await ctx.ask({
      permission: "glob",
      patterns: [params.pattern],
      always: ["*"],
      metadata: {
        pattern: params.pattern,
        path: params.path,
      },
    })

    const directory = await sessionToolDirectory(ctx)
    let search = params.path ?? directory
    search = path.isAbsolute(search) ? search : path.resolve(directory, search)
    using authorized = await assertExternalDirectory(ctx, search, { kind: "directory" })
    search = authorized?.path ?? search
    search = (await authorized?.revalidate()) ?? search

    const limit = 100
    const files = []
    let truncated = false
    const profile = await SignInStorage.exclusions(search)
    for await (const file of Ripgrep.files({
      cwd: search,
      glob: [params.pattern, ...profile.globs],
      signal: ctx.abort,
      wrap: RunSearch.wrapper({ sessionID: ctx.sessionID, target: search, authorization: authorized?.authorization }),
    })) {
      if (profile.hides(file)) continue
      if (files.length >= limit) {
        truncated = true
        break
      }
      const full = path.resolve(search, file)
      const stats = await Bun.file(full)
        .stat()
        .then((x) => x.mtime.getTime())
        .catch(() => 0)
      files.push({
        path: full,
        mtime: stats,
      })
    }
    // One checkout or one write burst gives every match the same mtime, so
    // without a tiebreak the order came from filesystem enumeration and two
    // identical calls could return the same files in a different sequence.
    files.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path))

    const output = []
    if (files.length === 0) output.push("No files found")
    if (files.length > 0) {
      output.push(...files.map((f) => f.path))
      if (truncated) {
        output.push("")
        output.push("(Results are truncated. Consider using a more specific path or pattern.)")
      }
    }

    return {
      title: await displayPath(search, ctx.sessionID),
      metadata: {
        count: files.length,
        truncated,
      },
      output: output.join("\n"),
    }
  },
})
