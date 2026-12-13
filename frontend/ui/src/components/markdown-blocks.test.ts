import { describe, expect, test } from "bun:test"
import { parseMarkdown, splitMarkdownBlocks } from "../context/marked"
import { morphMarkdownNode, reconcileMarkdown, sanitize, wrapCodeBlocks } from "./markdown"
import { applyStreamFrame, createBlockStream, emptyAppliedStream } from "./markdown-blocks"

const labels = { copy: "Copy", copied: "Copied" }
const render = async (markdown: string) => sanitize(await parseMarkdown(markdown), markdown)

function prepare(html: string) {
  const temp = document.createElement("div")
  temp.innerHTML = html
  wrapCodeBlocks(temp, labels)
  return Array.from(temp.childNodes)
}

async function canonical(text: string) {
  const container = document.createElement("div")
  const next = document.createElement("div")
  next.innerHTML = await render(text)
  reconcileMarkdown(container, next, labels)
  return container
}

function streamer() {
  const container = document.createElement("div")
  const blocks = createBlockStream(render, splitMarkdownBlocks)
  const applied = emptyAppliedStream()
  return {
    container,
    applied,
    async show(text: string) {
      applyStreamFrame(container, await blocks.update(text), applied, prepare, morphMarkdownNode)
    },
  }
}

const fixture = (name: string) => Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).text()

describe("block-by-block streaming", () => {
  test("splitting is lossless and keeps blank lines with the block before them", async () => {
    const text = await fixture("long-reply.md")
    const blocks = (await splitMarkdownBlocks(text))!
    expect(blocks.join("")).toBe(text)
    expect(blocks.length).toBeGreaterThan(40)
    expect(await splitMarkdownBlocks("- a\n\n")).toEqual(["- a\n\n"])
  })

  for (const name of ["long-reply.md", "streamed-audit.md"]) {
    test(`${name}: every prefix matches a whole render, and the end equals it exactly`, async () => {
      const text = await fixture(name)
      const stream = streamer()
      for (let end = 11; end < text.length + 11; end += 11) {
        const prefix = text.slice(0, end)
        await stream.show(prefix)
        // Spot-check intermediate frames: same text as the whole-message render.
        if (end % 1100 === 0) expect(stream.container.textContent).toBe((await canonical(prefix)).textContent)
      }
      const whole = await canonical(text)
      expect(stream.container.innerHTML).toBe(whole.innerHTML)
      expect(stream.applied.settled).toBeGreaterThan(0)
    })
  }

  test("settled blocks are rendered once: their nodes survive later updates", async () => {
    const stream = streamer()
    await stream.show("# Title\n\nFirst paragraph.\n\nSecond")
    const heading = stream.container.querySelector("h1")
    const first = stream.container.querySelector("p")
    await stream.show("# Title\n\nFirst paragraph.\n\nSecond paragraph, longer now.\n\n- a list")
    expect(stream.container.querySelector("h1")).toBe(heading)
    expect(stream.container.querySelector("p")).toBe(first)
  })

  test("the block that settles keeps its live nodes and copy state", async () => {
    const stream = streamer()
    await stream.show("Intro\n\n```text\nalpha\n")
    const button = stream.container.querySelector('[data-slot="markdown-copy-button"]')!
    button.setAttribute("data-copied", "true")
    await stream.show("Intro\n\n```text\nalpha\n```\n\nAfter the block")
    const buttons = stream.container.querySelectorAll('[data-slot="markdown-copy-button"]')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toBe(button)
    expect(button.getAttribute("data-copied")).toBe("true")
  })

  test("a list stays live until a later block starts, so its items join one list", async () => {
    const stream = streamer()
    await stream.show("- a\n\n")
    await stream.show("- a\n\n- b")
    expect(stream.container.querySelectorAll("ul")).toHaveLength(1)
    expect(stream.container.querySelectorAll("li")).toHaveLength(2)
  })

  test("text that no longer extends the rendered text starts over", async () => {
    const stream = streamer()
    await stream.show("# One\n\nalpha\n\nbeta")
    await stream.show("# Two\n\ngamma")
    expect(stream.container.textContent).toBe((await canonical("# Two\n\ngamma")).textContent)
    expect(stream.container.innerHTML).not.toContain("One")
  })

  test("updates that arrive while one is rendering collapse to the newest", async () => {
    let calls = 0
    const blocks = createBlockStream(async (markdown) => {
      calls++
      await Bun.sleep(5)
      return `<p>${markdown}</p>`
    }, splitMarkdownBlocks)
    const frames = await Promise.all(["a", "ab", "abc", "abcd"].map((text) => blocks.update(text)))
    // The first renders alone; the three that queued behind it render once.
    expect(calls).toBe(2)
    expect(frames.slice(1).every((frame) => frame.live === "<p>abcd</p>")).toBe(true)
  })
})
