import { expect, test } from "bun:test"
import { alignCells, codeHash, parseCodeCells } from "../../src/science/notebook/cells"

const nb = (cells: unknown[], extra: object = {}) =>
  JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: { kernelspec: { language: "python" } }, cells, ...extra })

test("ipynb with ids: keys use nbformat ids, sources join arrays, markdown not counted", () => {
  const text = nb([
    { cell_type: "markdown", id: "m1", source: ["# hi"] },
    { cell_type: "code", id: "a1", source: ["x = 1\n", "y = 2"], outputs: [] },
    { cell_type: "raw", source: "raw" },
    { cell_type: "code", id: "b2", source: "print(x)", outputs: [] },
  ])
  const cells = parseCodeCells("a.ipynb", text)
  expect(cells.map((c) => [c.key, c.position, c.nbformatID, c.language])).toEqual([
    ["id:a1", 1, "a1", "python"],
    ["id:b2", 2, "b2", "python"],
  ])
  expect(cells[0].source).toBe("x = 1\ny = 2")
  expect(cells[0].firstLine).toBe("x = 1")
  expect(cells[0].hash).toBe(codeHash("x = 1\ny = 2"))
})

test("ipynb without ids uses positional keys; invalid input yields no cells", () => {
  const cells = parseCodeCells(
    "a.ipynb",
    nb([
      { cell_type: "code", source: "a" },
      { cell_type: "code", source: "b" },
    ]),
  )
  expect(cells.map((c) => [c.key, c.position, c.nbformatID])).toEqual([
    ["pos:1", 1, undefined],
    ["pos:2", 2, undefined],
  ])
  expect(parseCodeCells("a.ipynb", "not json")).toEqual([])
})

test("qmd: YAML header and prose are skipped, chunks numbered", () => {
  const text = [
    "---",
    "title: t",
    "---",
    "",
    "Some prose",
    "",
    "```{python}",
    "a = 1",
    "```",
    "",
    "```python",
    "not = chunk",
    "```",
    "",
    "```{r, fit}",
    "b <- 2",
    "```",
    "",
  ].join("\n")
  const cells = parseCodeCells("doc.qmd", text)
  expect(cells.map((c) => [c.key, c.position, c.language, c.source])).toEqual([
    ["pos:1", 1, "python", "a = 1"],
    ["pos:2", 2, "r", "b <- 2"],
  ])
  expect(parseCodeCells("doc.Rmd", text).length).toBe(2)
})

test("unknown extensions yield no cells", () => {
  expect(parseCodeCells("a.py", "x=1")).toEqual([])
})

test("hash ignores trailing whitespace per line", () => {
  expect(codeHash("a = 1  \nb\t")).toBe(codeHash("a = 1\nb"))
  expect(codeHash("a = 1")).not.toBe(codeHash("a = 2"))
})

const mk = (sources: string[], ids?: string[]) =>
  parseCodeCells(
    "a.ipynb",
    nb(sources.map((s, i) => ({ cell_type: "code", source: s, ...(ids ? { id: ids[i] } : {}) }))),
  )

test("align: cell inserted above an edited cell pairs edited cell with its old self", () => {
  const before = mk(["a", "b", "c"])
  const after = mk(["new", "a", "b2", "c"])
  const pairs = alignCells(before, after)
  const flat = pairs.map((p) => [p.before?.source, p.after?.source])
  expect(flat).toContainEqual([undefined, "new"])
  expect(flat).toContainEqual(["a", "a"])
  expect(flat).toContainEqual(["b", "b2"])
  expect(flat).toContainEqual(["c", "c"])
  expect(pairs.length).toBe(4)
})

test("align: nbformat ids win over hashes; deletes are unmatched", () => {
  const before = mk(["x", "y"], ["i1", "i2"])
  const after = mk(["y changed"], ["i2"])
  const pairs = alignCells(before, after)
  expect(pairs.map((p) => [p.before?.source, p.after?.source])).toEqual([
    ["x", undefined],
    ["y", "y changed"],
  ])
})

const A = "import pandas as pd\ndf = pd.read_csv('data.csv')\nprint(df.shape)"
const B = "df['ratio'] = df.a / df.b\ndf = df.dropna()\nprint(df.describe())"
const B2 = "df['ratio'] = df.a / df.b\ndf = df.dropna(how='all')\nprint(df.describe())"
const C = "import matplotlib.pyplot as plt\nplt.hist(df.ratio)\nplt.show()"
const X = "from sklearn.model_selection import train_test_split\ntrain, test = train_test_split(df)\nlen(train)"
const shape = (b: string[], a: string[]) =>
  alignCells(mk(b), mk(a)).map((p) => [
    p.before === undefined ? "-" : p.before.source.slice(0, 12),
    p.after === undefined ? "-" : p.after.source.slice(0, 12),
  ])

test("align: dissimilar inserted cell is not paired with an edited neighbour", () => {
  for (const [b, a] of [
    [
      [A, B2],
      [A, X, B],
    ],
    [
      [A, B],
      [A, X, B2],
    ],
    [
      [A, B, C],
      [A, X, B2, C],
    ],
    [
      [A, B2, C],
      [A, B, X, C],
    ],
  ]) {
    const pairs = alignCells(mk(b), mk(a))
    const x = pairs.find((p) => p.after?.source === X)!
    expect(x.before).toBeUndefined()
    const edited = pairs.find((p) => p.after && [B, B2].includes(p.after.source))
    expect(edited?.before?.source === B || edited?.before?.source === B2).toBe(true)
    expect(pairs.filter((p) => !p.before).length).toBe(1)
    expect(pairs.filter((p) => !p.after).length).toBe(0)
  }
})

test("align: wholesale replacement with equal counts stays unpaired", () => {
  const pairs = alignCells(mk([A, B]), mk([A, X]))
  expect(pairs.filter((p) => p.before && p.after).length).toBe(1)
  expect(pairs.length).toBe(3)
})

test("a 300-cell rewrite where every cell changed aligns quickly", () => {
  const body = (i: number, v: number) =>
    Array.from({ length: 30 }, (_, l) => `value_${i}_${l} = compute(${v}, ${l}, "column_${l}")`).join("\n")
  const plain = (v: number) =>
    nb(Array.from({ length: 300 }, (_, i) => ({ cell_type: "code", source: body(i, v), outputs: [] })))
  const before = parseCodeCells("a.ipynb", plain(1))
  const after = parseCodeCells("a.ipynb", plain(2))
  const start = performance.now()
  const pairs = alignCells(before, after)
  expect(performance.now() - start).toBeLessThan(300)
  // Every cell is accounted for once on each side.
  expect(pairs.filter((p) => p.before).length).toBe(300)
  expect(pairs.filter((p) => p.after).length).toBe(300)
})
