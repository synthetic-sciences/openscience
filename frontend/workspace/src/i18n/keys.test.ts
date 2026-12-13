import { describe, expect, test } from "bun:test"
import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { dict as en } from "./en"
import { dict as uiEn } from "@synsci/ui/i18n/en"

// The translators fall back to English for any key a locale lacks, so English
// is the one dictionary every referenced key must exist in. Keys assembled at
// runtime from template strings are typed against the dictionary instead.
const roots = ["..", "../../../ui/src"].map((relative) => fileURLToPath(new URL(relative, import.meta.url)))

function sources(dir: string, into: string[] = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      if (entry !== "node_modules" && entry !== "i18n") sources(path, into)
      continue
    }
    if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) into.push(path)
  }
  return into
}

describe("interface copy keys", () => {
  test('every key referenced by t("…") in the workspace and ui sources exists in English', async () => {
    const known = new Set([...Object.keys(en), ...Object.keys(uiEn)])
    const missing: string[] = []
    let references = 0
    for (const file of roots.flatMap((root) => sources(root))) {
      const text = await Bun.file(file).text()
      for (const match of text.matchAll(/\bt\(\s*(["'])([^"'\n]+)\1/g)) {
        references++
        if (!known.has(match[2])) missing.push(`${file}: ${match[2]}`)
      }
    }
    expect(references).toBeGreaterThan(100)
    expect(missing).toEqual([])
  })
})

describe("the Browser entry's copy", () => {
  test("is in every locale, and zh calls it 浏览器", async () => {
    const keys = Object.keys(en).filter(
      (key) => key.startsWith("session.context.browser") || key.startsWith("visual.empty."),
    )
    expect(keys).toEqual([
      "session.context.browser",
      "session.context.browser.detail",
      "session.context.browser.open",
      "visual.empty.title",
      "visual.empty.conversation",
      "visual.empty.search",
      "visual.empty.intro",
      "visual.empty.openWebsite",
      "visual.empty.webOff",
      "visual.empty.settings",
    ])
    const dir = fileURLToPath(new URL(".", import.meta.url))
    const locales = readdirSync(dir).filter((file) => /^[a-z]+\.ts$/.test(file) && file !== "en.ts")
    expect(locales.length).toBe(14)
    for (const file of locales) {
      const { dict } = (await import(join(dir, file))) as { dict: Record<string, string> }
      for (const key of keys) expect(dict[key], `${file} ${key}`).toBeTruthy()
      expect(dict["visual.empty.search"], file).toContain("Google")
      // The site goes where the copy names it.
      expect(dict["visual.control.waiting"], file).toContain("{{origin}}")
      expect(dict["visual.control.waitingSubmit"], file).toContain("{{origin}}")
      // The browser's privacy notice names the proxy in every language.
      expect(dict["visual.notice.privacy"], file).toContain("Synthetic Sciences")
      expect(dict["visual.notice.dismiss"], file).toBeTruthy()
    }
    const { dict: zh } = (await import("./zh")) as { dict: Record<string, string> }
    expect(zh["session.context.browser"]).toBe("浏览器")
  })
})

describe("the Browser pane's control labels", () => {
  test("is in every locale", async () => {
    const keys = Object.keys(en).filter((key) => key.startsWith("visual.control."))
    expect(keys).toEqual([
      "visual.control.tabs",
      "visual.control.saved",
      "visual.control.zoom",
      "visual.control.closeZoom",
      "visual.control.zoomIn",
      "visual.control.zoomOut",
      "visual.control.actualSize",
      "visual.control.find",
      "visual.control.previous",
      "visual.control.next",
      "visual.control.closeFind",
      "visual.control.noMatch",
      "visual.control.unavailable",
      "visual.control.retry",
      "visual.control.failed",
      "visual.control.handBack",
      "visual.control.handBackContinue",
      "visual.control.continueMessage",
      "visual.control.continueFailed",
      "visual.control.continueUnnoted",
      "visual.control.takeOver",
      "visual.control.inControl",
      "visual.control.agentDriving",
      "visual.control.agentIdle",
      "visual.control.waiting",
      "visual.control.waitingSubmit",
    ])
    const dir = fileURLToPath(new URL(".", import.meta.url))
    const locales = readdirSync(dir).filter((file) => /^[a-z]+\.ts$/.test(file) && file !== "en.ts")
    expect(locales.length).toBe(14)
    for (const file of locales) {
      const { dict } = (await import(join(dir, file))) as { dict: Record<string, string> }
      for (const key of keys) expect(dict[key], `${file} ${key}`).toBeTruthy()
      // The indicator's two labels are never left in English.
      for (const key of ["visual.control.agentDriving", "visual.control.agentIdle"])
        expect(dict[key], `${file} ${key}`).not.toBe(en[key as keyof typeof en])
    }
    const { dict: zh } = (await import("./zh")) as { dict: Record<string, string> }
    expect(zh["visual.control.takeOver"]).toBe("接管")
    expect(zh["visual.control.inControl"]).toBe("由你控制")
    expect(zh["visual.control.agentDriving"]).toBe("智能体正在操作")
  })
})
