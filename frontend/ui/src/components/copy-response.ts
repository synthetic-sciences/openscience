import { Marked, type Token, type Tokens } from "marked"
import markedKatex from "marked-katex-extension"
import katex from "katex"
import { backslashMath, guardedDollarMath } from "../context/marked-math"

const parser = new Marked(
  guardedDollarMath(markedKatex({ throwOnError: false, nonStandard: true, trust: false })),
  backslashMath(katex),
)

const literal: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
}

// Copy a text fragment for pasting into a document. Never render HTML or run
// the syntax highlighter, and keep math out of the prose escaping pass.
export function formatResponse(markdown: string, format: "plain" | "latex") {
  const tex = format === "latex"
  const escape = (text: string) =>
    tex ? text.replace(/[\\{}~^&%$#_]/g, (symbol) => literal[symbol] ?? "\\" + symbol) : text
  const wrap = (command: string, text: string) => (tex ? "\\" + command + "{" + text + "}" : text)
  const block = (env: string, text: string) => (tex ? "\\begin{" + env + "}\n" + text + "\n\\end{" + env + "}" : text)

  function render(tokens: Token[], separator = ""): string {
    return tokens
      .map((token): string => {
        const content = () => ("tokens" in token && token.tokens ? render(token.tokens) : escape(token.raw))
        switch (token.type) {
          case "space":
            return ""
          case "br":
            return tex ? "\\\\\n" : "\n"
          case "hr":
            return tex ? "\\medskip\\hrule\\medskip" : "—"
          case "blockquote":
            return block("quote", render(token.tokens ?? [], "\n\n"))
          case "heading":
            return wrap(["section*", "subsection*", "subsubsection*"][token.depth - 1] ?? "paragraph*", content())
          case "strong":
            return wrap("textbf", content())
          case "em":
            return wrap("emph", content())
          case "codespan":
            return wrap("texttt", escape(token.text))
          case "code":
            return token.text
              .split("\n")
              .map((line: string) => wrap("texttt", escape(line)))
              .join(tex ? "\\\\\n" : "\n")
          case "list": {
            const list = token as Tokens.List
            return block(
              list.ordered ? "enumerate" : "itemize",
              list.items
                .map((item, i) => {
                  const marker = tex ? "\\item " : list.ordered ? String(Number(list.start) + i) + ". " : "• "
                  return marker + render(item.tokens, "\n")
                })
                .join("\n"),
            )
          }
          case "table": {
            const table = token as Tokens.Table
            const rows = [table.header, ...table.rows].map((row) =>
              row.map((cell) => render(cell.tokens)).join(tex ? " & " : "\t"),
            )
            return tex
              ? "\\begin{tabular}{" +
                  "l".repeat(table.header.length) +
                  "}\n" +
                  rows.join(" \\\\\n") +
                  "\n\\end{tabular}"
              : rows.join("\n")
          }
          case "link":
          case "image": {
            const label = content()
            const url = escape(token.href)
            return label && label !== url ? label + " (" + url + ")" : url
          }
          case "inlineKatex":
          case "blockKatex":
          case "texInline":
          case "texDisplay": {
            if (!tex) return token.text
            // Unknown TeX commands in model output should copy as literal text.
            try {
              katex.renderToString(token.text, { throwOnError: true, trust: false, strict: "error" })
            } catch {
              return escape(token.raw)
            }
            const display = token.type === "texDisplay" || token.displayMode || token.display
            return display ? "\\[" + token.text + "\\]" : "\\(" + token.text + "\\)"
          }
          case "escape":
            return escape(token.text)
          case "html":
            return /^<br\s*\/?>$/i.test(token.raw) ? "\n" : ""
          default:
            return content()
        }
      })
      .filter(Boolean)
      .join(separator)
  }
  return render(parser.lexer(markdown), "\n\n").trimEnd()
}
