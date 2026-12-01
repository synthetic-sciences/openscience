import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { GitHubSelection, GitHubFile, githubFileCitation } from "@synsci/util/github-source"
import { GitHubFileRoutes } from "../../src/server/routes/github-files"
import { ProjectRoutes } from "../../src/server/routes/project"
import { GitHubFiles } from "../../src/research/github-files"
import { ToolRegistry } from "../../src/tool/registry"
import { GitHubSourceTool } from "../../src/tool/github-source"
import { GitHubApp } from "../../src/project/github-app"
import { Network } from "../../src/settings/network"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { Storage } from "../../src/storage/storage"
import { tmpdir } from "../fixture/fixture"

const old = "a".repeat(40),
  fresh = "b".repeat(40),
  input = { repository: "fixture-lab/models", ref: "work/results", path: "analysis/fit.py", access: "public" as const }
const content = (revision: string) => (revision === old ? "import math\nscore = 5\n" : "import math\nscore = 7\n")
const hash = (text: string) =>
  createHash("sha1")
    .update("blob " + Buffer.byteLength(text) + "\0")
    .update(text)
    .digest("hex")
const endpoint = GitHubFileRoutes()
async function scenario(
  run: (s: {
    other: string
    state: { rev: string; allowed: boolean; visibility: string; corrupt: boolean; during?: () => Promise<void> }
    requests: string[]
  }) => Promise<void>,
) {
  await using project = await tmpdir({ git: true })
  await using other = await tmpdir({ git: true })
  const state: { rev: string; allowed: boolean; visibility: string; corrupt: boolean; during?: () => Promise<void> } = {
    rev: old,
    allowed: true,
    visibility: "public",
    corrupt: false,
  }
  const requests: string[] = []
  const fixture = spyOn(Network, "fetch").mockImplementation(async (raw, init, options) => {
    const url = new URL(raw)
    expect(url.hostname).toBe("api.github.com")
    expect(options?.maxRedirects).toBe(0)
    expect(init?.method ?? "GET").toBe("GET")
    requests.push(url.pathname)
    if (!state.allowed) return Response.json({}, { status: 404 })
    const headers = new Headers(init?.headers)
    if (state.visibility === "private") expect(headers.get("Authorization")).toBe("Bearer fixture-installation-read")
    else expect(headers.has("Authorization")).toBe(false)
    if (url.pathname === "/repos/fixture-lab/models")
      return Response.json({ id: 73, full_name: input.repository, visibility: state.visibility })
    const base = "/repos/fixture-lab/models/commits/"
    if (url.pathname.startsWith(base)) {
      expect(headers.get("accept")).toBe("application/vnd.github.sha")
      const ref = decodeURIComponent(url.pathname.slice(base.length))
      if (ref === old || ref === fresh) return new Response(ref)
      expect(ref).toBe(input.ref)
      return new Response(state.rev)
    }
    expect(url.pathname).toBe("/repos/fixture-lab/models/contents/" + input.path)
    const rev = url.searchParams.get("ref")!
    expect([old, fresh]).toContain(rev)
    const text = content(rev)
    await state.during?.()
    return Response.json({
      path: input.path,
      type: "file",
      encoding: "base64",
      size: Buffer.byteLength(text),
      sha: state.corrupt ? "f".repeat(40) : hash(text),
      content: Buffer.from(text).toString("base64"),
    })
  })
  try {
    await Instance.provide({ directory: project.path, fn: () => run({ other: other.path, state, requests }) })
  } finally {
    fixture.mockRestore()
  }
}
const add = (access: "installation" | "public" = "public") =>
  endpoint.request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...input, access }),
  })
const open = (selection: string, revision: string) => endpoint.request("/" + selection + "/content?commit=" + revision)

