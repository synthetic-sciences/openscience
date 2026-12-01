import { expect, test } from "bun:test"
import { MCP } from "../../src/mcp"
import { ConnectorCatalog } from "../../src/mcp/catalog"
import { Instance } from "../../src/project/instance"
import { tmpdir, trustProject } from "../fixture/fixture"

test.skipIf(process.env.OPENSCIENCE_LIVE_KEENABLE !== "1")(
  "the anonymous Keenable preset searches and fetches a public page",
  async () => {
    const setup = ConnectorCatalog.get("keenable-search")!.setup!
    expect(setup.oauth).toBe("off")
    await using tmp = await tmpdir({
      git: true,
      config: {
        mcp: { [setup.name]: { type: "remote", url: setup.url, oauth: false, enabled: true, timeout: 30_000 } },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await trustProject()
        try {
          const tools = await MCP.tools()
          const options = { toolCallId: "keenable-public-smoke", messages: [] }
          const result = await tools["keenable-search_search_web_pages"]!.execute!(
            { query: "OpenScience research workspace", max_results: 1 },
            options,
          )
          expect(result.isError).not.toBe(true)
          expect(result.content.length).toBeGreaterThan(0)
          const page = await tools["keenable-search_fetch_page_content"]!.execute!(
            { urls: ["https://example.com"], max_chars: 500 },
            options,
          )
          expect(page.isError).not.toBe(true)
          expect(JSON.stringify(page.content)).toContain("Example Domain")
        } finally {
          await (await MCP.clients())[setup.name]?.close()
        }
      },
    })
  },
  90_000,
)
