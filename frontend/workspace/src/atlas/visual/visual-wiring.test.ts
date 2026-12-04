import { describe, expect, test } from "bun:test"
import { uiStore } from "@/atlas/store/ui"
import { isVisualFile, projectFile, relativeToProject, visualLabel, type VisualBridge } from "./bridge"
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
})
