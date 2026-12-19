import { describe, expect, test } from "bun:test"
import type { MessageV2 } from "../../src/session/message-v2"
import { SessionCompaction } from "../../src/session/compaction"
import { Token } from "../../src/util/token"

const LIMIT = 8_000

function message(index: number, text: string, extra: object[] = []) {
  const id = `msg_${String(index).padStart(6, "0")}`
  return {
    info: { id, sessionID: "ses_1", role: "user", internal: { type: "prompt", epoch: id } },
    parts: [{ id: `prt_${index}`, messageID: id, sessionID: "ses_1", type: "text", text }, ...extra],
  } as unknown as MessageV2.WithParts
}

const record = (texts: string[], options?: { limit?: number; recall?: boolean; followed?: boolean }) =>
  SessionCompaction.requestRecord(
    texts.map((text, index) => message(index, text)),
    { limit: LIMIT, recall: true, followed: true, ...options },
  )

describe("what the person wrote, carried through a compaction", () => {
  test("messages within the limit are kept word for word, oldest first", () => {
    const texts = ["Report p-values to 3 decimals.", "  Keep\n\n  this layout.", "Change of plan: 2 decimals instead."]
    const out = record(texts)!
    const at = texts.map((text) => out.indexOf(text.trim()))
    expect(at.every((index) => index >= 0)).toBe(true)
    expect(at).toEqual(at.toSorted((a, b) => a - b))
    expect(out).toContain("a later message overrides an earlier one")
    expect(out).not.toContain("left out")
  })

  test("over the limit the largest message is shortened and an early short rule stays whole", () => {
    const paste = `START_RULE\n${"sample voltage ridge carbon\n".repeat(4_000)}END_RULE`
    const out = record(["Use 2 decimals, never 3.", paste, "Write to results/final_v6.csv."])!
    expect(out).toContain("Use 2 decimals, never 3.")
    expect(out).toContain("Write to results/final_v6.csv.")
    expect(out).toContain("START_RULE")
    expect(out).toContain("END_RULE")
    expect(out).toMatch(/\[… [\d,]+ characters left out\. Search this conversation with recall/)
    expect(Token.estimate(out)).toBeLessThanOrEqual(LIMIT)
    // The room there is gets used rather than cut to a token excerpt.
    expect(Token.estimate(out)).toBeGreaterThan(LIMIT * 0.9)
  })

  test("a shortened message does not overrule what the summary kept from its middle", () => {
    const note = "the record that follows may hold what was cut"
    expect(record(["x".repeat(60_000)])).toContain(note)
    expect(record(["Use 2 decimals."])).not.toContain(note)
  })

  test("the marker counts the characters that are really gone", () => {
    const paste = "x".repeat(60_000)
    const out = record([paste])!
    const gone = Number(out.match(/\[… ([\d,]+) characters/)![1].replaceAll(",", ""))
    expect((out.match(/x{50,}/g) ?? []).join("").length + gone).toBe(paste.length)
  })

  test("with too many messages the oldest are dropped and the record says so", () => {
    const out = record(Array.from({ length: 3_000 }, (_, index) => `Rule number ${index} stands.`))!
    expect(out).toContain("Rule number 2999 stands.")
    expect(out).not.toContain("Rule number 0 stands.")
    expect(out).toMatch(/\[[\d,]+ older messages left out/)
    expect(Token.estimate(out)).toBeLessThanOrEqual(LIMIT)
  })

  test("a shortened message in another script stays within the limit and splits no character", () => {
    const out = record(["🧬".repeat(20_000), "实验".repeat(10_000)])!
    expect(Token.estimate(out)).toBeLessThanOrEqual(LIMIT)
    expect(out.isWellFormed()).toBe(true)
  })

  test("files are named, injected text is left out", () => {
    const out = SessionCompaction.requestRecord(
      [
        message(1, "Summarise this paper.", [
          { type: "file", mime: "application/pdf", filename: "paper.pdf", url: "data:application/pdf;base64,QUJD" },
          { type: "text", text: "INJECTED_NOTE", synthetic: true },
        ]),
      ],
      { limit: LIMIT, recall: true, followed: true },
    )!
    expect(out).toContain("[attached: paper.pdf]")
    expect(out).not.toContain("QUJD")
    expect(out).not.toContain("INJECTED_NOTE")
  })

  test("nothing said means no record, and recall is named only where it is offered", () => {
    expect(record([])).toBeUndefined()
    expect(record(["x".repeat(60_000)], { recall: false })).not.toContain("recall")
  })

  test("only a conversation that shows the newest request elsewhere says so", () => {
    expect(record(["One."], { followed: true })).toContain("newest request")
    expect(record(["One."], { followed: false })).not.toContain("newest request")
  })
})
