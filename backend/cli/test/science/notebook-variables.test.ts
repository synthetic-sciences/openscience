import { describe, expect, test } from "bun:test"
import { diffVariables, parseRInspect, rDescriptor, rInspectReply } from "../../src/science/notebook/variables"

describe("diffVariables", () => {
  test("reports created variables without a previous descriptor", () => {
    expect(diffVariables({}, { x: "int" })).toEqual([{ name: "x", descriptor: "int" }])
  })

  test("reports changed variables with the previous descriptor", () => {
    expect(diffVariables({ df: "DataFrame 2,310×9" }, { df: "DataFrame 1,204×9" })).toEqual([
      { name: "df", descriptor: "DataFrame 1,204×9", previous: "DataFrame 2,310×9" },
    ])
  })

  test("leaves out unchanged and deleted variables", () => {
    expect(diffVariables({ a: "int", gone: "list len 2" }, { a: "int" })).toEqual([])
  })

  test("orders the result by name", () => {
    expect(diffVariables({ b: "int" }, { c: "str len 3", a: "float", b: "float" })).toEqual([
      { name: "a", descriptor: "float" },
      { name: "b", descriptor: "float", previous: "int" },
      { name: "c", descriptor: "str len 3" },
    ])
  })

  test("caps the number of variables reported", () => {
    const after = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`v${String(i).padStart(3, "0")}`, "int"]))
    expect(diffVariables({}, after).length).toBeLessThanOrEqual(20)
  })
})

describe("R descriptors", () => {
  test("two-dimensional objects show rows×columns", () => {
    expect(rDescriptor("data.frame", [1204, 9], 9)).toBe("data.frame 1204×9")
    expect(rDescriptor("tbl_df", [1204, 9], 9)).toBe("tibble 1204×9")
    expect(rDescriptor("matrix", [3, 4], 12)).toBe("matrix 3×4")
  })

  test("other objects show class and length", () => {
    expect(rDescriptor("numeric", [], 12)).toBe("numeric len 12")
    expect(rDescriptor("list", [], 3)).toBe("list len 3")
  })

  test("arrays with more dimensions join them all", () => {
    expect(rDescriptor("array", [2, 3, 4], 24)).toBe("array 2×3×4")
  })

  test("parses the inspector's tab-separated lines", () => {
    const text = [
      "VAR\tdf\ttbl_df\t1204,9\t9",
      "VAR\tx\tnumeric\t\t12",
      "VAR\tbad name\tnumeric\t\t1",
      "garbage line",
      "VAR\tfit\tlm\t\tnot-a-number",
    ].join("\n")
    expect(parseRInspect(text)).toEqual({ df: "tibble 1204×9", x: "numeric len 12", fit: "lm" })
  })

  test("an inspector reply counts only when it says it is complete", () => {
    expect(rInspectReply("ID\tabc\nCOMPLETE\t1\nVAR\tx\tlist\t\t3\n")).toEqual({ x: "list len 3" })
    expect(rInspectReply("ID\tabc\nCOMPLETE\t1\n")).toEqual({})
    expect(rInspectReply("ID\tabc\nCOMPLETE\t0\nVAR\tx\tlist\t\t3\n")).toBeUndefined()
  })
})
