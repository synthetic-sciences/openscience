import { createHash, randomBytes } from "node:crypto"
import { z } from "zod"
import { ArtifactStore } from "./store"
import { OpenScience } from "@/openscience"

export namespace ResultShare {
  const Ref = z.object({ artifactID: z.string().startsWith("art_"), versionID: z.string().startsWith("ver_") })
  export const Input = z
    .object({
      versionID: Ref.shape.versionID,
      title: z.string().trim().min(1).max(160),
      answer: z.string().trim().min(1).max(64_000),
      methods: z.string().trim().max(12_000).default(""),
      citations: z.array(z.string().trim().min(1).max(1024)).max(50).default([]),
      figures: z
        .array(Ref.extend({ caption: z.string().trim().min(1).max(300) }))
        .max(5)
        .default([]),
    })
    .strict()
  export type Input = z.infer<typeof Input>
  type Fields = {
    version: number
    title: string
    answer: string
    methods: string
    citations: string[]
    captions: string[]
  }
  const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const maxFigure = 4 * 1024 * 1024
  const publicHeaders = {
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, nofollow",
    "content-security-policy":
      "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  }

  export class Invalid extends Error {}

  /** A public figure contains the image chunks only. Comments, EXIF and private ancillary metadata stay with the original. */
  function figure(bytes: Buffer) {
    if (!bytes.subarray(0, 8).equals(signature)) throw new Invalid("Choose a PNG figure.")
    const chunks: Uint8Array[] = [signature]
    let offset = 8
    let data = false
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset),
        type = bytes.toString("ascii", offset + 4, offset + 8),
        end = offset + 12 + length
      if (end > bytes.length || (offset === 8 && (type !== "IHDR" || length !== 13))) break
      if (type === "IDAT") data = true
      if (["IHDR", "PLTE", "tRNS", "IDAT", "IEND"].includes(type)) chunks.push(bytes.subarray(offset, end))
      if (type === "IEND" && length === 0 && data) return Buffer.concat(chunks)
      offset = end
    }
    throw new Invalid("The selected PNG is incomplete.")
  }

  function safe(text: string) {
    if (OpenScience.redactSecrets(text) !== text || /(?:^|[\s("'=])(?:~?\/(?:[^/\s]+\/)+|[a-z]:[\\/])/i.test(text))
      throw new Invalid("Remove private paths or credentials from the public text.")
  }

  export async function prepare(projectID: string, artifactID: string, input: Input) {
    const root = await ArtifactStore.get(projectID, artifactID)
    const version = root?.versions.find((v) => v.id === input.versionID)
    if (root?.state !== "active" || !version) throw new Invalid("Choose an active saved Result version.")
    const fields: Fields = {
      version: version.version,
      title: input.title,
      answer: input.answer,
      methods: input.methods,
      citations: input.citations,
      captions: input.figures.map((f) => f.caption),
    }
    for (const field of [fields.title, fields.answer, fields.methods, ...fields.citations, ...fields.captions])
      safe(field)
    const figures: Buffer[] = []
    let total = 0
    for (const ref of input.figures) {
      const item = await ArtifactStore.get(projectID, ref.artifactID)
      const info = item?.versions.find((v) => v.id === ref.versionID)
      if (
        item?.state !== "active" ||
        !info ||
        info.mimeType !== "image/png" ||
        info.size > maxFigure ||
        total + info.size > 8 * 1024 * 1024
      )
        throw new Invalid("Select active PNG versions up to 4 MiB each and 8 MiB total.")
      const blob = await ArtifactStore.read(projectID, ref.artifactID, ref.versionID)
      if (!blob) throw new Invalid("The selected figure is unavailable.")
      total += info.size
      figures.push(figure(Buffer.from(await blob.content.arrayBuffer())))
    }
    const fingerprint = digest(JSON.stringify([version.id, version.sha256, fields, figures.map(digest)]))
    return { fields, figures, fingerprint }
  }

  function escape(s: string) {
    return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!)
  }
  function page(fields: Fields, urls: string[]) {
    const citations = fields.citations
      .map((cite) => {
        const url = URL.canParse(cite) ? new URL(cite) : null
        return url?.protocol === "https:" && !url.username && !url.password
          ? '<li><a rel="noreferrer" href="' + escape(url.href) + '">' + escape(cite) + "</a></li>"
          : "<li>" + escape(cite) + "</li>"
      })
      .join("")
    return (
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
      escape(fields.title) +
      "</title><style>body{font:17px/1.6 system-ui,sans-serif;color:#222;background:#faf9f7;margin:0}main{max-width:48rem;margin:auto;padding:clamp(1rem,5vw,4rem)}header,figcaption{font-size:.875rem;color:#555}h1{font-size:clamp(1.8rem,5vw,2.8rem);line-height:1.14}p,li,figcaption,h1{white-space:pre-wrap;overflow-wrap:anywhere}img{max-width:100%;height:auto}figure{margin:2rem 0}a{color:#294c89}</style><main><header>OpenScience · Shared Result · Version " +
      fields.version +
      "</header><h1>" +
      escape(fields.title) +
      "</h1><p>" +
      escape(fields.answer) +
      "</p>" +
      fields.captions
        .map(
          (cap, i) =>
            '<figure><img src="' +
            escape(urls[i]) +
            '" alt="' +
            escape(cap) +
            '"><figcaption>' +
            escape(cap) +
            "</figcaption></figure>",
        )
        .join("") +
      (fields.methods ? "<h2>Methods</h2><p>" + escape(fields.methods) + "</p>" : "") +
      (citations ? "<h2>Sources</h2><ul>" + citations + "</ul>" : "") +
      "</main></html>"
    )
  }
  export function preview(snapshot: Awaited<ReturnType<typeof prepare>>) {
    return {
      fingerprint: snapshot.fingerprint,
      html: page(
        snapshot.fields,
        snapshot.figures.map((bytes) => "data:image/png;base64," + bytes.toString("base64")),
      ),
    }
  }

  export function origin(fallback: string) {
    const configured = process.env.OPENSCIENCE_RESULT_SHARE_ORIGIN
    const url = new URL(configured || fallback)
    if (
      url.username ||
      url.password ||
      (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
    )
      throw new Invalid("Configure a secure public share origin or a loopback preview.")
    return url.origin
  }

  export async function publish(
    projectID: string,
    artifactID: string,
    input: Input,
    fingerprint: string,
    base: string,
  ) {
    const snapshot = await prepare(projectID, artifactID, input)
    if (snapshot.fingerprint !== fingerprint)
      throw new Invalid("The preview changed. Review it again before creating a link.")
    const host = origin(base),
      token = randomBytes(32).toString("base64url"),
      id = crypto.randomUUID(),
      created = Date.now()
    await ArtifactStore.shares((db) =>
      db
        .transaction(() => {
          const owned = db.query(
            "SELECT 1 FROM artifacts a JOIN versions v ON a.id=v.artifact_id WHERE a.project_id=? AND a.id=? AND a.state='active' AND v.id=?",
          )
          if (
            ![...input.figures, { artifactID, versionID: input.versionID }].every((ref) =>
              owned.get(projectID, ref.artifactID, ref.versionID),
            )
          )
            throw new Invalid("A selected Result is no longer available.")
          db.query(
            "INSERT INTO result_shares (id,token_hash,artifact_id,version_id,public_fields,created_at) VALUES (?,?,?,?,?,?)",
          ).run(id, digest(token), artifactID, input.versionID, JSON.stringify(snapshot.fields), created)
          snapshot.figures.forEach((bytes, index) =>
            db.query("INSERT INTO result_share_figures VALUES (?,?,?)").run(id, index, bytes),
          )
        })
        .immediate(),
    )
    return { id, url: host + "/shared/results/" + token, versionID: input.versionID, createdAt: created }
  }

  export async function list(projectID: string, artifactID: string) {
    return (
      (await ArtifactStore.shares(
        (db) =>
          db
            .query<{ id: string; versionID: string; createdAt: number }, [string, string]>(
              "SELECT s.id,s.version_id AS versionID,s.created_at AS createdAt FROM result_shares s JOIN artifacts a ON a.id=s.artifact_id WHERE a.project_id=? AND a.id=? ORDER BY s.created_at DESC",
            )
            .all(projectID, artifactID),
        true,
      )) ?? []
    )
  }
  export async function revoke(projectID: string, artifactID: string, id: string) {
    return (
      (await ArtifactStore.shares(
        (db) =>
          db
            .query(
              "DELETE FROM result_shares WHERE id=? AND artifact_id IN (SELECT id FROM artifacts WHERE project_id=? AND id=?)",
            )
            .run(id, projectID, artifactID).changes > 0,
      )) ?? false
    )
  }
  export async function view(token: string, index?: string) {
    const missing = () => new Response("This shared Result is unavailable.", { status: 404, headers: publicHeaders })
    if (!/^[A-Za-z0-9_-]{43}$/.test(token) || (index !== undefined && !/^[0-4]$/.test(index))) return missing()
    const key = digest(token)
    const result = await ArtifactStore.shares((db) => {
      if (index !== undefined) {
        const asset = db
          .query<{ png: Uint8Array }, [string, number]>(
            "SELECT f.png FROM result_shares s JOIN result_share_figures f ON s.id=f.share_id WHERE s.token_hash=? AND f.position=?",
          )
          .get(key, Number(index))
        if (!asset) return
        return new Response(Buffer.from(asset.png), { headers: { ...publicHeaders, "content-type": "image/png" } })
      }
      const row = db
        .query<{ public_fields: string }, [string]>("SELECT public_fields FROM result_shares WHERE token_hash=?")
        .get(key)
      if (!row) return
      const fields: Fields = JSON.parse(row.public_fields)
      return new Response(
        page(
          fields,
          fields.captions.map((_, i) => "/shared/results/" + token + "/figures/" + i),
        ),
        { headers: { ...publicHeaders, "content-type": "text/html; charset=utf-8" } },
      )
    }, true)
    return result ?? missing()
  }
}
