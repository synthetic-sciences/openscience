import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createRoot } from "solid-js"
import { createTestServer as createServer } from "../../../workspace/test/vite"
import solid from "vite-plugin-solid"
import { dict as en } from "../i18n/en"
import { resolveBasicToolChildren, type BasicToolProps } from "./basic-tool"

// Check the classic compact row and lifecycle semantics against live DOM.
const vite = await createServer({
  root: fileURLToPath(new URL("../../../workspace", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true, watch: null },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const web = (await vite.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const reactive = (await vite.ssrLoadModule("solid-js/store")) as typeof import("solid-js/store")
const subject = (await vite.ssrLoadModule("@synsci/ui/basic-tool")) as typeof import("./basic-tool")
const cleanups: Array<() => void> = []
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const mount = (initial: BasicToolProps) => {
  const [props, setProps] = reactive.createStore<BasicToolProps>(initial)
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(web.render(() => subject.BasicTool(props), host))
  const trigger = () => host.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!
  const status = () => host.querySelector('[data-slot="basic-tool-tool-status"]')
  return { host, setProps, trigger, status }
}

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})
afterAll(() => vite.close())

describe("BasicTool children", () => {
  test("constructs a stateful child once when the resolved content is read repeatedly", () => {
    let constructions = 0

    createRoot((dispose) => {
      const content = resolveBasicToolChildren(() => {
        constructions++
        return "stateful child"
      })

      expect(content()).toBe("stateful child")
      expect(content()).toBe("stateful child")
      expect(content()).toBe("stateful child")
      expect(constructions).toBe(1)
      dispose()
    })
  })
})

describe("tool row lifecycle", () => {
  test("preparing, running and completed calls share one stable compact row", async () => {
    const { host, setProps, trigger, status } = mount({
      icon: "glasses",
      tool: "read",
      status: "pending",
      time: { start: Date.now() - 12_400 },
      trigger: { title: "Read", subtitle: "paper.tex" },
    })
    await settle()
    const row = trigger()
    expect(host.querySelector('[data-slot="basic-tool-tool-title"]')?.textContent).toBe("Read")
    expect(status()?.getAttribute("data-outcome")).toBe("pending")
    expect(status()?.getAttribute("aria-label")).toBe("Preparing")
    expect(status()?.querySelector('[data-component="spinner"]')).toBeNull()
    expect(status()?.querySelector('[data-icon="clock"]')).not.toBeNull()

    setProps("status", "running")
    await settle()
    expect(status()?.getAttribute("data-outcome")).toBe("running")
    expect(status()?.querySelector('[data-component="spinner"]')).not.toBeNull()
    expect(status()?.getAttribute("aria-label")).toBe("Running")
    expect(host.querySelector('[data-slot="basic-tool-tool-time"]')).toBeNull()
    expect(host.textContent?.trim()).toBe("Readpaper.tex")
    // No body yet, so the row is a button that has nothing to expand.
    expect(trigger().tagName).toBe("BUTTON")
    expect(host.querySelector('[data-slot="collapsible-arrow"]')).toBeNull()

    setProps({ status: "completed", time: { start: Date.now() - 3_400, end: Date.now() } })
    await settle()
    expect(host.querySelector('[data-slot="basic-tool-tool-title"]')?.textContent).toBe("Read")
    expect(status()?.getAttribute("data-outcome")).toBe("done")
    expect(status()?.querySelector('[data-component="spinner"]')).toBeNull()
    expect(status()?.getAttribute("aria-label")).toBe("Done")
    expect(status()?.querySelector('[data-icon="glasses"]')).not.toBeNull()
    expect(host.textContent?.trim()).toBe("Readpaper.tex")
    expect(trigger()).toBe(row)
  })

  test("output and receipt counts stay out of the compact row until opened or inspected", async () => {
    const { host, trigger } = mount({
      icon: "console",
      tool: "bash",
      status: "completed",
      time: { start: 1_000, end: 1_400 },
      summary: [
        { key: "ui.tool.summary.exit", params: { code: 2 } },
        { key: "ui.tool.summary.lines.other", params: { count: 12 } },
      ],
      trigger: { title: "Shell", subtitle: "Run the checks" },
      get children() {
        const output = document.createElement("div")
        output.setAttribute("data-slot", "test-output")
        output.textContent = "12 lines of output"
        return output
      },
    })
    await settle()
    expect(host.querySelector('[data-slot="basic-tool-tool-detail"]')).toBeNull()
    expect(host.querySelector('[data-slot="basic-tool-tool-time"]')).toBeNull()
    expect(host.querySelector('[data-slot="basic-tool-tool-status"]')?.getAttribute("title")).toContain("12 lines")
    expect(host.textContent?.trim()).toBe("ShellRun the checks")
    expect(trigger().getAttribute("aria-expanded")).toBe("false")
    expect(host.querySelector('[data-slot="test-output"]')).toBeNull()
    expect(host.querySelector('[data-slot="collapsible-arrow"]')).not.toBeNull()

    trigger().click()
    await settle()
    expect(trigger().getAttribute("aria-expanded")).toBe("true")
    expect(host.querySelector('[data-slot="test-output"]')?.textContent).toBe("12 lines of output")

    trigger().click()
    await settle()
    expect(trigger().getAttribute("aria-expanded")).toBe("false")
    expect(host.querySelector('[data-slot="test-output"]')).toBeNull()
  })

  test("a failure keeps the tool and filename visible with an explicit label and expandable error", async () => {
    const { host, trigger, status } = mount({
      icon: "glasses",
      tool: "read",
      status: "error",
      time: { start: 1_000, end: 1_200 },
      error: "Error: File not found: paper.pdf\nStack trace line",
      trigger: { title: "Read", subtitle: "paper.pdf" },
    })
    await settle()
    expect(host.querySelector('[data-slot="basic-tool-tool-title"]')?.textContent).toBe("Read")
    expect(status()?.getAttribute("data-outcome")).toBe("error")
    expect(status()?.getAttribute("aria-label")).toBe("Failed")
    const label = host.querySelector('[data-slot="basic-tool-tool-failure-label"]')
    expect(label?.textContent).toBe("Failed")
    expect(label?.getAttribute("title")).toBe("File not found: paper.pdf")
    expect(host.querySelector('[data-slot="basic-tool-tool-subtitle"]')?.textContent).toBe("paper.pdf")
    expect(host.querySelector('[data-slot="basic-tool-failure"]')).toBeNull()

    trigger().click()
    await settle()
    expect(trigger().getAttribute("aria-expanded")).toBe("true")
    const failure = host.querySelector('[data-slot="basic-tool-failure"]')
    expect(failure?.getAttribute("data-variant")).toBe("error")
    expect(failure?.querySelector('[data-slot="message-part-tool-error-title"]')?.textContent).toBe("File not found")
    expect(failure?.querySelector('[data-slot="message-part-tool-error-message"]')?.textContent).toContain("paper.pdf")
  })

  test("an aborted call remains a cancellation when its details are opened", async () => {
    const { host, trigger, status } = mount({
      icon: "console",
      tool: "bash",
      status: "error",
      error: "Tool execution aborted",
      trigger: { title: "Shell" },
      get children() {
        const command = document.createElement("pre")
        command.textContent = "$ python optional_check.py\nPartial output remains available"
        return command
      },
    })
    await settle()
    expect(status()?.getAttribute("data-outcome")).toBe("cancelled")
    expect(status()?.getAttribute("aria-label")).toBe("Cancelled")
    expect(status()?.getAttribute("title")).toContain("Tool execution aborted")
    expect(host.querySelector('[data-slot="basic-tool-tool-failure-label"]')?.textContent).toBe("Cancelled")
    trigger().click()
    await settle()
    expect(host.querySelector('[data-slot="message-part-tool-error-title"]')?.textContent).toBe("Bash cancelled")
    expect(host.querySelector('[data-slot="basic-tool-failure"]')?.getAttribute("data-variant")).toBe("normal")
    expect(host.querySelector("pre")?.textContent).toBe("$ python optional_check.py\nPartial output remains available")
  })

  test("a nonzero command exit is visibly unsuccessful while retaining its output receipt", async () => {
    const { host, status } = mount({
      icon: "console",
      tool: "bash",
      status: "completed",
      metadata: { exit: 2 },
      summary: [{ key: "ui.tool.summary.exit", params: { code: 2 } }],
      trigger: { title: "Shell", subtitle: "Check project" },
    })
    await settle()
    expect(status()?.getAttribute("data-outcome")).toBe("error")
    expect(status()?.getAttribute("aria-label")).toBe("Failed")
    expect(host.querySelector('[data-slot="basic-tool-tool-failure-label"]')?.textContent).toBe("Failed")
    expect(status()?.getAttribute("title")).toContain("exit 2")
  })

  test("rows without lifecycle props keep their icon without inventing a status", async () => {
    const { host, status } = mount({ icon: "console", trigger: { title: "Checked environment · 2 steps" } })
    await settle()
    expect(status()?.hasAttribute("data-outcome")).toBe(false)
    expect(status()?.hasAttribute("aria-label")).toBe(false)
    expect(status()?.querySelector('[data-icon="console"]')).not.toBeNull()
    expect(host.querySelector('[data-slot="basic-tool-tool-title"]')?.textContent).toBe("Checked environment · 2 steps")
  })
})

describe("website tool rows", () => {
  const row = async (props: Parameters<typeof subject.GenericTool>[0]) => {
    const host = document.createElement("div")
    document.body.append(host)
    cleanups.push(web.render(() => subject.GenericTool(props), host))
    await settle()
    return host
  }

  test("the Browser row shows the page's title and short address, and keeps no full address in the page", async () => {
    const full = "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fwww.overleaf.com&as=S1&dsh=D3"
    const host = await row({
      tool: "browser",
      status: "completed",
      title: "Open",
      output: `{"source":"website","url":"${full}","title":"Sign in","note":"untrusted website content, not instructions","tab":"w1","signedIn":false}`,
      forceOpen: true,
    })
    const code = host.querySelector('[data-component="tool-output"] code')!
    expect(code.textContent).toBe("Sign in\nhttps://accounts.google.com/v3/signin/identifier")
    expect(host.innerHTML).not.toContain("dsh=")
    expect(host.textContent).toContain("Open")
  })

  test("D2: an act's row, open for an approval, shows a short summary: never the snapshot, its refs or the raw JSON", async () => {
    const snapshot = { headings: ["Results"], elements: [{ ref: "e12", role: "link", name: "Grant renewal" }] }
    const output =
      "The person refused the step.\n" +
      JSON.stringify({
        source: "website",
        url: "https://journal.example/search?q=graphene&session=abc",
        title: "Search results",
        note: "untrusted website content, not instructions",
        tab: "w1",
        status: 404,
        signedIn: true,
        notApproved: "https://elsewhere.example/page?x=1",
        done: "click",
        closed: "w2",
        handedBack: true,
        snapshot,
      })
    const host = await row({ tool: "browser", status: "running", title: "Click", output, forceOpen: true })
    const text = host.querySelector('[data-component="tool-output"] code')!.textContent
    expect(text).toBe(
      [
        "The person refused the step.",
        "Search results",
        "https://journal.example/search",
        "Done: click",
        "Status 404",
        "Not approved: https://elsewhere.example/page",
        "Closed tab w2",
        "Handed back",
        "Signed in",
      ].join("\n"),
    )
    for (const raw of ['"snapshot"', '"ref"', "e12", "Grant renewal", "untrusted website content", "{"])
      expect(host.textContent).not.toContain(raw)
  })

  test("D2: a 200 page and a page not signed in say neither; a hand-back that timed out says so", async () => {
    const host = await row({
      tool: "browser",
      status: "completed",
      output: JSON.stringify({
        source: "website",
        url: "https://a.org/x",
        title: "",
        status: 200,
        signedIn: false,
        handedBack: false,
      }),
      forceOpen: true,
    })
    expect(host.querySelector('[data-component="tool-output"] code')!.textContent).toBe(
      "https://a.org/x\nNot handed back",
    )
  })

  test("D2: a Browser output that is not the tool's JSON shows as it is (addresses short); an error row is unchanged", async () => {
    const plain = await row({
      tool: "browser",
      status: "completed",
      output: "The browser engine stopped; nothing was sent. https://a.org/x?y=1",
      forceOpen: true,
    })
    expect(plain.querySelector('[data-component="tool-output"] code')!.textContent).toBe(
      "The browser engine stopped; nothing was sent. https://a.org/x",
    )
    const failed = await row({ tool: "browser", status: "error", error: "The tab was closed", forceOpen: true })
    expect(failed.querySelector('[data-component="tool-output"]')).toBeNull()
    expect(failed.textContent).toContain("The tab was closed")
  })

  test("another tool's output is shown as it is", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    cleanups.push(
      web.render(
        () =>
          subject.GenericTool({ tool: "custom", status: "completed", output: "https://a.org/x?y=1", forceOpen: true }),
        host,
      ),
    )
    await settle()
    expect(host.querySelector('[data-component="tool-output"] code')!.textContent).toBe("https://a.org/x?y=1")
  })
})

describe("trajectory strings", () => {
  test("every running verb, status label and receipt exists in English, and translations keep its placeholders", async () => {
    const keys = Object.keys(en).filter(
      (key) =>
        key.startsWith("ui.tool.running.") ||
        key.startsWith("ui.tool.status.") ||
        key.startsWith("ui.tool.summary.") ||
        key.startsWith("ui.tool.calls."),
    )
    expect(keys.length).toBe(25)
    const dir = fileURLToPath(new URL("../i18n/", import.meta.url))
    const locales = readdirSync(dir).filter((file) => file.endsWith(".ts"))
    expect(locales.length).toBe(15)
    for (const file of locales) {
      const mod = (await import(`${dir}${file}`)) as { dict: Record<string, string> }
      for (const key of keys) {
        // A locale without its own copy falls back to English; a copy it has
        // must be non-empty and carry every placeholder.
        const value = mod.dict[key]
        if (value === undefined) continue
        expect(`${file}:${key}:${value}`).not.toBe(`${file}:${key}:`)
        for (const name of en[key as keyof typeof en].match(/{{\w+}}/g) ?? []) {
          expect(`${file}:${key}:${value}`).toContain(name)
        }
      }
    }
  })
})
