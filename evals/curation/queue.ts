import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"

type Candidate = {
  id: string
  grant: string
  request: string
  context: string
  outcome: string
  concerns: string[]
}
type Decision = "pending" | "approved" | "excluded" | "needs_changes" | "withdrawn"
type Row = { id: string; grant_id: string; content: string | null; decision: Decision; reason: string }
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const normalize = (text: string) => text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()

function text(value: unknown, label: string, max = 32_000) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid " + label)
  return value.trim()
}

function id(value: unknown) {
  const valueID = text(value, "opaque ID", 100)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(valueID))
    throw new Error("Use an opaque ID with letters, digits, dots, underscores or hyphens.")
  return valueID
}

function candidate(value: unknown): Candidate {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected one candidate object.")
  const data = value as Record<string, unknown>
  if (data.permission !== "evaluation_reuse") throw new Error("An explicit evaluation_reuse grant is required.")
  if (!Array.isArray(data.concerns) || data.concerns.length > 25) throw new Error("List any redaction concerns.")
  if (typeof data.context !== "string" || data.context.length > 64_000) throw new Error("Invalid approved context.")
  return {
    id: id(data.id),
    grant: id(data.grant),
    request: text(data.request, "task"),
    context: data.context.trim(),
    outcome: text(data.outcome, "original outcome"),
    concerns: data.concerns.map((v) => text(v, "redaction concern", 500)),
  }
}

function cluster(value: Candidate) {
  return hash(JSON.stringify([value.request.replace(/\r\n/g, "\n"), value.context.replace(/\r\n/g, "\n")]))
}

export class CurationQueue {
  private db: Database
  constructor(file: string) {
    this.db = new Database(file, { create: true, strict: true })
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS candidates (
        id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, content TEXT,
        decision TEXT NOT NULL, reason TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS withdrawn (id TEXT NOT NULL, grant_id TEXT NOT NULL, PRIMARY KEY(id, grant_id));
    `)
  }

  close() {
    this.db.close()
  }

  add(input: unknown) {
    const item = candidate(input)
    const content = JSON.stringify(item)
    this.db
      .transaction(() => {
        if (this.db.query("SELECT 1 FROM withdrawn WHERE id=? AND grant_id=?").get(item.id, item.grant))
          throw new Error("This grant was withdrawn. A fresh evaluation grant is required.")
        const old = this.get(item.id)
        if (old?.content === content) return
        if (old && old.grant_id !== item.grant)
          this.db.query("INSERT OR IGNORE INTO withdrawn VALUES (?,?)").run(item.id, old.grant_id)
        this.db
          .query(
            `INSERT INTO candidates (id,grant_id,content,decision,reason) VALUES (?,?,?,'pending','')
        ON CONFLICT(id) DO UPDATE SET grant_id=excluded.grant_id, content=excluded.content, decision='pending', reason=''`,
          )
          .run(item.id, item.grant, content)
      })
      .immediate()
  }

  private get(key: string) {
    return this.db.query<Row, [string]>("SELECT * FROM candidates WHERE id=?").get(id(key))
  }

  list() {
    const rows = this.db.query<Row, []>("SELECT * FROM candidates ORDER BY id").all()
    const groups = new Map<string, string[]>()
    const records = rows.map((row) => {
      const item: Candidate | null = row.content ? JSON.parse(row.content) : null
      const group = item ? cluster(item) : null
      const near = item ? hash(JSON.stringify([normalize(item.request), normalize(item.context)])) : null
      if (near) groups.set(near, [...(groups.get(near) ?? []), row.id])
      return {
        id: row.id,
        permission: item ? "evaluation_reuse" : "withdrawn",
        grant: row.grant_id,
        decision: row.decision,
        reason: row.reason,
        revision: row.content ? hash(row.content) : null,
        item,
        group,
        near,
      }
    })
    return records.map((row) => ({
      ...row,
      duplicates: row.near ? groups.get(row.near)!.filter((id) => id !== row.id) : [],
    }))
  }

  decide(key: string, revision: string, decision: string, reason: string, checked: boolean) {
    if (decision !== "approved" && decision !== "excluded" && decision !== "needs_changes")
      throw new Error("Unknown review decision.")
    if (decision === "approved" && !checked)
      throw new Error("Approve only after checking the reuse grant and redaction of the task, context and outcome.")
    const note = text(reason, "decision reason", 2_000)
    this.db
      .transaction(() => {
        const row = this.get(key)
        if (!row?.content) throw new Error("No eligible candidate with that ID.")
        if (decision === "approved" && (JSON.parse(row.content) as Candidate).concerns.length)
          throw new Error("Resolve the listed redaction concerns before approval.")
        if (hash(row.content) !== revision) throw new Error("This candidate changed. Review its current revision.")
        this.db.query("UPDATE candidates SET decision=?, reason=? WHERE id=?").run(decision, note, row.id)
      })
      .immediate()
  }

  withdraw(key: string, grant: string) {
    this.db
      .transaction(() => {
        const row = this.get(key)
        if (!row || id(grant) !== row.grant_id) throw new Error("No matching source grant.")
        this.db.query("INSERT OR IGNORE INTO withdrawn VALUES (?,?)").run(row.id, row.grant_id)
        this.db.query("UPDATE candidates SET content=NULL, decision='withdrawn', reason='' WHERE id=?").run(row.id)
      })
      .immediate()
  }

  dataset() {
    const groups = new Map<
      string,
      { request: string; context: string; observations: { source: string; outcome: string; revision: string }[] }
    >()
    for (const row of this.list()) {
      if (row.decision !== "approved" || !row.item || !row.group || !row.revision) continue
      const group = groups.get(row.group) ?? { request: row.item.request, context: row.item.context, observations: [] }
      group.observations.push({ source: row.id, outcome: row.item.outcome, revision: row.revision })
      groups.set(row.group, group)
    }
    const tasks = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([id, group]) => ({ id, ...group }))
    return { schema: 1, version: hash(JSON.stringify(tasks)), tasks }
  }
}
