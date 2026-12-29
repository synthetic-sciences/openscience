import { describe, expect, test } from "bun:test"
import type { Provider } from "../../src/provider/provider"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionCompaction } from "../../src/session/compaction"
import { managedOpenRouterBaseURL } from "../../src/openscience/synced-env-policy"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"
import { pdfDataURL } from "../fixture/pdf"

// A 33-page paper attached to a 272K GPT-6 Luna turn and then opened with the
// read tool was estimated at 229,316 tokens and refused. An attached PDF now
// travels as a note and is read as text, a section at a time. The read tool no
// longer attaches a PDF; `opened` stands for one attached by an older session.
const sessionID = "ses_pdf"
const paper = pdfDataURL(33, 1_000)

function model(input: { npm?: string; url?: string; pdf?: boolean; attachment?: boolean; providerID?: string } = {}) {
  return {
    id: "gpt-6-luna",
    providerID: input.providerID ?? "openai-codex",
    name: "GPT-6 Luna",
    api: { id: "gpt-6-luna", npm: input.npm ?? "@ai-sdk/openai", url: input.url ?? "https://api.openai.com/v1" },
    capabilities: {
      attachment: input.attachment ?? true,
      input: { text: true, image: true, audio: false, video: false, pdf: input.pdf ?? true },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 272_000, output: 128_000 },
  } as unknown as Provider.Model
}

const file = (messageID: string, id: string, url: string) => ({
  id,
  sessionID,
  messageID,
  type: "file" as const,
  mime: "application/pdf",
  filename: "paper.pdf",
  url,
})

function transcript(attached: string, ...opened: string[]) {
  const user = {
    id: "msg_1",
    sessionID,
    role: "user",
    time: { created: 1 },
    agent: "research",
    model: { providerID: "openai-codex", modelID: "gpt-6-luna" },
  } as MessageV2.User
  return [
    {
      info: user,
      parts: [
        { id: "prt_1", sessionID, messageID: "msg_1", type: "text", text: "Review the paper." },
        file("msg_1", "prt_2", attached),
      ],
    },
    {
      info: {
        id: "msg_2",
        sessionID,
        role: "assistant",
        parentID: "msg_1",
        time: { created: 2, completed: 3 },
        providerID: "openai-codex",
        modelID: "gpt-6-luna",
        finish: "tool-calls",
      },
      parts: opened.map((url, index) => ({
        id: `prt_3${index}`,
        sessionID,
        messageID: "msg_2",
        type: "tool",
        callID: `call_${index}`,
        tool: "read",
        state: {
          status: "completed",
          input: { filePath: `/paper-${index}.pdf` },
          output: `PDF attached ${index}`,
          title: "paper.pdf",
          metadata: {},
          time: { start: 2, end: 3 },
          attachments: [file("msg_2", `prt_4${index}`, url)],
        },
      })),
    },
  ] as unknown as MessageV2.WithParts[]
}

const payload = (url: string) => url.slice(url.indexOf(",") + 1)
const copies = async (input: MessageV2.WithParts[], target: Provider.Model) =>
  JSON.stringify(await MessageV2.toModelMessages(input, target)).split(payload(paper)).length - 1

describe("a PDF in the request", () => {
  test("travels as a note when the person attached it, and is counted as one", async () => {
    const messages = transcript(paper)
    expect(await copies(messages, model())).toBe(0)
    const sent = JSON.stringify(await MessageV2.toModelMessages(messages, model()))
    expect(sent).toContain("PDF attached: paper.pdf")
    expect(sent).toContain("read tool")
    const counted = MessageV2.composition(messages, { model: model() })
    expect(counted.document).toBe(0)
    expect(counted.total).toBeLessThan(200)
    expect(SessionCompaction.messageTokens(messages[0])).toBe(counted.total)
  })

  test("without text is sent once when it is opened twice", async () => {
    const messages = transcript(paper, paper, paper)
    expect(await copies(messages, model())).toBe(1)
    expect(JSON.stringify(await MessageV2.toModelMessages(messages, model()))).toContain(MessageV2.DUPLICATE_PDF)
  })

  test("is still sent when another PDF came first", async () => {
    expect(await copies(transcript(pdfDataURL(2), paper), model())).toBe(1)
  })

  test("is counted once when it is opened twice", () => {
    const once = MessageV2.composition(transcript(paper, paper), { model: model() }).document
    expect(once).toBeGreaterThan(0)
    expect(MessageV2.composition(transcript(paper, paper, paper), { model: model() }).document).toBe(once)
  })

  test("is counted at the lower OpenAI page rate, and at the full rate elsewhere", () => {
    const one = transcript(paper, paper)
    expect(MessageV2.composition(one, { model: model() }).document).toBe(33 * 1_500)
    expect(MessageV2.composition(one, { model: model({ npm: "@ai-sdk/anthropic" }) }).document).toBe(33 * 3_000)
  })

  test("is not counted on a route that never sends it", async () => {
    const managed = model({
      npm: "@openrouter/ai-sdk-provider",
      providerID: "openrouter",
      url: managedOpenRouterBaseURL(),
      pdf: false,
    })
    expect(await copies(transcript(paper, paper), managed)).toBe(0)
    expect(MessageV2.composition(transcript(paper, paper), { model: managed }).document).toBe(0)
    expect(
      MessageV2.composition(transcript(paper, paper), { model: model({ pdf: false, attachment: false }) }).document,
    ).toBe(0)
  })

  test("over the page limit is counted as the note that replaces it", () => {
    const thesis = pdfDataURL(MessageV2.PDF_MAX_PAGES + 1)
    expect(MessageV2.composition(transcript(thesis, thesis), { model: model() }).document).toBe(0)
  })

  test("attached and then read fits the 272K window it fits in practice", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const messages = transcript(paper, paper)
        const result = await SessionPrompt.contextPreflight({
          messages,
          current: messages[0].info as MessageV2.User,
          system: ["s".repeat(120_000)],
          tools: {},
          model: model(),
        })
        expect(result.hard).toBe(216_000)
        expect(result.newest).toBeLessThan(result.hard / 2)
      },
    })
  })
})

