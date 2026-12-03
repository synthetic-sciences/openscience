import { describe, expect, test } from "bun:test"
import { isVisualFile, projectFile, relativeToProject, visualLabel } from "./bridge"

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

  test("Files opens a project visual in the pane, and the web preview says where it runs", async () => {
    const files = await read("../FilesPane.tsx")
    expect(files).toContain('from.kind === "project" && isVisualFile(projectRoot(), file.path)')
    const preview = await read("../FilePreview.tsx")
    expect(preview).toContain("Interactive visuals open in the desktop app")
    expect(preview).toContain(
      'const webVisual = () => platform?.platform === "web" && isVisualFile(directory(), requestPath())',
    )
    expect(preview).toContain("Open in Visual")
  })
})
