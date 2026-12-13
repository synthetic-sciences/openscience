import { describe, expect, test } from "bun:test"
import { uiStore } from "@/atlas/store/ui"
import { clearOfHandles, isVisualFile, projectFile, relativeToProject, visualLabel, type VisualBridge } from "./bridge"
import { COMPOSER_SEND_EVENT, listenComposerSend, sendFromComposer } from "@/components/composer-send"
import { openInVisual } from "./open"

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text()

describe("Visual pane wiring", () => {
  test("only HTML under the project's visuals/ folder counts as a visual", () => {
    expect(isVisualFile("/work/p", "visuals/sir/index.html")).toBe(true)
    expect(isVisualFile("/work/p", "/work/p/visuals/sir/index.htm")).toBe(true)
    expect(isVisualFile("/work/p/", "visuals/My plot/β sweep.html")).toBe(true)
    expect(isVisualFile("/work/p", "reports/visuals/a.html")).toBe(false)
    expect(isVisualFile("/work/p", "visuals/notes.md")).toBe(false)
    expect(isVisualFile("/work/p", "/elsewhere/visuals/a.html")).toBe(false)
    expect(projectFile("/work/p/", "./visuals/a.html")).toBe("/work/p/visuals/a.html")
    expect(relativeToProject("/work/p", "/work/p/visuals/a.html")).toBe("visuals/a.html")
    expect(visualLabel("/work/p/visuals/sir/index.html")).toBe("sir")
    expect(visualLabel("/work/p/visuals/sir/phase.html")).toBe("phase.html")
  })

  test("deleting a conversation tells the shell to forget its visual page", async () => {
    const source = await read("../../pages/session.tsx")
    const remove = source.slice(
      source.indexOf("async function deleteSession("),
      source.indexOf("async function renameSession("),
    )
    expect(remove.indexOf('platform.visual?.control(sessionID, "forget")')).toBeGreaterThan(
      remove.indexOf("await sync.session.delete(sessionID)"),
    )
  })

  test("every deleted conversation, whoever deleted it, tells the shell to forget its visual page", async () => {
    const source = await read("../../context/global-sync.tsx")
    const deleted = source.slice(source.indexOf('case "session.deleted": {'), source.indexOf('case "session.diff":'))
    expect(deleted).toContain('void platform.visual?.control(sessionID, "forget").catch(() => undefined)')
    // Before the child-session early exit: a subagent's conversation has its own page too.
    expect(deleted.indexOf('control(sessionID, "forget")')).toBeLessThan(
      deleted.indexOf("if (event.properties.info.parentID) break"),
    )
  })

  test("Open in Browser shows the Browser tab only once the shell opened the file, and returns its error otherwise", async () => {
    uiStore.openContext("files")
    const refusing = {
      open: async () => {
        throw new Error(
          "Error invoking remote method 'openscience:visual-open': Error: The visual must be opened from the conversation's project folder",
        )
      },
    } as unknown as VisualBridge
    expect(await openInVisual(refusing, "ses_a", "/work/p", "visuals/a.html")).toBe(
      "The visual must be opened from the conversation's project folder",
    )
    expect(uiStore.context()).toBe("files")

    const seen: unknown[] = []
    const opening = {
      open: async (...args: unknown[]) => void seen.push(args, uiStore.context()),
    } as unknown as VisualBridge
    expect(await openInVisual(opening, "ses_a", "/work/p", "visuals/a.html")).toBeUndefined()
    expect(seen).toEqual([["ses_a", "/work/p", "/work/p/visuals/a.html"], "files"])
    expect(uiStore.context()).toBe("visual")
  })

  test("a failed Open in Browser is shown where the person clicked", async () => {
    const files = await read("../FilesPane.tsx")
    expect(files).toContain("setError(`${file.name} could not open in Browser. ${failed}`)")
    const preview = await read("../FilePreview.tsx")
    expect(preview).toContain('<span class="atlas-file-visual-error" role="alert">')
    expect(preview).toContain('setVisualError(failed ? `Couldn’t open in Browser: ${failed}` : "")')
  })

  test("Files opens a project visual in the pane, and the web preview says where it runs", async () => {
    const files = await read("../FilesPane.tsx")
    expect(files).toContain('from.kind === "project" && isVisualFile(projectRoot(), file.path)')
    const preview = await read("../FilePreview.tsx")
    expect(preview).toContain("Interactive visuals open in the desktop app")
    expect(preview).toContain(
      'const webVisual = () => platform?.platform === "web" && isVisualFile(directory(), requestPath())',
    )
    expect(preview).toContain("Open in Browser")
  })

  test("a native page is kept off resize handles at either edge, and only where they overlap it", () => {
    const box = { left: 100, top: 40, width: 400, height: 300 }
    const at = (left: number, top: number, width: number, height: number) => ({ left, top, width, height })
    // A handle astride the left edge: the page starts past it.
    expect(clearOfHandles(box, [at(92, 0, 16, 600)])).toEqual({ left: 108, top: 40, width: 392, height: 300 })
    // One on the right edge: the page ends before it.
    expect(clearOfHandles(box, [at(495, 0, 10, 600)])).toEqual({ left: 100, top: 40, width: 395, height: 300 })
    // Elsewhere (the sidebar's), above or below it, or hidden: nothing changes.
    expect(clearOfHandles(box, [at(10, 0, 16, 600), at(92, 400, 16, 50), at(92, 0, 0, 0)])).toEqual(box)
  })

  test("Hand back and continue sends through the conversation's composer, its normal send path", async () => {
    const pane = await read("../RightPane.tsx")
    expect(pane).toContain("send={(text) => sendFromComposer(sessionID, text)}")
    expect(pane).toContain('working={(sync.data.session_status?.[sessionID]?.type ?? "idle") !== "idle"}')
    const composer = await read("../../components/prompt-input.tsx")
    // A composer still sending the person's own message takes nothing: the pane is told it was not sent.
    expect(composer).toMatch(
      /\(text\) => \{\s*if \(submitting\(\)\) return false\s*void handleSubmit\(new Event\("submit"\), undefined, text\)\s*return true\s*\}/,
    )
  })

  test("a composer takes a send for its own conversation once; none for it says so", () => {
    const got: string[] = []
    const stopA = listenComposerSend(
      () => "ses_a",
      (text) => got.push(`a:${text}`) > 0,
    )
    const stopAgain = listenComposerSend(
      () => "ses_a",
      (text) => got.push(`a2:${text}`) > 0,
    )
    const stopNew = listenComposerSend(
      () => undefined,
      (text) => got.push(`new:${text}`) > 0,
    )
    try {
      expect(sendFromComposer("ses_a", "Continue.")).toBe(true)
      expect(got).toEqual(["a:Continue."])
      expect(sendFromComposer("ses_b", "Continue.")).toBe(false)
      expect(sendFromComposer("ses_a", "   ")).toBe(false)
      expect(got).toEqual(["a:Continue."])
      expect(COMPOSER_SEND_EVENT).toBe("openscience:composer-send")
    } finally {
      stopA()
      stopAgain()
      stopNew()
    }
  })

  test("a composer busy with a send declines one: it is reported as not sent", () => {
    let busy = true
    const got: string[] = []
    const stop = listenComposerSend(
      () => "ses_a",
      (text) => {
        if (busy) return false
        got.push(text)
        return true
      },
    )
    try {
      expect(sendFromComposer("ses_a", "Continue.")).toBe(false)
      busy = false
      expect(sendFromComposer("ses_a", "Continue.")).toBe(true)
      expect(got).toEqual(["Continue."])
    } finally {
      stop()
    }
  })
})
