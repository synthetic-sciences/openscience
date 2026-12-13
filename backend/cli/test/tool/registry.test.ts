import { describe, expect, spyOn, test } from "bun:test"
import z from "zod"
import path from "path"
import fs from "fs/promises"
import { tmpdir } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { ToolRegistry } from "../../src/tool/registry"
import { ProjectTrust } from "../../src/project/trust"
import { Tool } from "../../src/tool/tool"
import { Agent } from "../../src/agent/agent"
import { ToolVisibility } from "../../src/tool/visibility"
import { VisualChannel } from "../../src/visual/channel"
import { Provider } from "../../src/provider/provider"
import { BrowserSettings } from "../../src/settings/browser"
import { Global } from "../../src/global"

async function trustProject() {
  const status = await ProjectTrust.status(Instance.project)
  await ProjectTrust.update(Instance.project, { trusted: true, root: status.root })
}

describe("tool.registry", () => {
  test("does not initialize tools filtered out for the current turn", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const initialized: string[] = []
        const probe = Tool.define("selection_probe", async () => {
          initialized.push("selection_probe")
          return {
            description: "probe",
            parameters: z.object({}),
            async execute() {
              return { title: "probe", output: "probe", metadata: {} }
            },
          }
        })
        await ToolRegistry.register(probe)

        const tools = await ToolRegistry.tools(
          { providerID: "test", modelID: "test" },
          undefined,
          (id) => id !== probe.id,
        )

        expect(tools.some((tool) => tool.id === probe.id)).toBe(false)
        expect(initialized).toEqual([])
      },
    })
  })

  test("does not restore the retired Atlas host broker", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect(await ToolRegistry.ids()).not.toEqual(expect.arrayContaining(["atlas", "atlas_record"]))
      },
    })
  })

  test("advertises only the canonical plain runtime tools", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const ids = await ToolRegistry.ids()
        expect(ids.filter((id) => id === "python")).toHaveLength(1)
        expect(ids.filter((id) => id === "r")).toHaveLength(1)
        expect(ids).not.toContain("notebook")
        expect(ids).not.toContain("rkernel")
        expect(ids).toEqual(expect.arrayContaining(["webfetch", "science_search", "science_fetch", "literature"]))
      },
    })
  })

  test("offers research search only with a configured provider and keeps websearch as an alias", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        // No Firecrawl key and no Ace account in this fixture: the tool is
        // withheld rather than advertised as something that cannot work.
        for (const providerID of ["anthropic", "openai", "openrouter"]) {
          const tools = await ToolRegistry.tools({ providerID, modelID: "test-model" })
          expect(tools.map((tool) => tool.id)).not.toContain("research_search")
          expect(tools.map((tool) => tool.id)).not.toContain("websearch")
        }
        expect(await ToolRegistry.ids()).toContain("research_search")
        expect((await ToolRegistry.resolve("websearch", { providerID: "openai", modelID: "gpt-test" }))?.id).toBe(
          "research_search",
        )
      },
    })
  })

  test("keeps the atomic multi-file ApplyPatchTool contract for delegated sessions", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        for (const profile of ["data", "explore"]) {
          const agent = await Agent.get(profile)
          const patch = (await ToolRegistry.tools({ providerID: "openai", modelID: "gpt-5" }, agent)).find(
            (tool) => tool.id === "apply_patch",
          )
          expect(patch?.description).toContain("Multi-file patches are supported in one call")
          expect(patch?.description).toContain("rolls back completed file operations")
          expect(patch?.description).not.toContain(
            "apply_patch verification failed: multi-file patches are not atomic; submit one file per patch",
          )
        }
      },
    })
  })

  test("resolves compatibility aliases without advertising them", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect((await ToolRegistry.resolve("notebook"))?.id).toBe("notebook")
        expect((await ToolRegistry.resolve("rkernel"))?.id).toBe("rkernel")
        expect(await ToolRegistry.resolve("missing-runtime")).toBeUndefined()
      },
    })
  })

  test("project tools cannot shadow canonical or compatibility runtime names", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await ToolRegistry.register({
          id: "python",
          async init() {
            throw new Error("shadowed canonical runtime")
          },
        })
        await ToolRegistry.register({
          id: "notebook",
          async init() {
            throw new Error("shadowed compatibility runtime")
          },
        })

        const ids = await ToolRegistry.ids()
        expect(ids.filter((id) => id === "python")).toHaveLength(1)
        expect(ids).not.toContain("notebook")
        expect((await ToolRegistry.resolve("notebook"))?.id).toBe("notebook")
      },
    })
  })

  test("keeps memory unavailable while the feature is paused", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect(await ToolRegistry.ids()).not.toContain("memory")
      },
    })
  })

  test("loads tools from .openscience/tool (singular)", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const openscienceDir = path.join(dir, ".openscience")
        await fs.mkdir(openscienceDir, { recursive: true })

        const toolDir = path.join(openscienceDir, "tool")
        await fs.mkdir(toolDir, { recursive: true })

        await Bun.write(
          path.join(toolDir, "hello.ts"),
          [
            "export default {",
            "  description: 'hello tool',",
            "  args: {},",
            "  execute: async () => {",
            "    return 'hello world'",
            "  },",
            "}",
            "",
          ].join("\n"),
        )
      },
    })

    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await trustProject()
        const ids = await ToolRegistry.ids()
        expect(ids).toContain("hello")
      },
    })
  })

  test("loads tools from .openscience/tools (plural)", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const openscienceDir = path.join(dir, ".openscience")
        await fs.mkdir(openscienceDir, { recursive: true })

        const toolsDir = path.join(openscienceDir, "tools")
        await fs.mkdir(toolsDir, { recursive: true })

        await Bun.write(
          path.join(toolsDir, "hello.ts"),
          [
            "export default {",
            "  description: 'hello tool',",
            "  args: {},",
            "  execute: async () => {",
            "    return 'hello world'",
            "  },",
            "}",
            "",
          ].join("\n"),
        )
      },
    })

    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await trustProject()
        const ids = await ToolRegistry.ids()
        expect(ids).toContain("hello")
      },
    })
  })
})

