import { expect, test } from "bun:test"
import { Auth } from "../../src/auth"
import { CodexAuthPlugin } from "../../src/plugin/codex"
import { Instance } from "../../src/project/instance"
import { CodexModels } from "../../src/provider/codex-models"
import { tmpdir } from "../fixture/fixture"

test("every Codex response's models ETag is passed on, so a changed model list is noticed", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const previous = { auth: await Auth.get("openai-codex"), fetch: globalThis.fetch, note: CodexModels.noteEtag }
      const seen: (string | null | undefined)[] = []
      CodexModels.noteEtag = (etag) => {
        seen.push(etag)
        return Promise.resolve()
      }
      await Auth.set("openai-codex", { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3600000 })
      let n = 0
      globalThis.fetch = (async () =>
        new Response("{}", { headers: { "x-models-etag": n++ === 0 ? "a" : "b" } })) as unknown as typeof fetch
      try {
        const plugin = await CodexAuthPlugin()
        const options = await plugin.auth!.loader!(() => Auth.get("openai-codex"), {
          id: "openai-codex",
          name: "ChatGPT",
          source: "custom",
          env: [],
          options: {},
          models: {},
        })
        const send = options.fetch as (input: string, init: RequestInit) => Promise<Response>
        const body = JSON.stringify({ model: "gpt-6.2-sol", input: [] })
        await send("https://api.openai.com/v1/responses", { method: "POST", body })
        await send("https://api.openai.com/v1/responses", { method: "POST", body })
        expect(seen).toEqual(["a", "b"])
      } finally {
        globalThis.fetch = previous.fetch
        CodexModels.noteEtag = previous.note
        if (previous.auth) await Auth.set("openai-codex", previous.auth)
        else await Auth.remove("openai-codex")
      }
    },
  })
})
