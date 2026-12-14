import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import solid from "vite-plugin-solid"
import { createTestServer } from "../../../test/vite"

const server = await createTestServer({
  root: fileURLToPath(new URL("../../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const [fixture, dialog, web] = await Promise.all([
  server.ssrLoadModule("/src/components/settings/settings-labels.fixture.tsx") as Promise<
    typeof import("./settings-labels.fixture")
  >,
  server.ssrLoadModule("/src/components/dialog-settings.tsx") as Promise<typeof import("../dialog-settings")>,
  server.ssrLoadModule("solid-js/web") as Promise<typeof import("solid-js/web")>,
])
const sidebar = await Bun.file(new URL("../../pages/session-sidebar.css", import.meta.url)).text()
// The real tokens both rules read (font size, weight, family). Loading the
// theme layer itself, rather than standing in for it, is what makes the
// cross-surface comparisons below hold by construction: they fail if the two
// rules ever resolve differently, not only if someone edits this file.
// happy-dom's CSS parser drops a plain rule's declarations that precede a
// nested at-rule (verified: `:root { --a: 1; @media (...) { } }` parses to
// `:root { }`, losing --a), and theme.css nests `@media
// (prefers-color-scheme: dark)` as :root's last rule — loading the file
// verbatim would silently empty out every token below. Load only the
// light-mode :root block that precedes it, still the file's own text.
const themeSource = await Bun.file(new URL("../../../../ui/src/styles/theme.css", import.meta.url)).text()
const themeCut = themeSource.indexOf("@media (prefers-color-scheme: dark)")
if (themeCut < 0) throw new Error("theme.css no longer nests a prefers-color-scheme block inside :root")
const theme = `${themeSource.slice(0, themeCut)}}`

// `--font-mono` stays a stand-in: it is a Tailwind `@theme` utility token that
// only exists after the Tailwind build runs, which this harness does not do.
// The mono test below checks which declaration's cascade wins, not the
// font's real value, so a distinguishable placeholder is enough.
const MONO_TOKEN = `
.settings-dialog {
  --font-mono: ProbeMono;
}
`

const cleanups: Array<() => void> = []

afterAll(() => server.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.head.replaceChildren()
  document.body.replaceChildren()
})

function styled(css: string[], markup?: string) {
  for (const text of css) {
    const style = document.createElement("style")
    style.textContent = text
    document.head.append(style)
  }
  const host = document.createElement("div")
  if (markup) host.innerHTML = markup
  document.body.append(host)
  return host
}

describe("Customize dialog labels and fields", () => {
  test("a field that asks for monospace keeps it inside the dialog", () => {
    const host = styled([dialog.SETTINGS_STYLES, MONO_TOKEN])
    host.className = "settings-dialog"
    cleanups.push(web.render(fixture.ConnectorFields, host))

    const inputs = host.querySelectorAll("input")
    expect(inputs).toHaveLength(2)
    // The dialog resets every control to `font-family: inherit`; without the
    // .settings-dialog .font-mono rule that reset swallows the utility too,
    // because Tailwind utilities sit in a lower cascade layer.
    expect(getComputedStyle(inputs[0]!).fontFamily).toBe("ProbeMono")
    expect(getComputedStyle(inputs[1]!).fontFamily).not.toBe("ProbeMono")
  })

  test("the settings rail uses the same regular and emphasized weights as project actions", () => {
    const host = styled(
      [dialog.SETTINGS_STYLES, sidebar, theme],
      `<div class="settings-dialog"><nav class="settings-nav">
        <button class="settings-nav__item">Billing</button>
        <button class="settings-nav__item" data-active="true">Account</button>
      </nav></div>
      <div class="session-sidebar">
        <span class="session-sidebar__action-copy"><strong>Files</strong></span>
        <div class="session-sidebar__new"><span class="session-sidebar__action-copy"><strong>New chat</strong></span></div>
      </div>`,
    )
    const weight = (selector: string) => getComputedStyle(host.querySelector<HTMLElement>(selector)!).fontWeight
    expect(weight(".settings-nav__item")).toBe(weight(".session-sidebar__action-copy strong"))
    expect(weight(".settings-nav__item[data-active]")).toBe(weight(".session-sidebar__new strong"))
    expect(weight(".settings-nav__item[data-active]")).not.toBe(weight(".settings-nav__item"))
  })
})