describe("tool.registry browser and visual offers", () => {
  const model = { providerID: "test", modelID: "test" }
  const settingsFile = () => path.join(Global.Path.data, "settings", "browser.json")

  async function offered(input: {
    channel: boolean
    image: boolean
    web?: boolean
    visuals?: boolean
    websitesOnly?: boolean
  }) {
    const spies = [
      spyOn(VisualChannel, "available").mockReturnValue(input.channel),
      spyOn(VisualChannel, "websitesOnly").mockReturnValue(!!input.websitesOnly),
      spyOn(Provider, "getModel").mockResolvedValue({ capabilities: { input: { image: input.image } } } as any),
    ]
    try {
      await BrowserSettings.set({
        web: input.web ?? true,
        visuals: input.visuals ?? true,
        sites: [],
        scholarly: false,
        linkSites: [],
      })
      await using tmp = await tmpdir({ git: true })
      return await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const agent = await Agent.get("research")
          return (
            await ToolRegistry.tools(model, agent, (id) => ToolVisibility.enabled(id, { permission: agent.permission }))
          ).map((tool) => tool.id)
        },
      })
    } finally {
      for (const spy of spies) spy.mockRestore()
      await fs.rm(settingsFile(), { force: true })
    }
  }

  test("registry offers browser to research only with the channel, web browsing on and an image model", async () => {
    expect(await offered({ channel: true, image: true })).toContain("browser")
    expect(await offered({ channel: false, image: true })).not.toContain("browser")
    expect(await offered({ channel: true, image: false })).not.toContain("browser")
    expect(await offered({ channel: true, image: true, web: false })).not.toContain("browser")
  })

  test("the website-only desktop cannot advertise the local visual tool", async () => {
    const tools = await offered({ channel: true, image: true, websitesOnly: true })
    expect(tools).toContain("browser")
    expect(tools).not.toContain("visual")
  })

  test("visuals off in settings removes the visual tool", async () => {
    expect(await offered({ channel: true, image: true })).toContain("visual")
    const off = await offered({ channel: true, image: true, visuals: false })
    expect(off).not.toContain("visual")
    expect(off).toContain("browser")
  })
})
