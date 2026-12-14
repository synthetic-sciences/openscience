import { describe, expect, test } from "bun:test"
import { uiStore } from "@/atlas/store/ui"
import { openProjectFile } from "../files/open-project-file"
import { clearOfHandles, isVisualFile, projectFile, relativeToProject, visualLabel, type VisualBridge } from "./bridge"
import { COMPOSER_SEND_EVENT, listenComposerSend, sendFromComposer } from "@/components/composer-send"
import { fileBridge, openInVisual } from "./open"

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text()

describe("Visual pane wiring", () => {
  test("only HTML under the project's visuals/ folder counts as a visual", () => {
    expect(isVisualFile("C:\\Work", "visuals/chart/index.html")).toBe(true)
    expect(projectFile("C:\\Work", "visuals/a.html")).toBe("C:\\Work\\visuals\\a.html")
    expect(relativeToProject("C:\\Work", "C:\\Work\\visuals\\a.html")).toBe("visuals/a.html")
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

  test("a rejected project visual reports the filename to its opener and leaves Files selected", async () => {
    uiStore.openContext("files")
    const attempted: string[][] = []
    const bridge = {
      open: async (...args: string[]) => {
        attempted.push(args)
        throw new Error("Error invoking remote method 'openscience:visual-open': Error: Access denied")
      },
    } as unknown as VisualBridge
    for (const path of ["/work/p/visuals/chart.html", "visuals/chart.html"]) {
      const error = await new Promise<string>((report) => openProjectFile("/work/p", path, "ses_a", bridge, report))
      expect(error).toBe("chart.html could not open in Browser. Access denied")
      expect(attempted.at(-1)).toEqual(["ses_a", "/work/p", "/work/p/visuals/chart.html"])
      expect(uiStore.context()).toBe("files")
    }
    expect(attempted).toHaveLength(2)
  })

  test("only a desktop with local visual support can take an HTML preview out of Files", async () => {
    const calls: string[] = []
    const bridge = {
      open: async () => {
        calls.push("open")
      },
    } as unknown as VisualBridge
    const web = { ...bridge, websitesOnly: true }
    expect(fileBridge()).toBeUndefined()
    expect(fileBridge(web)).toBeUndefined()
    expect(fileBridge(bridge)).toBe(bridge)
    uiStore.openContext("files")
    expect(await openInVisual(web, "ses_a", "/work/p", "visuals/a.html")).toContain("verified file access")
    expect(calls).toHaveLength(0)
    expect(uiStore.context()).toBe("files")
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
