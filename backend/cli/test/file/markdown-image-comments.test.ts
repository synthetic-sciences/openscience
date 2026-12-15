import { expect, test } from "bun:test"
import { markdownImages, rewriteMarkdownImages } from "../../../../tooling/util/src/markdown"

test("ignores figures and reference definitions in Markdown HTML comments", () => {
  const text = [
    "<!-- ![Old](figures/old.png) -->",
    "<!--",
    "![Hidden](figures/missing.png)",
    "[hidden]: figures/old-reference.png",
    "-->",
    "![Visible](figures/real.png)",
    "![Unresolved][hidden]",
    "`<!-- ![Literal](figures/code.png) -->`",
  ].join("\n")
  expect(markdownImages(text).map((image) => [image.alt, image.target, image.line])).toEqual([
    ["Visible", "figures/real.png", 6],
  ])
  expect(rewriteMarkdownImages(text, () => "/replacement.png")).toContain("![Visible](/replacement.png)")
  expect(rewriteMarkdownImages(text, () => "/replacement.png")).toContain("![Hidden](figures/missing.png)")
})

test("resumes figure scanning after an inline closing comment", () => {
  const text = "Text <!-- ![Hidden](ghost.png) --> ![Shown](figure.png)"
  expect(markdownImages(text).map((image) => image.target)).toEqual(["figure.png"])
})

test("an unmatched backtick does not hide a subsequent HTML comment", () => {
  const text = "An unmatched `code\n<!-- ![Hidden](ghost.png) -->\n![Shown](figure.png)"
  expect(markdownImages(text).map((image) => image.target)).toEqual(["figure.png"])
})

test("preserves visible images after leading comments and indented closing delimiters", () => {
  const source = "<!-- hidden --> ![One](one.png)\n<!--\n    -->\n![Two](two.png)"
  const images = markdownImages(source)
  expect(images.map((image) => [image.target, source.slice(image.start, image.end)])).toEqual([
    ["one.png", "![One](one.png)"],
    ["two.png", "![Two](two.png)"],
  ])
})

test("an unmatched backtick run is literal text and does not hide a later figure", () => {
  expect(markdownImages("The ` key opens it. ![Shown](figure.png)").map((image) => image.target)).toEqual([
    "figure.png",
  ])
  expect(markdownImages("Use `` for spans. ![Shown](figure.png)").map((image) => image.target)).toEqual(["figure.png"])
})

test("a closed inline code span still hides the figure inside it", () => {
  const text = "Keep `![Hidden](a.png)` hidden and show ![Visible](b.png)"
  expect(markdownImages(text).map((image) => image.target)).toEqual(["b.png"])
})

test("an inline code span closes only on a backtick run of the same length", () => {
  expect(markdownImages("`a ``` ![Hidden](a.png) b` ![Visible](b.png)").map((image) => image.target)).toEqual(["b.png"])
  expect(markdownImages("``a ` ![Hidden](a.png)`` ![Visible](b.png)").map((image) => image.target)).toEqual(["b.png"])
})
