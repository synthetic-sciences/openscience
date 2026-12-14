import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import type { JSX } from "solid-js"
import { createTestServer as createServer } from "../../test/vite"
import solid from "vite-plugin-solid"
import type { ProjectCreateInput } from "./dialog-create-project"

const style = fileURLToPath(new URL("./dialog-create-project.css", import.meta.url))
const cleanups: Array<() => void> = []
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: {
    noExternal: true,
    resolve: { conditions: ["browser", "production"] },
  },
})
const [subject, dialogs, web] = await Promise.all([
  server.ssrLoadModule("/src/components/dialog-create-project.tsx") as Promise<
    typeof import("./dialog-create-project")
  >,
  server.ssrLoadModule("@synsci/ui/context/dialog") as Promise<typeof import("@synsci/ui/context/dialog")>,
  server.ssrLoadModule("solid-js/web") as Promise<typeof import("solid-js/web")>,
])

afterAll(() => server.close())

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const mount = (view: () => JSX.Element) => {
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(web.render(view, host))
  return host
}

function Harness(props: {
  allowExample?: boolean
  onCreate: (input: ProjectCreateInput) => Promise<void>
  onChooseSources: () => void
  sources?: string[]
  os?: "macos" | "windows"
}): JSX.Element {
  const dialog = dialogs.useDialog()
  const button = document.createElement("button")
  button.type = "button"
  button.textContent = "New project"
  button.addEventListener("click", () => {
    dialog.show(() =>
      subject.DialogCreateProject({
        onCreate: props.onCreate,
        allowExample: props.allowExample,
        onChooseSources: props.onChooseSources,
        sources: props.sources,
        os: props.os,
      }),
    )
  })
  return button
}

describe("DialogCreateProject", () => {
  test("submits the user name through the create action", async () => {
    const inputs: ProjectCreateInput[] = []
    const host = mount(() =>
      dialogs.DialogProvider({
        get children() {
          return Harness({
            onCreate: async (input) => {
              inputs.push(input)
            },
            onChooseSources: () => {},
          })
        },
      }),
    )

    host.querySelector<HTMLButtonElement>("button")?.click()
    expect(document.body.textContent).toContain("optionally connect folders")
    expect(document.body.querySelector('input[name="example"]')).toBeNull()
    const input = document.body.querySelector<HTMLInputElement>('input[name="name"]')
    if (input) {
      input.value = "Cell atlas"
      input.dispatchEvent(new InputEvent("input", { bubbles: true }))
    }
    const create = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Create project",
    )
    create?.click()
    await Promise.resolve()

    expect(inputs).toEqual([{ name: "Cell atlas", sources: [] }])
  })

  test("the sample is opt-in, respects a custom name and keeps the project isolated", async () => {
    const inputs: ProjectCreateInput[] = []
    const host = mount(() =>
      dialogs.DialogProvider({
        get children() {
          return Harness({
            allowExample: true,
            onCreate: async (input) => {
              inputs.push(input)
            },
            onChooseSources: () => {},
          })
        },
      }),
    )
    host.querySelector<HTMLButtonElement>("button")?.click()
    const input = document.body.querySelector<HTMLInputElement>('input[name="name"]')!
    input.value = "Test project"
    input.dispatchEvent(new InputEvent("input", { bubbles: true }))
    const sample = document.body.querySelector<HTMLInputElement>('input[name="example"]')!
    expect(sample.checked).toBe(false)
    sample.click()
    expect(input.value).toBe("Test project")
    expect(document.body.textContent).not.toContain("Add source folders")
    sample.click()
    expect(document.body.textContent).toContain("Add source folders")
    sample.click()
    document.body.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
    await Promise.resolve()
    expect(inputs).toEqual([{ name: "Test project", example: "shade", sources: [] }])
  })

  test("opens the source-folder chooser from the primary source area", () => {
    const choices: string[] = []
    const host = mount(() =>
      dialogs.DialogProvider({
        get children() {
          return Harness({
            onCreate: async () => {},
            onChooseSources: () => choices.push("choose"),
          })
        },
      }),
    )

    host.querySelector<HTMLButtonElement>("button")?.click()
    const action = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
      button.textContent?.includes("Add source folders"),
    )
    action?.click()

    expect(choices).toEqual(["choose"])
  })

  test("names the one file manager the system folder dialog opens", () => {
    const hint = (os?: "macos" | "windows") => {
      const host = mount(() =>
        dialogs.DialogProvider({
          get children() {
            return Harness({ onCreate: async () => {}, onChooseSources: () => {}, os })
          },
        }),
      )
      host.querySelector<HTMLButtonElement>("button")?.click()
      const action = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
        button.textContent?.includes("Add source folders"),
      )
      const text = action?.textContent?.replace("Add source folders", "").trim()
      cleanups.splice(0).forEach((cleanup) => cleanup())
      document.body.replaceChildren()
      return text
    }

    expect(hint("macos")).toBe("Choose with Finder")
    expect(hint("windows")).toBe("Choose with File Explorer")
    expect(hint()).toBe("Choose a folder")
  })

  test("creates durable read-write source connections", async () => {
    const inputs: ProjectCreateInput[] = []
    const host = mount(() =>
      dialogs.DialogProvider({
        get children() {
          return Harness({
            onCreate: async (input) => {
              inputs.push(input)
            },
            onChooseSources: () => {},
            sources: ["/Users/aayam/kras-speedrun"],
          })
        },
      }),
    )

    host.querySelector<HTMLButtonElement>("button")?.click()
    const input = document.body.querySelector<HTMLInputElement>('input[name="name"]')
    if (input) {
      input.value = "KRAS study"
      input.dispatchEvent(new InputEvent("input", { bubbles: true }))
    }
    expect(document.body.textContent).toContain("kras-speedrun")
    expect(document.body.textContent).toContain("/Users/aayam/kras-speedrun")
    const create = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Create project",
    )
    create?.click()
    await Promise.resolve()

    expect(inputs).toEqual([
      {
        name: "KRAS study",
        sources: [{ path: "/Users/aayam/kras-speedrun", access: "write" }],
      },
    ])
  })

  test("offers importing Claude Code and Codex conversations only with source folders, off by default", async () => {
    const inputs: ProjectCreateInput[] = []
    const host = mount(() =>
      dialogs.DialogProvider({
        get children() {
          return Harness({
            onCreate: async (input) => {
              inputs.push(input)
            },
            onChooseSources: () => {},
            sources: ["/Users/aayam/kras-speedrun"],
          })
        },
      }),
    )
    host.querySelector<HTMLButtonElement>("button")?.click()
    const box = document.body.querySelector<HTMLInputElement>('input[name="import-conversations"]')
    expect(box).not.toBeNull()
    expect(box!.checked).toBe(false)
    box!.click()
    const input = document.body.querySelector<HTMLInputElement>('input[name="name"]')!
    input.value = "KRAS study"
    input.dispatchEvent(new InputEvent("input", { bubbles: true }))
    Array.from(document.body.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent === "Create project")
      ?.click()
    await Promise.resolve()
    expect(inputs[0]).toMatchObject({ name: "KRAS study", importConversations: true })
  })

  test("hides the import option without source folders", () => {
    const host = mount(() =>
      dialogs.DialogProvider({
        get children() {
          return Harness({ onCreate: async () => {}, onChooseSources: () => {} })
        },
      }),
    )
    host.querySelector<HTMLButtonElement>("button")?.click()
    expect(document.body.querySelector('input[name="import-conversations"]')).toBeNull()
  })
})
