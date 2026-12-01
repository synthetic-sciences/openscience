import { createHash, randomUUID } from "node:crypto"
import { HTTPException } from "hono/http-exception"
import z from "zod"
import { GitHubFile, GitHubSelection, GitSHA } from "@synsci/util/github-source"
import { Instance } from "@/project/instance"
import { GitHubApp } from "@/project/github-app"
import { Network } from "@/settings/network"
import { Storage } from "@/storage/storage"

export namespace GitHubFiles {
  const key = () => ["github_files", Instance.project.id]
  const limit = 1024 * 1024
  const repository = z.object({
    id: z.number().int().positive(),
    full_name: z.string(),
    visibility: z.enum(["public", "private", "internal"]),
  })
  const info = z.object({
    type: z.literal("file"),
    path: z.string(),
    sha: GitSHA,
    size: z.number().int().nonnegative(),
    encoding: z.literal("base64"),
    content: z.string(),
    submodule_git_url: z.string().nullable().optional(),
  })
  type Stored = { source: GitHubFile; editions: Record<string, string> }
  type Access = { token?: string; revision?: string; identity?: GitHubFile["identity"]; repositoryID?: number }
  function failure(status: 400 | 403 | 404 | 409 | 413 | 503, message: string) {
    return new HTTPException(status, {
      message,
      res: Response.json({ message }, { status, headers: { "Cache-Control": "no-store" } }),
    })
  }
  async function auth(input: GitHubSelection, signal: AbortSignal): Promise<Access> {
    if (input.access === "public") return {}
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20000)])
    const app = await GitHubApp.installation(input.repository, "read", deadline).catch((error: unknown) => {
      signal.throwIfAborted()
      if (deadline.aborted || error instanceof GitHubApp.Unavailable)
        throw failure(503, "GitHub could not verify the App connection. Try again later.")
      throw failure(
        403,
        "The selected GitHub App cannot read this repository. Check its installation and Contents permission.",
      )
    })
    return {
      token: app.token,
      revision: app.revision,
      identity: { appID: app.identity.appID, installationID: app.identity.installationID, bot: app.identity.bot },
      repositoryID: app.identity.repositoryID,
    }
  }
  const escaped = (value: string) => value.split("/").map(encodeURIComponent).join("/")
  async function api(endpoint: string, access: Access, signal: AbortSignal, accept = "application/vnd.github+json") {
    const response = await Network.fetch(
      "https://api.github.com/repos/" + endpoint,
      {
        headers: {
          ...GitHubApp.headers,
          Accept: accept,
          ...(access.token ? { Authorization: "Bearer " + access.token } : {}),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      },
      { maxRedirects: 0, maxResponseBytes: 2 * limit },
    ).catch((cause: unknown) => {
      if (cause instanceof Network.ResponseTooLargeError)
        throw failure(413, "The selected GitHub file exceeds the 1 MiB text preview limit.")
      if (signal.aborted) signal.throwIfAborted()
      throw failure(503, "GitHub is unreachable. Check network settings and try again.")
    })
    if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0"))
      throw failure(503, "GitHub’s read limit was reached. Retry after the limit resets.")
    if ([401, 403, 404].includes(response.status))
      throw failure(403, "GitHub no longer permits this connection to read the selected repository, revision or path.")
    if (!response.ok) throw failure(503, "GitHub could not verify the selected file (HTTP " + response.status + ").")
    return response
  }
  async function repo(input: GitHubSelection, access: Access, signal: AbortSignal) {
    const data = repository.safeParse(await (await api(input.repository, access, signal)).json())
    if (
      !data.success ||
      data.data.full_name.toLowerCase() !== input.repository.toLowerCase() ||
      (access.repositoryID && data.data.id !== access.repositoryID) ||
      (input.access === "public" && data.data.visibility !== "public")
    )
      throw failure(403, "GitHub did not confirm the selected repository and access mode.")
    return data.data
  }
  async function commit(input: GitHubSelection, access: Access, signal: AbortSignal) {
    // GitHub's SHA media type avoids downloading a potentially large commit diff.
    const r = await api(
      input.repository + "/commits/" + encodeURIComponent(input.ref),
      access,
      signal,
      "application/vnd.github.sha",
    )
    const parsed = GitSHA.safeParse((await r.text()).trim())
    if (!parsed.success) throw failure(503, "GitHub did not return an exact commit revision.")
    return parsed.data
  }
  async function file(input: GitHubSelection, revision: string, access: Access, signal: AbortSignal) {
    const r = await api(input.repository + "/contents/" + escaped(input.path) + "?ref=" + revision, access, signal)
    const data = await r.json()
    if (!Array.isArray(data) && Number(data?.size) > limit)
      throw failure(413, "The selected GitHub file exceeds the 1 MiB text preview limit.")
    const parsed = info.safeParse(data)
    if (!parsed.success || parsed.data.path !== input.path || parsed.data.submodule_git_url)
      throw failure(400, "Choose a single readable text file. Folders and submodules cannot be connected.")
    const bytes = Buffer.from(parsed.data.content, "base64")
    if (
      bytes.length !== parsed.data.size ||
      createHash("sha1")
        .update("blob " + bytes.length + "\0")
        .update(bytes)
        .digest("hex") !== parsed.data.sha
    )
      throw failure(409, "GitHub returned bytes that do not match the selected file’s Git blob.")
    if (bytes.includes(0)) throw failure(400, "Choose a UTF-8 source file to preview its contents.")
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      throw failure(400, "Choose a UTF-8 source file to preview its contents.")
    }
    return { blob: parsed.data.sha, size: bytes.length, text }
  }
  const rows = () =>
    Storage.read<Stored[]>(key()).catch((error: unknown) => {
      if (Storage.NotFoundError.isInstance(error)) return []
      throw error
    })
  export const list = async () => (await rows()).map((row) => row.source)
  async function selected(selection: string) {
    const row = (await rows()).find((v) => v.source.selection === selection)
    if (!row) throw failure(404, "This GitHub file is disconnected from this project.")
    return row
  }
  async function unchanged(access: Access) {
    if (access.revision && (await GitHubApp.credentialRevision().catch(() => undefined)) !== access.revision)
      throw failure(403, "The GitHub App connection changed. Reopen the source.")
  }
  async function confirm(
    input: GitHubSelection,
    repositoryID: number,
    revision: string,
    access: Access,
    signal: AbortSignal,
  ) {
    const [current, confirmed] = await Promise.all([repo(input, access, signal), commit(input, access, signal)])
    if (current.id !== repositoryID) throw failure(403, "GitHub could not revalidate the original repository.")
    if (confirmed !== revision)
      throw failure(409, "The GitHub revision changed during this request. Refresh the file and try again.")
    await unchanged(access)
    return current
  }
  async function observe(input: GitHubSelection, selection: string, signal: AbortSignal, prior?: GitHubFile) {
    const access = await auth(input, signal)
    const remote = await repo(input, access, signal)
    if (
      prior &&
      (prior.repositoryID !== remote.id ||
        prior.identity?.installationID !== access.identity?.installationID ||
        prior.identity?.appID !== access.identity?.appID)
    )
      throw failure(403, "The repository or GitHub installation changed. Disconnect and select the file again.")
    const revision = await commit(input, access, signal)
    const result = await file(input, revision, access, signal)
    const current = await confirm(input, remote.id, revision, access, signal)
    return GitHubFile.parse({
      ...input,
      selection,
      repositoryID: remote.id,
      visibility: current.visibility,
      identity: access.identity,
      commit: revision,
      blob: result.blob,
      size: result.size,
      checked: Date.now(),
      url: "https://github.com/" + remote.full_name + "/blob/" + revision + "/" + escaped(input.path),
    })
  }
  export async function add(input: GitHubSelection, signal: AbortSignal) {
    const selected = GitHubSelection.parse(input)
    const source = await observe(selected, randomUUID(), signal)
    const same = (row: Stored) =>
      row.source.repositoryID === source.repositoryID &&
      row.source.ref === source.ref &&
      row.source.path === source.path &&
      row.source.access === source.access
    const active = await Storage.upsert<Stored[]>(key(), (rows = []) => {
      const existing = rows.find(same)
      if (existing) {
        if (
          existing.source.identity?.appID !== source.identity?.appID ||
          existing.source.identity?.installationID !== source.identity?.installationID
        )
          throw failure(
            409,
            "This source was connected with a different GitHub App. Disconnect it before selecting it again.",
          )
        return rows
      }
      return [...rows, { source, editions: { [source.commit]: source.blob } }]
    })
    return active.find(same)!.source
  }
  export async function remove(selection: string) {
    await Storage.upsert<Stored[]>(key(), (rows = []) => rows.filter((v) => v.source.selection !== selection))
  }
  export async function refresh(selection: string, signal: AbortSignal) {
    const previous = await selected(selection)
    const next = await observe(previous.source, selection, signal, previous.source)
    const saved = await Storage.upsert<Stored[]>(key(), (rows = []) => {
      const item = rows.find((v) => v.source.selection === selection)
      if (!item) throw failure(404, "This GitHub file was disconnected during refresh.")
      if (item.source.commit !== previous.source.commit)
        throw failure(409, "The project source changed during refresh. Retry to see its current revision.")
      item.source = next
      item.editions[next.commit] = next.blob
      return rows
    })
    return saved.find((v) => v.source.selection === selection)!.source
  }
  export async function read(selection: string, revision: string, signal: AbortSignal) {
    const row = await selected(selection)
    const expected = row.editions[GitSHA.parse(revision)]
    if (!expected) throw failure(404, "This revision has never been selected for this project source.")
    const access = await auth(row.source, signal)
    const remote = await repo(row.source, access, signal)
    if (
      remote.id !== row.source.repositoryID ||
      row.source.identity?.installationID !== access.identity?.installationID ||
      row.source.identity?.appID !== access.identity?.appID
    )
      throw failure(403, "The repository or installation differs from the project grant.")
    const result = await file(row.source, revision, access, signal)
    if (result.blob !== expected) throw failure(409, "This Git blob differs from the saved project revision.")
    // Revocation wins even when it happens during the contents transfer. Source text is never cached locally.
    const current = await confirm({ ...row.source, ref: revision }, remote.id, revision, access, signal)
    await selected(selection)
    const source = {
      ...row.source,
      visibility: current.visibility,
      checked: Date.now(),
      commit: revision,
      blob: result.blob,
      size: result.size,
      url: "https://github.com/" + remote.full_name + "/blob/" + revision + "/" + escaped(row.source.path),
    }
    return { source, text: result.text }
  }
}
