import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { z } from "zod"
import { Global } from "@/global"
import { privateText, escapeHTML as html } from "./public-text"
import { MessageV2 } from "@/session/message-v2"
import { Identifier } from "@/id/id"
import { Storage } from "@/storage/storage"
import { ResultShare } from "@/artifact/result-share"

export namespace SessionReview {
  export class Invalid extends Error {}
  const text = (max: number) => z.string().trim().min(1).max(max)
  export const Selection = z
    .object({
      title: text(160),
      version: z.number().int().nonnegative(),
      parts: z
        .array(z.object({ messageID: Identifier.schema("message"), partID: Identifier.schema("part") }))
        .min(1)
        .max(32),
    })
    .strict()
  export const Invite = z
    .object({ name: text(80), role: z.enum(["view", "comment"]), days: z.number().int().min(1).max(30) })
    .strict()
  const Excerpt = z.object({ speaker: z.enum(["user", "assistant"]), text: z.string() })
  const Comment = z.object({
    id: z.string(),
    author: z.string(),
    participantID: z.string(),
    text: z.string(),
    version: z.number(),
    created: z.number(),
  })
  export const Room = z
    .object({
      title: z.string(),
      version: z.number(),
      excerpts: Excerpt.array(),
      people: z.array(z.object({ id: z.string(), name: z.string(), role: Invite.shape.role, expires: z.number() })),
      comments: Comment.array(),
    })
    .meta({ ref: "SessionReviewRoom" })
  const directory = path.join(Global.Path.data, "session-reviews"),
    file = path.join(directory, "reviews.sqlite")
  const hash = (s: string) => createHash("sha256").update(s).digest("hex")
  const tokenID = (token: string) => (/^[a-zA-Z0-9_-]{43}$/.test(token) ? hash(token) : "")
  type Row = { id: string; title: string; version: number; excerpts: string }
  function store<T>(operation: (db: Database) => T) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const db = new Database(file, { create: true })
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL, title TEXT NOT NULL, version INTEGER NOT NULL, excerpts TEXT NOT NULL, UNIQUE(project,session));
      CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE, token TEXT NOT NULL UNIQUE,name TEXT NOT NULL,role TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS review_people_room ON people(room);
      CREATE TABLE IF NOT EXISTS comments(id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE, author TEXT NOT NULL, participant TEXT NOT NULL, nonce TEXT NOT NULL, text TEXT NOT NULL, version INTEGER NOT NULL, created INTEGER NOT NULL,UNIQUE(room,participant,nonce));
      CREATE INDEX IF NOT EXISTS review_comments_room ON comments(room,created);`)
      return operation(db)
    } finally {
      db.close()
    }
  }
  function suitable(s: string) {
    if (privateText(s)) throw new Invalid("Remove credentials and private paths before sharing.")
  }
  function find(db: Database, project: string, session: string) {
    return db
      .query<Row, [string, string]>("SELECT id,title,version,excerpts FROM rooms WHERE project=? AND session=?")
      .get(project, session)
  }
  function comments(db: Database, room: string) {
    return db
      .query<z.infer<typeof Comment>, [string]>(
        "SELECT id,author,participant AS participantID,text,version,created FROM comments WHERE room=? ORDER BY created,rowid",
      )
      .all(room)
  }
  function owner(db: Database, room: Row): z.infer<typeof Room> {
    return {
      title: room.title,
      version: room.version,
      excerpts: JSON.parse(room.excerpts),
      comments: comments(db, room.id),
      people: db
        .query<z.infer<typeof Room>["people"][number], [string, number]>(
          "SELECT id,name,role,expires FROM people WHERE room=? AND expires>? ORDER BY expires",
        )
        .all(room.id, Date.now()),
    }
  }
  export function get(project: string, session: string) {
    return store((db) => {
      const room = find(db, project, session)
      return room ? owner(db, room) : null
    })
  }
  export async function update(project: string, session: string, input: z.infer<typeof Selection>) {
    suitable(input.title)
    const excerpts: z.infer<typeof Excerpt>[] = []
    let bytes = 0
    const used = new Set<string>()
    for (const ref of input.parts) {
      if (used.has(ref.partID)) throw new Invalid("Choose each excerpt once.")
      used.add(ref.partID)
      const message = await MessageV2.get({ sessionID: session, messageID: ref.messageID })
      const p = message.parts.find((p) => p.id === ref.partID)
      if (
        message.info.sessionID !== session ||
        p?.type !== "text" ||
        p.synthetic ||
        p.ignored ||
        p.sessionID !== session ||
        p.messageID !== message.info.id ||
        !p.text.trim()
      )
        throw new Invalid("Choose visible conversation text from this session.")
      suitable(p.text)
      bytes += Buffer.byteLength(p.text)
      if (bytes > 64000) throw new Invalid("Choose up to 64 KB of excerpts.")
      excerpts.push({ speaker: message.info.role, text: p.text })
    }
    return store((db) =>
      db
        .transaction(() => {
          const current = find(db, project, session)
          if (input.version !== (current?.version ?? 0))
            throw new Invalid("The shared selection changed. Refresh it before editing.")
          db.query(
            `INSERT INTO rooms VALUES (?,?,?,?,1,?) ON CONFLICT(project,session) DO UPDATE SET title=excluded.title,version=rooms.version+1,excerpts=excluded.excerpts`,
          ).run(crypto.randomUUID(), project, session, input.title, JSON.stringify(excerpts))
          return owner(db, find(db, project, session)!)
        })
        .immediate(),
    )
  }
  export function invite(project: string, session: string, input: z.infer<typeof Invite>, base: string, basePath = "") {
    suitable(input.name)
    const token = randomBytes(32).toString("base64url"),
      url = ResultShare.origin(base) + basePath + "/shared/reviews/" + token,
      id = crypto.randomUUID()
    return store((db) =>
      db
        .transaction(() => {
          const room = find(db, project, session)
          if (!room) throw new Invalid("Save the review selection first.")
          db.query("DELETE FROM people WHERE room=? AND expires<=?").run(room.id, Date.now())
          if (
            db.query<{ count: number }, [string]>("SELECT count(*) AS count FROM people WHERE room=?").get(room.id)!
              .count >= 32
          )
            throw new Invalid("Revoke an existing invitation before adding another.")
          const expires = Date.now() + input.days * 86400000
          db.query("INSERT INTO people VALUES (?,?,?,?,?,?)").run(
            id,
            room.id,
            hash(token),
            input.name,
            input.role,
            expires,
          )
          return { id, url, expires }
        })
        .immediate(),
    )
  }
  export function revoke(project: string, session: string, id: string) {
    return store(
      (db) =>
        db
          .query("DELETE FROM people WHERE id=? AND room IN (SELECT id FROM rooms WHERE project=? AND session=?)")
          .run(id, project, session).changes > 0,
    )
  }
  export async function remove(project: string, session: string) {
    if (await Bun.file(file).exists())
      store((db) => db.query("DELETE FROM rooms WHERE project=? AND session=?").run(project, session))
  }
  const headers = {
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  }
  function member(db: Database, key: string) {
    return db
      .query<Row & { name: string; person: string; role: "view" | "comment" }, [string, number]>(
        "SELECT r.id,r.title,r.version,r.excerpts,p.name,p.id AS person,p.role FROM rooms r JOIN people p ON p.room=r.id WHERE p.token=? AND p.expires>?",
      )
      .get(key, Date.now())
  }
  async function available(key: string) {
    if (!key || !(await Bun.file(file).exists())) return false
    const owner = store((db) =>
      db
        .query<{ project: string; session: string }, [string, number]>(
          "SELECT r.project,r.session FROM rooms r JOIN people p ON p.room=r.id WHERE p.token=? AND p.expires>?",
        )
        .get(key, Date.now()),
    )
    return !!owner && !!(await Storage.read(["session", owner.project, owner.session]).catch(() => undefined))
  }
  const missing = () => new Response("This review invitation is unavailable.", { status: 404, headers })
  export async function page(token: string, basePath = "") {
    const key = tokenID(token)
    if (!(await available(key))) return missing()
    return store((db) => {
      const row = member(db, key)
      if (!row) return missing()
      const excerpts: z.infer<typeof Excerpt>[] = JSON.parse(row.excerpts)
      const body = excerpts
        .map(
          (e) =>
            "<article><h3>" +
            (e.speaker === "user" ? "Researcher" : "OpenScience") +
            "</h3><p>" +
            html(e.text) +
            "</p></article>",
        )
        .join("")
      const notes = comments(db, row.id)
        .map(
          (c) =>
            "<li><strong>" + html(c.author) + "</strong> · revision " + c.version + "<p>" + html(c.text) + "</p></li>",
        )
        .join("")
      const form =
        row.role === "comment"
          ? '<form method="post" action="' +
            basePath +
            "/shared/reviews/" +
            token +
            '/comments"><input type="hidden" name="version" value="' +
            row.version +
            '"><input type="hidden" name="nonce" value="' +
            crypto.randomUUID() +
            '"><label>Comment as ' +
            html(row.name) +
            '<textarea name="text" required maxlength="2000" rows="3"></textarea></label><button>Post comment</button></form>'
          : ""
      return new Response(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
          html(row.title) +
          "</title><style>body{font:16px/1.55 system-ui;color:#242624;margin:0;background:#faf9f7}main{max-width:45rem;margin:auto;padding:clamp(1rem,5vw,3.5rem)}p,h1{white-space:pre-wrap;overflow-wrap:anywhere}article,li,form{padding:1rem 0;border-top:1px solid #ccc}h3,p{margin:.3rem 0}ul{list-style:none;padding:0}textarea{display:block;box-sizing:border-box;width:100%;font:inherit;margin:.4rem 0}button{font:inherit;padding:.4rem .8rem}</style><main><header>OpenScience · Session review · Revision " +
          row.version +
          "</header><h1>" +
          html(row.title) +
          "</h1>" +
          body +
          "<h2>Comments</h2><ul>" +
          notes +
          "</ul>" +
          form +
          "</main></html>",
        { headers: { ...headers, "content-type": "text/html; charset=utf-8" } },
      )
    })
  }
  export async function comment(token: string, req: Request, basePath = "") {
    const key = tokenID(token)
    if (!(await available(key))) return missing()
    const origin = req.headers.get("origin")
    // A no-referrer form may have an opaque Origin. Browsers still identify a navigation from this same origin.
    const sameOriginForm = origin === "null" && req.headers.get("sec-fetch-site") === "same-origin"
    if (
      origin &&
      !sameOriginForm &&
      origin !== new URL(req.url).origin &&
      origin !== process.env.OPENSCIENCE_RESULT_SHARE_ORIGIN
    )
      return new Response("Invalid origin.", { status: 403, headers })
    if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded"))
      return new Response("Use the review form.", { status: 415, headers })
    const reader = req.body?.getReader()
    if (!reader) return new Response("A comment is required.", { status: 400, headers })
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > 24576) {
        await reader.cancel()
        return new Response("Comment is too long.", { status: 413, headers })
      }
      chunks.push(part.value)
    }
    const form = new URLSearchParams(Buffer.concat(chunks).toString()),
      parsed = text(2000).safeParse(form.get("text")),
      version = Number(form.get("version")),
      nonce = z.string().uuid().safeParse(form.get("nonce"))
    if (!nonce.success) return new Response("Reopen the review form.", { status: 400, headers })
    if (!parsed.success) return new Response("Use 1–2000 characters.", { status: 400, headers })
    try {
      suitable(parsed.data)
    } catch {
      return new Response("Remove private paths or credentials before commenting.", { status: 400, headers })
    }
    return store((db) =>
      db
        .transaction(() => {
          const room = member(db, key)
          if (!room) return missing()
          if (room.role !== "comment") return new Response("This invitation is view-only.", { status: 403, headers })
          if (room.version !== version)
            return new Response("The review changed. Reopen it before posting.", { status: 409, headers })
          if (
            db.query<{ count: number }, [string]>("SELECT count(*) AS count FROM comments WHERE room=?").get(room.id)!
              .count >= 500
          )
            return new Response("This review has reached its comment limit.", { status: 409, headers })
          db.query("INSERT OR IGNORE INTO comments VALUES (?,?,?,?,?,?,?,?)").run(
            crypto.randomUUID(),
            room.id,
            room.name,
            room.person,
            nonce.data,
            parsed.data,
            room.version,
            Date.now(),
          )
          return new Response(null, {
            status: 303,
            headers: { ...headers, location: basePath + "/shared/reviews/" + token },
          })
        })
        .immediate(),
    )
  }
}
