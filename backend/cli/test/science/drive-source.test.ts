import { expect, spyOn, test } from "bun:test"
import { Drive } from "../../src/research/drive"
import { Network } from "../../src/settings/network"
import { Instance } from "../../src/project/instance"
import { ProjectRoutes } from "../../src/server/routes/project"
import { DriveRoutes } from "../../src/server/routes/drive"
import { CredentialsRoutes, saveCredential } from "../../src/server/routes/settings/credentials"
import { tmpdir } from "../fixture/fixture"
import { ToolRegistry } from "../../src/tool/registry"
import { DriveSourceTool } from "../../src/tool/drive-source"
import { Session } from "../../src/session"

test("a Drive grant pins the file, revision and bytes and rechecks both project and upstream access", async () => {
  await using tmp = await tmpdir({ git: true })
  await using other = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const id = "selected_file_123"
      const endpoint = DriveRoutes()
      const ref = "https://docs.google.com/document/d/" + id + "/edit"
      const post = () =>
        endpoint.request("/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ref }),
        })
      let version = "1"
      let downloadable = true
      let revokeOnDownload: (() => Promise<void>) | undefined
      const requested: string[] = []
      const spy = spyOn(Network, "fetch").mockImplementation(async (url, init) => {
        requested.push(url)
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer temporary-drive-fixture")
        expect(new URL(url).hostname).toBe("www.googleapis.com")
        expect(new URL(url).pathname.startsWith("/drive/v3/files/" + id)).toBe(true)
        if (url.includes("/export?")) {
          await revokeOnDownload?.()
          return new Response("File version " + version)
        }
        return Response.json({
          id,
          name: "Selected report",
          mimeType: "application/vnd.google-apps.document",
          version,
          capabilities: { canDownload: downloadable, canEdit: true },
        })
      })
      try {
        await saveCredential("google-drive", { credential: "temporary-drive-fixture" })
        const selected = await (await post()).json()
        expect(selected).toMatchObject({
          id,
          title: "Selected report",
          version: "1",
          upstreamAccess: "edit",
          url: "https://drive.google.com/open?id=" + id,
        })
        expect((await (await post()).json()).selection).toBe(selected.selection)
        expect(await (await ProjectRoutes().request("/current/drive")).json()).toHaveLength(1)
        const path = "/" + selected.selection + "/content"
        const open = (v: string) => endpoint.request(path + "?version=" + v)
        const first = await open("1")
        expect(await first.text()).toBe("File version 1")
        expect(first.headers.get("X-Drive-SHA256")).toBe(
          new Bun.CryptoHasher("sha256").update("File version 1").digest("hex"),
        )
        const offered = () =>
          ToolRegistry.tools(
            { providerID: "fixture", modelID: "fixture" },
            undefined,
            (id) => id === "drive_source",
          ).then((tools) => tools.map((t) => t.id))
        expect(await offered()).toContain("drive_source")
        const tool = await DriveSourceTool.init()
        const session = await Session.create({})
        const read = await tool.execute(
          { action: "read", selection: selected.selection, version: "1" },
          {
            sessionID: session.id,
            messageID: "msg_drive",
            agent: "research",
            messages: [],
            abort: new AbortController().signal,
            metadata: () => {},
            ask: async () => {},
          },
        )
        expect(read.output).toContain("(#drive-" + selected.selection + "-1)")
        expect(read.output).toContain("File version 1")
        expect(await Instance.provide({ directory: other.path, fn: async () => (await open("1")).status })).toBe(404)
        version = "2"
        expect((await open("1")).status).toBe(409)
        expect((await open("2")).status).toBe(409)
        const updated = await endpoint.request("/" + selected.selection + "/refresh", { method: "POST" })
        expect(await updated.json()).toMatchObject({ selection: selected.selection, version: "2" })
        expect(await (await open("2")).text()).toBe("File version 2")
        downloadable = false
        expect((await open("2")).status).toBe(403)
        expect((await endpoint.request("/" + selected.selection + "/refresh", { method: "POST" })).status).toBe(403)
        downloadable = true
        revokeOnDownload = () => Drive.remove(selected.selection)
        expect((await open("2")).status).toBe(404)
        expect(await offered()).not.toContain("drive_source")
        const reconnected = await (await post()).json()
        expect(reconnected.selection).not.toBe(selected.selection)
        expect((await open("2")).status).toBe(404)
        expect(requested.some((url) => new URL(url).pathname === "/drive/v3/files")).toBe(false)
      } finally {
        spy.mockRestore()
        await CredentialsRoutes().request("/google-drive", { method: "DELETE" })
      }
    },
  })
})

test("Drive refresh credentials use only Google's fixed token endpoint; an expired credential cannot read a file", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const calls: string[] = []
      const spy = spyOn(Network, "fetch").mockImplementation(async (url, options) => {
        calls.push(url)
        if (url === "https://oauth2.googleapis.com/token") {
          expect(new URLSearchParams(String(options?.body)).get("refresh_token")).toBe("fixture-refresh")
          return Response.json({ access_token: "fixture-access" })
        }
        expect(new Headers(options?.headers).get("authorization")).toBe("Bearer fixture-access")
        return new Response("untrusted upstream text", { status: 401 })
      })
      try {
        await saveCredential("google-drive", {
          credential: JSON.stringify({
            type: "authorized_user",
            client_id: "fixture-client",
            client_secret: "fixture-secret",
            refresh_token: "fixture-refresh",
            token_uri: "https://unrelated.example/token",
          }),
        })
        await expect(
          Drive.add("https://drive.google.com/open?id=selected_file_456", new AbortController().signal),
        ).rejects.toThrow("expired")
        expect(calls.map((url) => new URL(url).host)).toEqual(["oauth2.googleapis.com", "www.googleapis.com"])
        expect(await Drive.list()).toHaveLength(0)
        expect(() => Drive.fileID("https://drive.google.com.evil.example/file/d/stolen_id")).toThrow("Google Drive")
      } finally {
        spy.mockRestore()
        await CredentialsRoutes().request("/google-drive", { method: "DELETE" })
      }
    },
  })
})
