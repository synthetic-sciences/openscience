import { HTTPException } from "hono/http-exception"
import z from "zod"
import { DriveID, DriveSource, DriveVersion } from "@synsci/util/drive-source"
import { Instance } from "@/project/instance"
import { Storage } from "@/storage/storage"
import { Network } from "@/settings/network"
import { resolveCredentialFields } from "@/server/routes/settings/credentials"

export namespace Drive {
  export class Failure extends HTTPException {
    constructor(status: 400 | 403 | 404 | 409 | 413 | 503, message: string) {
      super(status, { message, res: Response.json({ message }, { status, headers: { "Cache-Control": "no-store" } }) })
    }
  }

  const root = () => ["drive_source", Instance.project.id]
  const fileInfo = z.object({
    id: DriveID,
    name: z.string(),
    mimeType: z.string().regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i),
    version: DriveVersion,
    modifiedTime: z.string().optional(),
    trashed: z.boolean().optional(),
    capabilities: z.object({
      canDownload: z.boolean(),
      canEdit: z.boolean().optional(),
      canComment: z.boolean().optional(),
      canAccessViaGenAi: z.boolean().optional(),
    }),
  })
  const credential = () =>
    resolveCredentialFields("google-drive", { required: ["credential"] }).then((fields) => fields?.credential)

  export function fileID(ref: string) {
    if (DriveID.safeParse(ref).success) return ref
    const link = URL.canParse(ref) ? new URL(ref) : undefined
    if (
      !link ||
      link.protocol !== "https:" ||
      !["drive.google.com", "docs.google.com"].includes(link.hostname) ||
      link.port ||
      link.username ||
      link.password
    )
      throw new Failure(400, "Choose a Google Drive file URL or file ID.")
    const id =
      link.pathname.match(/\/d\/([A-Za-z0-9_-]+)(?:\/|$)/)?.[1] ??
      (link.pathname === "/open" ? link.searchParams.get("id") : undefined)
    if (!DriveID.safeParse(id).success)
      throw new Failure(400, "Choose an individual file. Folder and search links are unsupported.")
    return id!
  }

  async function connect(signal: AbortSignal) {
    const saved = await credential()
    if (!saved) throw new Failure(403, "Connect Google Drive in Customize → Credentials.")
    if (!saved.trim().startsWith("{")) return { token: saved, saved }
    const schema = z.object({
      type: z.literal("authorized_user"),
      client_id: z.string().min(1),
      client_secret: z.string().min(1),
      refresh_token: z.string().min(1),
    })
    const account = schema.safeParse(
      await Promise.resolve()
        .then(() => JSON.parse(saved))
        .catch(() => undefined),
    )
    if (!account.success)
      throw new Failure(403, "Reconnect Google Drive with an access token or authorized-user OAuth JSON.")
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: account.data.client_id,
      client_secret: account.data.client_secret,
      refresh_token: account.data.refresh_token,
    })
    const response = await Network.fetch(
      "https://oauth2.googleapis.com/token",
      { method: "POST", body, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) },
      { maxRedirects: 0 },
    )
    if (!response.ok) {
      await response.body?.cancel()
      throw new Failure(response.status >= 500 ? 503 : 403, "Google Drive authorization could not be refreshed.")
    }
    const auth = z.object({ access_token: z.string().min(1) }).safeParse(await response.json())
    if (!auth.success) throw new Failure(503, "Google returned an incomplete authorization response.")
    return { token: auth.data.access_token, saved }
  }
  function request(url: string, token: string, signal: AbortSignal) {
    return Network.fetch(
      url,
      { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
      { maxRedirects: 0 },
    ).then(async (response) => {
      if (response.ok) return response
      await response.body?.cancel()
      if (response.status === 401)
        throw new Failure(403, "Google Drive authorization expired. Reconnect in Credentials.")
      if (response.status === 403 || response.status === 404)
        throw new Failure(
          403,
          "Google Drive no longer grants access to this item. Check sharing with the connected account.",
        )
      throw new Failure(503, "Google Drive could not return this item (" + response.status + ").")
    })
  }
  async function metadata(id: string, token: string, signal: AbortSignal) {
    const url = new URL("https://www.googleapis.com/drive/v3/files/" + DriveID.parse(id))
    url.searchParams.set("supportsAllDrives", "true")
    url.searchParams.set(
      "fields",
      "id,name,mimeType,version,modifiedTime,trashed,capabilities(canDownload,canEdit,canComment,canAccessViaGenAi)",
    )
    const parsed = fileInfo.safeParse(await (await request(url.href, token, signal)).json())
    if (!parsed.success || parsed.data.id !== id)
      throw new Failure(503, "Google Drive returned incomplete file metadata.")
    const file = parsed.data
    if (file.trashed || !file.capabilities.canDownload || file.capabilities.canAccessViaGenAi === false)
      throw new Failure(403, "Google Drive does not permit this item to be read by OpenScience.")
    if (["application/vnd.google-apps.folder", "application/vnd.google-apps.shortcut"].includes(file.mimeType))
      throw new Failure(400, "Select the underlying file instead of a folder or shortcut.")
    return {
      id,
      title: file.name,
      mime: file.mimeType,
      version: file.version,
      modified: file.modifiedTime,
      url: "https://drive.google.com/open?id=" + id,
      upstreamAccess: file.capabilities.canEdit
        ? ("edit" as const)
        : file.capabilities.canComment
          ? ("comment" as const)
          : ("read" as const),
      checked: Date.now(),
    }
  }

  export async function list() {
    return Storage.read<DriveSource[]>(root()).catch((error) => {
      if (!Storage.NotFoundError.isInstance(error)) throw error
      return []
    })
  }
  const missing = () => new Failure(404, "This Drive item is disconnected from the project.")
  async function selected(selection: string) {
    const source = (await list()).find((item) => item.selection === selection)
    if (!source) throw missing()
    return source
  }
  async function unchanged(saved: string) {
    if ((await credential()) !== saved) throw new Failure(403, "The Drive connection changed. Open the item again.")
  }
  export async function add(ref: string, signal: AbortSignal) {
    const id = fileID(ref)
    const auth = await connect(signal)
    const file = await metadata(id, auth.token, signal)
    await unchanged(auth.saved)
    // File IDs are unique per project. Derive the storage selection from a
    // fresh UUID on each new grant so reconnecting cannot revive old links.
    const rows = await Storage.upsert<DriveSource[]>(root(), (items = []) =>
      items.some((item) => item.id === id) ? items : [...items, { ...file, selection: crypto.randomUUID() }],
    )
    return rows.find((item) => item.id === id)!
  }
  export async function remove(selection: string) {
    await Storage.upsert<DriveSource[]>(root(), (items = []) => items.filter((item) => item.selection !== selection))
  }
  export async function refresh(selection: string, signal: AbortSignal) {
    const record = await selected(selection)
    const auth = await connect(signal)
    const file = await metadata(record.id, auth.token, signal)
    await unchanged(auth.saved)
    const rows = await Storage.upsert<DriveSource[]>(root(), (items = []) => {
      const index = items.findIndex((item) => item.selection === selection)
      if (index < 0) throw missing()
      if (BigInt(items[index].version) <= BigInt(file.version)) items[index] = { ...file, selection }
      return items
    })
    return rows.find((item) => item.selection === selection)!
  }

  const native: Record<string, string> = {
    "application/vnd.google-apps.document": "text/plain",
    "application/vnd.google-apps.spreadsheet": "text/csv",
    "application/vnd.google-apps.presentation": "application/pdf",
    "application/vnd.google-apps.drawing": "image/png",
  }
  export async function read(selection: string, version: string, signal: AbortSignal) {
    const record = await selected(selection)
    const auth = await connect(signal)
    const before = await metadata(record.id, auth.token, signal)
    const assertVersion = (observed: string) => {
      if (observed !== version)
        throw new Failure(
          409,
          "The citation used Drive version " +
            version +
            ". The current version is " +
            observed +
            ". Refresh the project source to use it.",
        )
    }
    assertVersion(before.version)
    if (record.version !== version)
      throw new Failure(409, "Refresh the selected Drive source in Workspaces before reading this revision.")
    const exported = native[before.mime]
    if (!exported && before.mime.startsWith("application/vnd.google-apps."))
      throw new Failure(400, "This Google Workspace format cannot be exported.")
    const url =
      "https://www.googleapis.com/drive/v3/files/" +
      record.id +
      (exported ? "/export?mimeType=" + encodeURIComponent(exported) : "?alt=media&supportsAllDrives=true")
    const response = await request(url, auth.token, signal)
    const limit = 16 * 1024 * 1024
    const reader = response.body?.getReader()
    if (!reader) throw new Failure(503, "Drive returned an empty response body.")
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > limit)
          throw new Failure(413, "This file exceeds the 16 MiB Drive preview limit. Open the original in Drive.")
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    // Exports have no revision precondition. Recheck the upstream revision
    // and both grants after reading before disclosing any response bytes.
    const after = await metadata(record.id, auth.token, signal)
    assertVersion(after.version)
    await unchanged(auth.saved)
    await selected(selection)
    const bytes = Buffer.concat(chunks, size)
    return {
      source: { ...after, selection },
      mime: exported ?? before.mime,
      bytes,
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    }
  }
}