test("pins only the selected GitHub path; refresh preserves old content-addressed citations under the same grant", async () => {
  await scenario(async ({ state, other, requests }) => {
    const offered = () =>
      ToolRegistry.tools({ providerID: "fixture", modelID: "fixture" }, undefined, (id) => id === "github_source").then(
        (tools) => tools.map((t) => t.id),
      )
    expect(await offered()).toEqual([])
    const added = await add()
    if (!added.ok) throw new Error(await added.text())
    const first = GitHubFile.parse(await added.json())
    expect(await offered()).toEqual(["github_source"])
    expect(first).toMatchObject({
      ...input,
      commit: old,
      blob: hash(content(old)),
      repositoryID: 73,
      visibility: "public",
    })
    expect(first.url).toBe("https://github.com/fixture-lab/models/blob/" + old + "/analysis/fit.py")
    expect(await (await ProjectRoutes().request("/current/github-files")).json()).toHaveLength(1)
    expect((await (await add()).json()).selection).toBe(first.selection)
    expect((await open(first.selection, fresh)).status).toBe(404)
    const projected = await Instance.provide({ directory: other, fn: () => open(first.selection, old) })
    expect(projected.status).toBe(404)
    state.rev = fresh
    const updated = await endpoint.request("/" + first.selection + "/refresh", { method: "POST" })
    expect(await updated.json()).toMatchObject({
      selection: first.selection,
      commit: fresh,
      blob: hash(content(fresh)),
    })
    for (const revision of [old, fresh]) {
      const response = await open(first.selection, revision)
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(await response.json()).toMatchObject({
        source: { commit: revision, blob: hash(content(revision)) },
        text: content(revision),
      })
    }
    const file = await GitHubSourceTool.init(),
      session = await Session.create({})
    const read = await file.execute(
      { action: "read", selection: first.selection, commit: old, startLine: 2 },
      {
        sessionID: session.id,
        messageID: "msg_git",
        agent: "research",
        messages: [],
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
      },
    )
    const fragment = "#github-file-" + first.selection + "-" + old
    expect(read.output).toContain(fragment)
    expect(read.output).toContain("score = 5")
    expect(read.output).not.toContain("import math")
    expect(githubFileCitation(fragment)).toEqual({ selection: first.selection, commit: old })
    expect(JSON.stringify(await Storage.read(["github_files", Instance.project.id]))).not.toContain("score")
    state.corrupt = true
    expect((await open(first.selection, old)).status).toBe(409)
    state.corrupt = false
    state.allowed = false
    expect((await open(first.selection, old)).status).toBe(403)
    expect((await endpoint.request("/" + first.selection + "/refresh", { method: "POST" })).status).toBe(403)
    state.allowed = true
    state.during = async () => {
      state.allowed = false
    }
    expect((await open(first.selection, old)).status).toBe(403)
    state.allowed = true
    state.during = () => GitHubFiles.remove(first.selection)
    expect((await open(first.selection, old)).status).toBe(404)
    state.during = undefined
    expect((await (await add()).json()).selection).not.toBe(first.selection)
    expect((await open(first.selection, fresh)).status).toBe(404)
    expect(requests.some((p) => p.includes("/trees/"))).toBe(false)
  })
})
test("uses only the selected installation and refuses a replacement App or revoked read permission", async () => {
  await scenario(async ({ state }) => {
    state.visibility = "private"
    let installation = "72"
    const gateway = spyOn(GitHubApp, "installation").mockImplementation(async (repo, permission) => {
      expect(repo).toBe(input.repository)
      expect(permission).toBe("read")
      return {
        revision: "fixture-revision",
        identity: { appID: "51", installationID: installation, bot: "fixture[bot]", repositoryID: 73 },
        token: "fixture-installation-read",
      }
    })
    const credential = spyOn(GitHubApp, "credentialRevision").mockResolvedValue("fixture-revision")
    try {
      const first = GitHubFile.parse(await (await add("installation")).json())
      expect(first).toMatchObject({
        visibility: "private",
        identity: { appID: "51", installationID: "72", bot: "fixture[bot]" },
      })
      expect((await open(first.selection, old)).status).toBe(200)
      installation = "99"
      expect((await open(first.selection, old)).status).toBe(403)
      expect((await add("installation")).status).toBe(409)
      installation = "72"
      state.during = async () => {
        credential.mockResolvedValue("rotated")
      }
      expect((await open(first.selection, old)).status).toBe(403)
      state.allowed = false
      expect((await open(first.selection, old)).status).toBe(403)
    } finally {
      gateway.mockRestore()
      credential.mockRestore()
    }
  })
})
test("rejects repository URLs, traversal, directory paths and noncanonical citation fragments", () => {
  for (const changed of [
    { repository: "https://example.test/x/y" },
    { repository: "fixture/.." },
    { path: "../secrets" },
    { path: "folder/" },
    { ref: "../../outside" },
    { ref: "x\ny" },
  ])
    expect(GitHubSelection.safeParse({ ...input, ...changed }).success).toBe(false)
  expect(githubFileCitation("#github-file-arbitrary")).toBeUndefined()
})
