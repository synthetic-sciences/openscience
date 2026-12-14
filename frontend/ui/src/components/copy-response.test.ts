import { expect, test } from "bun:test"
import { formatResponse } from "./copy-response"

test("plain text keeps links, lists and code and omits Markdown styling", () => {
  const source = "# Notes\n\nRead *this* **[article](https://example.org)**.\n\n- data\n- code\n\n~~~ts\n  x = 1\n~~~"
  expect(formatResponse(source, "plain")).toBe(
    "Notes\n\nRead this article (https://example.org).\n\n• data\n• code\n\n  x = 1",
  )
})

test("LaTeX escapes prose and code while retaining equations and recognizing dollar prices", () => {
  const text = formatResponse(
    "# Results\n\n**A_B** & 23% of $5 and $20. $x_i$ or \\(y^2\\)\n\n\\[\\frac{1}{2}\\]\n\n~~~\nx_1 = $2\n~~~",
    "latex",
  )
  expect(text).toContain("\\section*{Results}")
  expect(text).toContain("\\textbf{A\\_B} \\& 23\\% of \\$5 and \\$20.")
  expect(text).toContain("\\(x_i\\) or \\(y^2\\)")
  expect(text).toContain("\\[\\frac{1}{2}\\]")
  expect(text).toContain("\\texttt{x\\_1 = \\$2}")
  expect(formatResponse("$\\input{secret}$", "latex")).not.toContain("\\input{")
})

test("table cells survive both clipboard formats", () => {
  const source = "| Ratio | Value |\n| --- | --- |\n| A & B | 25% |"
  expect(formatResponse(source, "plain")).toBe("Ratio\tValue\nA & B\t25%")
  expect(formatResponse(source, "latex")).toBe(
    "\\begin{tabular}{ll}\nRatio & Value \\\\\nA \\& B & 25\\%\n\\end{tabular}",
  )
})