// At a 100K window the same paper took the request over its budget each time it
// was opened. Compaction dropped it, the model opened it again, and so on.
describe("a PDF that leaves no room to work", () => {
  const usable = (context: number) => context - 32_000
  const held = (messages: MessageV2.WithParts[], context: number, target = model()) =>
    SessionCompaction.withheldDocuments(messages, target, usable(context))

  test("travels as a note", async () => {
    const messages = transcript(paper, paper)
    const withheld = held(messages, 100_000)
    const sent = JSON.stringify(await MessageV2.toModelMessages(messages, model(), { withheld }))
    expect(sent).not.toContain(payload(paper))
    expect(sent).toContain("PDF not attached: paper.pdf")
    expect(sent).toContain("image")
  })

  test("is counted as the note", () => {
    const messages = transcript(paper, paper)
    const counted = MessageV2.composition(messages, { model: model(), withheld: held(messages, 100_000) })
    expect(counted.document).toBe(0)
    expect(counted.total).toBeLessThan(1_000)
  })

  test("is still attached when the window has room", () => {
    expect(held(transcript(paper, paper), 272_000).size).toBe(0)
    const longest = pdfDataURL(MessageV2.PDF_MAX_PAGES)
    expect(held(transcript(longest, longest), 272_000).size).toBe(0)
  })

  test("does not hold back a short one opened beside it", async () => {
    const short = pdfDataURL(2)
    const messages = transcript(paper, paper, short)
    const withheld = held(messages, 100_000)
    const sent = JSON.stringify(await MessageV2.toModelMessages(messages, model(), { withheld }))
    expect(sent).toContain(payload(short))
    expect(sent).not.toContain(payload(paper))
  })

  test("holds back the one that no longer fits beside those already sent", () => {
    const first = pdfDataURL(10, 10)
    const second = pdfDataURL(10, 20)
    const withheld = held(transcript(paper, first, second), 100_000)
    expect([...withheld]).toEqual([payload(second)])
  })

  test("does not take the turn over a 100K budget when it is opened", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const messages = transcript(paper, paper)
        const current = { ...(messages[0].info as MessageV2.User), context: 100_000 }
        const result = await SessionPrompt.contextPreflight({
          messages,
          current,
          system: ["s".repeat(80_000)],
          tools: {},
          model: model(),
        })
        expect(result.newest).toBeLessThan(result.hard)
        expect(result.total).toBeLessThan(result.hard)
        expect([...result.withheld]).toEqual([payload(paper)])
      },
    })
  })

  test("does not push the turn that opened it out of the kept tail", () => {
    const messages = transcript(paper, paper)
    const withheld = held(messages, 100_000)
    const size = messages.reduce((sum, message) => sum + SessionCompaction.messageTokens(message, { withheld }), 0)
    expect(size).toBeLessThan(1_000)
  })

  test("is sized for the kept tail as the route bills it", () => {
    const opened = transcript(paper, paper)[1]
    for (const target of [model(), model({ npm: "@ai-sdk/anthropic" })])
      expect(SessionCompaction.messageTokens(opened, { model: target })).toBe(
        MessageV2.composition([opened], { model: target }).total,
      )
  })

  test("over the page limit points to the read tool, not to tools to install", () => {
    const note = MessageV2.oversizedPdfNote(140, "book.pdf")
    expect(note).toContain("read tool")
    expect(note).not.toMatch(/pip install|pdftotext/)
  })
})
