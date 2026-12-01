import { Database } from "bun:sqlite"
import path from "node:path"
import { mkdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { z } from "zod"
import { Global } from "@/global"

export namespace ResearchLedger {
  const id = z.string().trim().min(1).max(256)
  export const Target = z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("measurements") }).strict(),
      z
        .object({
          kind: z.literal("model"),
          provider: id,
          model: id,
          credential: z.enum(["managed", "byok"]),
          outputTokens: z.number().int().min(16).max(4096),
        })
        .strict(),
    ])
    .meta({ ref: "ResearchRoute" })
  export const Grant = z
    .object({
      artifactID: z.string().startsWith("art_").max(128),
      versionID: z.string().startsWith("ver_").max(128),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .strict()
    .meta({ ref: "ResearchSourceGrant" })
  export const Amount = z.number().int().min(0).max(100_000_000)
  export const Plan = z
    .object({
      requestID: z.string().uuid(),
      instruction: z.string().trim().min(1).max(4000),
      sources: Grant.array()
        .min(1)
        .max(6)
        .refine((s) => new Set(s.map((v) => v.versionID)).size === s.length, "Choose each version once"),
      route: Target,
      runtimeSeconds: z.number().int().min(5).max(900),
      allowanceMicrousd: Amount,
    })
    .strict()
    .refine(
      (p) => (p.route.kind === "measurements" ? p.allowanceMicrousd === 0 : p.allowanceMicrousd > 0),
      "Set a positive model allowance or zero for local measurements",
    )
    .meta({ ref: "ResearchTaskPlan" })
  export type Plan = z.infer<typeof Plan>
  export const Receipt = z
    .object({
      attempt: z.number().int().positive(),
      status: z.enum(["succeeded", "failed", "cancelled", "interrupted"]),
      funding: z.enum(["local", "managed", "byok"]),
      evidence: z.enum(["measured-zero", "provider-reported", "estimated", "unknown"]),
      observedMicrousd: z.number().int().nonnegative().nullable(),
      heldMicrousd: z.number().int().nonnegative(),
      inputTokens: z.number().int().nonnegative().nullable(),
      outputTokens: z.number().int().nonnegative().nullable(),
      callID: z.string().optional(),
    })
    .meta({ ref: "ResearchAttemptReceipt" })
  export type Receipt = z.infer<typeof Receipt>
  export const State = z.enum(["queued", "running", "succeeded", "failed", "cancelled", "interrupted"])
  export const Task = z
    .object({
      id: z.string(),
      plan: Plan,
      state: State,
      attempt: z.number(),
      createdAt: z.number(),
      updatedAt: z.number(),
      result: z.string().nullable(),
      reason: z.string().nullable(),
      receipts: Receipt.array(),
    })
    .meta({ ref: "ResearchTask" })
  export const ScheduleInput = z
    .object({
      plan: Plan,
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      timezone: z
        .string()
        .max(80)
        .refine((zone) => {
          try {
            new Intl.DateTimeFormat("en", { timeZone: zone })
            return true
          } catch {
            return false
          }
        }, "Choose an IANA time zone"),
      weekdays: z
        .array(z.number().int().min(1).max(7))
        .min(1)
        .max(7)
        .refine((v) => new Set(v).size === v.length),
      enabled: z.boolean(),
    })
    .strict()
    .meta({ ref: "ResearchScheduleInput" })
  export type ScheduleInput = z.infer<typeof ScheduleInput>
  export const Schedule = z
    .object({
      id: z.string(),
      revision: z.number(),
      config: ScheduleInput,
      occurrences: z.array(
        z.object({
          localTime: z.string(),
          taskID: z.string().nullable(),
          reason: z.string().nullable(),
          changed: z.boolean().nullable(),
        }),
      ),
    })
    .meta({ ref: "ResearchSchedule" })
  type ScheduleRow = {
    id: string
    project: string
    directory: string
    binding: string
    revision: number
    config: string
    cursor: number
  }
  export class Conflict extends Error {}
  type Row = {
    id: string
    project: string
    directory: string
    binding: string
    plan: string
    state: z.infer<typeof State>
    attempt: number
    created: number
    updated: number
    deadline: number
    worker: string | null
    result: string | null
    reason: string | null
  }

  const directory = path.join(Global.Path.data, "research-worker")
  const file = path.join(directory, "tasks.sqlite")
  export function exists() {
    return Bun.file(file).exists()
  }
  function connection<T>(fn: (db: Database) => T) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const db = new Database(file, { create: true })
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS research_budgets(project TEXT PRIMARY KEY, limit_usd INTEGER NOT NULL CHECK(limit_usd>=0));
      CREATE TABLE IF NOT EXISTS research_tasks(id TEXT PRIMARY KEY, project TEXT NOT NULL, directory TEXT NOT NULL, binding TEXT NOT NULL, request TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, deadline INTEGER NOT NULL, worker TEXT, result TEXT, reason TEXT, UNIQUE(project,request));
      CREATE INDEX IF NOT EXISTS research_ready ON research_tasks(state,created);
      CREATE TABLE IF NOT EXISTS research_attempts(task TEXT NOT NULL REFERENCES research_tasks(id), attempt INTEGER NOT NULL, reserved INTEGER NOT NULL, receipt TEXT, PRIMARY KEY(task,attempt));
      CREATE TABLE IF NOT EXISTS research_claims(task TEXT NOT NULL,attempt INTEGER NOT NULL,worker TEXT NOT NULL,PRIMARY KEY(task,attempt),FOREIGN KEY(task,attempt) REFERENCES research_attempts(task,attempt));
      CREATE TABLE IF NOT EXISTS research_schedules(id TEXT PRIMARY KEY,project TEXT NOT NULL,directory TEXT NOT NULL,binding TEXT NOT NULL,revision INTEGER NOT NULL,config TEXT NOT NULL,cursor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS research_occurrences(schedule TEXT NOT NULL REFERENCES research_schedules(id), local_time TEXT NOT NULL, revision INTEGER NOT NULL,task TEXT REFERENCES research_tasks(id), reason TEXT, digest TEXT, changed INTEGER,PRIMARY KEY(schedule,local_time));`)
      return fn(db)
    } finally {
      db.close()
    }
  }
  function balance(db: Database, project: string) {
    return db
      .query<{ limitMicrousd: number; committedMicrousd: number }, [string, string]>(
        `
      SELECT COALESCE((SELECT limit_usd FROM research_budgets WHERE project=?),0) AS limitMicrousd,
      COALESCE((SELECT SUM(a.reserved) FROM research_attempts a JOIN research_tasks t ON a.task=t.id WHERE t.project=?),0) AS committedMicrousd`,
      )
      .get(project, project)!
  }
  export function budget(project: string, limit?: number) {
    return connection((db) =>
      db
        .transaction(() => {
          if (limit !== undefined) {
            Amount.parse(limit)
            if (limit < balance(db, project).committedMicrousd)
              throw new Conflict("The new limit is below existing spending and reservations.")
            db.query(
              "INSERT INTO research_budgets VALUES (?,?) ON CONFLICT(project) DO UPDATE SET limit_usd=excluded.limit_usd",
            ).run(project, limit)
          }
          return balance(db, project)
        })
        .immediate(),
    )
  }
  function reserve(db: Database, project: string, task: string, attempt: number, amount: number) {
    const budget = balance(db, project)
    if (budget.committedMicrousd + amount > budget.limitMicrousd)
      throw new Conflict("This task exceeds the remaining project allowance.")
    db.query("INSERT INTO research_attempts(task,attempt,reserved) VALUES (?,?,?)").run(task, attempt, amount)
  }
  function lookup(db: Database, project: string, id: string) {
    return db.query<Row, [string, string]>("SELECT * FROM research_tasks WHERE project=? AND id=?").get(project, id)
  }
  function detail(db: Database, row: Row): z.infer<typeof Task> {
    return {
      id: row.id,
      plan: JSON.parse(row.plan),
      state: row.state,
      attempt: row.attempt,
      createdAt: row.created,
      updatedAt: row.updated,
      result: row.result,
      reason: row.reason,
      receipts: db
        .query<{ receipt: string }, [string]>(
          "SELECT receipt FROM research_attempts WHERE task=? AND receipt IS NOT NULL ORDER BY attempt",
        )
        .all(row.id)
        .map((r) => JSON.parse(r.receipt)),
    }
  }
  export function get(project: string, id: string) {
    return connection((db) => {
      const row = lookup(db, project, id)
      return row ? detail(db, row) : undefined
    })
  }
  export function list(project: string) {
    return connection((db) =>
      db
        .query<Row, [string]>("SELECT * FROM research_tasks WHERE project=? ORDER BY created DESC LIMIT 100")
        .all(project)
        .map((row) => detail(db, row)),
    )
  }
  export function previous(project: string, plan: Plan) {
    return connection((db) => {
      const row = db
        .query<Row, [string, string]>("SELECT * FROM research_tasks WHERE project=? AND request=?")
        .get(project, plan.requestID)
      if (!row) return
      if (row.plan !== JSON.stringify(Plan.parse(plan)))
        throw new Conflict("The request ID already identifies a different task.")
      return detail(db, row)
    })
  }
  function admit(db: Database, project: string, directory: string, plan: Plan, binding: string) {
    const serialized = JSON.stringify(Plan.parse(plan))
    const existing = db
      .query<Row, [string, string]>("SELECT * FROM research_tasks WHERE project=? AND request=?")
      .get(project, plan.requestID)
    if (existing) {
      if (existing.plan !== serialized) throw new Conflict("The request ID already identifies a different task.")
      return detail(db, existing)
    }
    const id = crypto.randomUUID(),
      now = Date.now()
    db.query(
      "INSERT INTO research_tasks(id,project,directory,binding,request,plan,state,attempt,created,updated,deadline) VALUES (?,?,?,?,?,?,'queued',1,?,?,0)",
    ).run(id, project, directory, binding, plan.requestID, serialized, now, now)
    reserve(db, project, id, 1, plan.allowanceMicrousd)
    return detail(db, lookup(db, project, id)!)
  }
  export function submit(project: string, directory: string, plan: Plan, binding: string) {
    return connection((db) => db.transaction(() => admit(db, project, directory, plan, binding)).immediate())
  }
  function finish(
    db: Database,
    row: Row,
    status: Receipt["status"],
    receipt: Omit<Receipt, "attempt" | "status">,
    result: string | null,
    reason: string | null,
  ) {
    db.query("UPDATE research_attempts SET reserved=?,receipt=? WHERE task=? AND attempt=?").run(
      receipt.heldMicrousd,
      JSON.stringify({ ...receipt, attempt: row.attempt, status }),
      row.id,
      row.attempt,
    )
    db.query("UPDATE research_tasks SET state=?,result=?,reason=?,worker=NULL,updated=? WHERE id=?").run(
      status,
      result,
      reason,
      Date.now(),
      row.id,
    )
    if (status === "succeeded" && result !== null) {
      const occurrence = db
        .query<{ schedule: string; local_time: string; revision: number }, [string]>(
          "SELECT schedule,local_time,revision FROM research_occurrences WHERE task=?",
        )
        .get(row.id)
      if (occurrence) {
        const digest = createHash("sha256").update(result).digest("hex")
        const previous = db
          .query<{ digest: string }, [string, number, string]>(
            "SELECT digest FROM research_occurrences WHERE schedule=? AND revision=? AND local_time<? AND digest IS NOT NULL ORDER BY local_time DESC LIMIT 1",
          )
          .get(occurrence.schedule, occurrence.revision, occurrence.local_time)
        db.query("UPDATE research_occurrences SET digest=?,changed=? WHERE task=?").run(
          digest,
          previous ? Number(digest !== previous.digest) : null,
          row.id,
        )
        // Separate workers may complete two days out of order. The following recorded day must compare to its true predecessor.
        db.query(
          "UPDATE research_occurrences SET changed=(digest<>?) WHERE rowid=(SELECT rowid FROM research_occurrences WHERE schedule=? AND revision=? AND local_time>? AND digest IS NOT NULL ORDER BY local_time LIMIT 1)",
        ).run(digest, occurrence.schedule, occurrence.revision, occurrence.local_time)
      }
    }
  }
  export function gap(plan: Plan, started: boolean): Omit<Receipt, "attempt" | "status"> {
    const local = plan.route.kind === "measurements"
    return {
      funding: plan.route.kind === "model" ? plan.route.credential : "local",
      evidence: local || !started ? "measured-zero" : "unknown",
      observedMicrousd: local || !started ? 0 : null,
      heldMicrousd: started ? plan.allowanceMicrousd : 0,
      inputTokens: local || !started ? 0 : null,
      outputTokens: local || !started ? 0 : null,
    }
  }
  export function control(project: string, id: string, action: "cancel" | "resume", expectedAttempt: number) {
    return connection((db) =>
      db
        .transaction(() => {
          const row = lookup(db, project, id)
          if (!row) return
          if (row.attempt !== expectedAttempt) throw new Conflict("The task attempt changed. Refresh the task.")
          const plan = Plan.parse(JSON.parse(row.plan))
          if (action === "cancel" && ["queued", "running"].includes(row.state)) {
            finish(db, row, "cancelled", gap(plan, row.state === "running"), null, "Cancelled by an authorized client.")
          } else if (action === "resume" && ["failed", "interrupted", "cancelled"].includes(row.state)) {
            reserve(db, project, id, row.attempt + 1, plan.allowanceMicrousd)
            db.query(
              "UPDATE research_tasks SET attempt=attempt+1,state='queued',deadline=0,updated=?,reason=NULL WHERE id=?",
            ).run(Date.now(), id)
          } else if (!(action === "cancel" && row.state === "cancelled"))
            throw new Conflict("The current task state does not allow that action.")
          return detail(db, lookup(db, project, id)!)
        })
        .immediate(),
    )
  }
  function scheduleInfo(db: Database, row: ScheduleRow): z.infer<typeof Schedule> {
    const events = db
      .query<{ localTime: string; taskID: string | null; reason: string | null; changed: number | null }, [string]>(
        "SELECT local_time AS localTime,task AS taskID,reason,changed FROM research_occurrences WHERE schedule=? ORDER BY local_time DESC LIMIT 40",
      )
      .all(row.id)
    return {
      id: row.id,
      revision: row.revision,
      config: JSON.parse(row.config),
      occurrences: events.map((o) => ({ ...o, changed: o.changed === null ? null : Boolean(o.changed) })),
    }
  }
  export function schedules(project: string) {
    return connection((db) =>
      db
        .query<ScheduleRow, [string]>("SELECT * FROM research_schedules WHERE project=? ORDER BY id")
        .all(project)
        .map((row) => scheduleInfo(db, row)),
    )
  }
  export function saveSchedule(
    project: string,
    directory: string,
    id: string,
    expected: number,
    config: ScheduleInput,
    binding: string,
    now = Date.now(),
  ) {
    const serialized = JSON.stringify(ScheduleInput.parse(config))
    return connection((db) =>
      db
        .transaction(() => {
          const find = () =>
            db
              .query<ScheduleRow, [string, string]>("SELECT * FROM research_schedules WHERE project=? AND id=?")
              .get(project, id)
          const current = find()
          if (expected !== (current?.revision ?? 0))
            throw new Conflict("The schedule changed. Refresh it before editing.")
          if (!current && schedulesCount(db, project) >= 64)
            throw new Conflict("This project has reached its 64-schedule limit.")
          if (!current)
            db.query("INSERT INTO research_schedules VALUES (?,?,?,?,1,?,?)").run(
              id,
              project,
              directory,
              binding,
              serialized,
              Math.floor(now / 60000) * 60000,
            )
          else if (current.config !== serialized || current.binding !== binding)
            db.query(
              "UPDATE research_schedules SET config=?,binding=?,revision=revision+1,cursor=? WHERE id=? AND project=?",
            ).run(serialized, binding, Math.floor(now / 60000) * 60000, id, project)
          return scheduleInfo(db, find()!)
        })
        .immediate(),
    )
  }
  function schedulesCount(db: Database, project: string) {
    return db
      .query<{ count: number }, [string]>("SELECT count(*) AS count FROM research_schedules WHERE project=?")
      .get(project)!.count
  }
  export function due(now = Date.now()) {
    const minute = Math.floor(now / 60000) * 60000
    return connection((db) =>
      db
        .transaction(() => {
          for (const row of db
            .query<ScheduleRow, [number]>("SELECT * FROM research_schedules WHERE cursor<?")
            .all(minute)) {
            const cfg: ScheduleInput = JSON.parse(row.config)
            db.query("UPDATE research_schedules SET cursor=? WHERE id=?").run(minute, row.id)
            if (!cfg.enabled) continue
            const fmt = new Intl.DateTimeFormat("en-GB", {
              timeZone: cfg.timezone,
              weekday: "short",
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            })
            for (let time = minute; time > Math.max(row.cursor, minute - 86400000); time -= 60000) {
              const p = Object.fromEntries(fmt.formatToParts(time).map((x) => [x.type, x.value]))
              if (
                p.hour + ":" + p.minute !== cfg.time ||
                !cfg.weekdays.includes(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday) + 1)
              )
                continue
              const local = p.year + "-" + p.month + "-" + p.day + "T" + cfg.time
              const inserted = db
                .query("INSERT OR IGNORE INTO research_occurrences(schedule,local_time,revision) VALUES (?,?,?)")
                .run(row.id, local, row.revision)
              if (!inserted.changes) break
              try {
                const task = db.transaction(() =>
                  admit(db, row.project, row.directory, { ...cfg.plan, requestID: crypto.randomUUID() }, row.binding),
                )()
                db.query("UPDATE research_occurrences SET task=? WHERE schedule=? AND local_time=?").run(
                  task.id,
                  row.id,
                  local,
                )
              } catch (error) {
                if (!(error instanceof Conflict)) throw error
                db.query("UPDATE research_occurrences SET reason=? WHERE schedule=? AND local_time=?").run(
                  error.message,
                  row.id,
                  local,
                )
              }
              break
            }
          }
        })
        .immediate(),
    )
  }
  export function claim(now = Date.now()) {
    return connection((db) =>
      db
        .transaction(() => {
          const expired = db
            .query<Row, [number]>("SELECT * FROM research_tasks WHERE state='running' AND deadline<=?")
            .all(now)
          for (const row of expired)
            finish(
              db,
              row,
              "interrupted",
              gap(JSON.parse(row.plan), true),
              null,
              "The worker deadline expired. Review the attempt before resuming.",
            )
          const row = db
            .query<Row, []>("SELECT * FROM research_tasks WHERE state='queued' ORDER BY created,id LIMIT 1")
            .get()
          if (!row) return
          const plan = Plan.parse(JSON.parse(row.plan)),
            worker = crypto.randomUUID(),
            deadline = now + plan.runtimeSeconds * 1000
          db.query("UPDATE research_tasks SET state='running',worker=?,deadline=?,updated=? WHERE id=?").run(
            worker,
            deadline,
            now,
            row.id,
          )
          db.query("INSERT INTO research_claims VALUES (?,?,?)").run(row.id, row.attempt, worker)
          return {
            id: row.id,
            project: row.project,
            directory: row.directory,
            binding: row.binding,
            attempt: row.attempt,
            plan,
            worker,
            deadline,
          }
        })
        .immediate(),
    )
  }
  export type Claim = NonNullable<ReturnType<typeof claim>>
  export function owns(work: Claim) {
    return connection(
      (db) =>
        !!db
          .query("SELECT 1 FROM research_tasks WHERE id=? AND worker=? AND state='running'")
          .get(work.id, work.worker),
    )
  }
  export function settle(
    work: Claim,
    status: "failed" | "succeeded",
    receipt: Omit<Receipt, "attempt" | "status">,
    result: string | null,
    reason: string | null,
  ) {
    return connection((db) =>
      db
        .transaction(() => {
          const row = lookup(db, work.project, work.id)
          if (!row || row.worker !== work.worker || row.state !== "running") {
            // A cancelled request can still return provider evidence. It may update its own attempt's receipt but cannot publish a result or take ownership again.
            if (status === "succeeded" && receipt.funding !== "local" && receipt.evidence !== "measured-zero") {
              const old = db
                .query<{ receipt: string; reserved: number }, [string, number, string]>(
                  "SELECT a.receipt,a.reserved FROM research_attempts a JOIN research_claims c ON c.task=a.task AND c.attempt=a.attempt WHERE a.task=? AND a.attempt=? AND c.worker=? AND a.receipt IS NOT NULL",
                )
                .get(work.id, work.attempt, work.worker)
              if (old) {
                const original = Receipt.parse(JSON.parse(old.receipt))
                if (original.evidence === "unknown" && ["cancelled", "interrupted"].includes(original.status)) {
                  const amount = Math.max(old.reserved, receipt.heldMicrousd)
                  db.query("UPDATE research_attempts SET reserved=?,receipt=? WHERE task=? AND attempt=?").run(
                    amount,
                    JSON.stringify({
                      ...receipt,
                      status: original.status,
                      attempt: original.attempt,
                      heldMicrousd: amount,
                    }),
                    work.id,
                    work.attempt,
                  )
                }
              }
            }
            return false
          }
          if (Date.now() >= row.deadline)
            finish(db, row, "interrupted", receipt, null, "The task exceeded its execution deadline.")
          else finish(db, row, status, receipt, result, reason)
          return true
        })
        .immediate(),
    )
  }
}
