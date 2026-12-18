import { describe, expect, test } from "bun:test"
import type { Provider } from "../../src/provider/provider"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { managedOpenRouterBaseURL } from "../../src/openscience/synced-env-policy"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"
import { pdfDataURL } from "./composition.test"

// A 33-page paper attached to a 272K GPT-6 Luna turn and then opened with the
// read tool was estimated at 229,316 tokens and refused. ChatGPT billed the
// same attachment at about 600 tokens a page, and held one copy of it.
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

function transcript(attached: string, opened: string) {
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
      parts: [
        {
          id: "prt_3",
          sessionID,
          messageID: "msg_2",
          type: "tool",
          callID: "call_1",
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: "/paper.pdf" },
            output: "PDF read successfully: 33 pages",
            title: "paper.pdf",
            metadata: {},
            time: { start: 2, end: 3 },
            attachments: [file("msg_2", "prt_4", opened)],
          },
        },
      ],
    },
  ] as unknown as MessageV2.WithParts[]
}

const payload = (url: string) => url.slice(url.indexOf(",") + 1)
const copies = (input: MessageV2.WithParts[], target: Provider.Model) =>
  JSON.stringify(MessageV2.toModelMessages(input, target)).split(payload(paper)).length - 1

describe("a PDF in the request", () => {
  test("is sent once when the read tool opens the attached file", () => {
    const messages = transcript(paper, paper)
    expect(copies(messages, model())).toBe(1)
    expect(JSON.stringify(MessageV2.toModelMessages(messages, model()))).toContain(MessageV2.DUPLICATE_PDF)
  })

  test("is still sent when another PDF came first", () => {
    expect(copies(transcript(pdfDataURL(2), paper), model())).toBe(1)
  })

  test("is counted once when the read tool opens the attached file", () => {
    const once = MessageV2.composition(transcript(paper, paper).slice(0, 1), { model: model() }).document
    expect(once).toBeGreaterThan(0)
    expect(MessageV2.composition(transcript(paper, paper), { model: model() }).document).toBe(once)
  })

  test("is counted at the lower OpenAI page rate, and at the full rate elsewhere", () => {
    const one = transcript(paper, paper).slice(0, 1)
    expect(MessageV2.composition(one, { model: model() }).document).toBe(33 * 1_500)
    expect(MessageV2.composition(one, { model: model({ npm: "@ai-sdk/anthropic" }) }).document).toBe(33 * 3_000)
  })

  test("is not counted on a route that never sends it", () => {
    const managed = model({
      npm: "@openrouter/ai-sdk-provider",
      providerID: "openrouter",
      url: managedOpenRouterBaseURL(),
      pdf: false,
    })
    expect(copies(transcript(paper, paper), managed)).toBe(1) // the transform turns this one into a note
    expect(MessageV2.composition(transcript(paper, paper), { model: managed }).document).toBe(0)
    expect(
      MessageV2.composition(transcript(paper, paper), { model: model({ pdf: false, attachment: false }) }).document,
    ).toBe(0)
  })

  test("over the page limit is counted as the note that replaces it", () => {
    const thesis = pdfDataURL(MessageV2.PDF_MAX_PAGES + 1)
    expect(MessageV2.composition(transcript(thesis, thesis).slice(0, 1), { model: model() }).document).toBe(0)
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
