import path from "node:path"
import z from "zod"
import { Sandbox } from "../sandbox/sandbox"

export namespace NativeTex {
  export const Diagnostic = z.object({
    message: z.string(),
    path: z.string().optional(),
    line: z.number().int().positive().optional(),
  })
  export type Diagnostic = z.infer<typeof Diagnostic>

  export class BuildError extends Error {
    constructor(readonly diagnostic: Diagnostic) {
      super(diagnostic.message)
    }
  }

  export function compiler() {
    return Bun.which("pdflatex") && Bun.which("latexmk")
  }

  export function unavailable() {
    // MiKTeX does not start in MXC, and latexmk needs a Perl that does.
    if (Sandbox.backend() === "mxc") return "Paper builds do not work in the Windows sandbox yet."
    if (!compiler()) return "Install latexmk and pdfLaTeX on the server, then reopen paper mode."
    if (Sandbox.backend() === "none")
      return "Paper builds need a local process sandbox. On Linux, install bubblewrap and enable user namespaces. macOS uses Seatbelt."
  }

  export function diagnostic(output: string, source: string, root: string): Diagnostic {
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(/^(.+?\.(?:tex|latex|sty|cls|bib)):(\d+):\s*(.+)$/i)
      if (!match) continue
      const filename = path.resolve(path.dirname(source), match[1]!)
      const relative = path.relative(root, filename)
      if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue
      return { message: match[3]!.trim(), path: filename, line: Math.max(1, Number(match[2])) }
    }
    const message = output.split(/\r?\n/).find((line) => /^!|^(?:Latexmk: )?(?:fatal |error:)/i.test(line.trim()))
    return {
      message: message?.trim() || "TeX could not produce a PDF. Check the root document and its local dependencies.",
    }
  }
}
