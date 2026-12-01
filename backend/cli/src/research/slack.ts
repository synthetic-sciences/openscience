import { createHmac, timingSafeEqual, createHash } from "node:crypto"
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { z } from "zod"
import { Global } from "@/global"
import { Instance } from "@/project/instance"
import { Log } from "@/util/log"
import { OpenScience } from "@/openscience"
import { ResearchWorker } from "./worker"
import { ResearchLedger as Ledger } from "./ledger"

export namespace SlackResearch {
  const identifier = z.string().regex(/^[A-Z0-9]{2,40}$/),
    ts = z.string().regex(/^\d{1,16}\.\d{1,12}$/)
  const configSchema = z
    .object({
      app: identifier,
      team: identifier,
      channel: identifier,
      users: identifier.array().min(1).max(100),
      project: z.string().min(1).max(200),
      directory: z.string().refine(path.isAbsolute, "Use an absolute project directory."),
      plan: Ledger.Plan,
    })
    .strict()
  type Config = z.infer<typeof configSchema>
  function privateContent(text: string) {
    return OpenScience.redactSecrets(text) !== text || /(?:^|[\s("'=])(?:~?\/(?:[^/\s]+\/)+|[a-z]:[\\/])/i.test(text)
  }
  export function configured() {
    if (
      !ResearchWorker.enabled() ||
      !process.env.OPENSCIENCE_SLACK_SIGNING_SECRET ||
      !process.env.OPENSCIENCE_SLACK_BOT_TOKEN ||
      !process.env.OPENSCIENCE_SLACK_RESEARCH_CONFIG
    )
      return
    try {
      const config = configSchema.safeParse(JSON.parse(process.env.OPENSCIENCE_SLACK_RESEARCH_CONFIG))
      if (config.success && !privateContent(config.data.plan.instruction)) return config.data
    } catch {
      return
    }
  }
  const stamp = (c: Config) => createHash("sha256").update(JSON.stringify(c)).digest("hex")
  const dir = path.join(Global.Path.data, "slack-research")
  function store<T>(fn: (db: Database) => T) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const db = new Database(path.join(dir, "requests.sqlite"), { create: true })
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS slack_requests(id TEXT PRIMARY KEY, replay TEXT UNIQUE NOT NULL, project TEXT NOT NULL, policy TEXT NOT NULL, channel TEXT NOT NULL, thread TEXT NOT NULL, actor TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, task TEXT, notice TEXT NOT NULL, delivery TEXT NOT NULL, eligible INTEGER NOT NULL, detail TEXT);`)
      return fn(db)
    } finally {
      db.close()
    }
  }
  type Row = {
    id: string
    project: string
    policy: string
    channel: string
    thread: string
    actor: string
    created: number
    state: string
    task: string | null
    notice: "confirm" | "declined" | "result" | "blocked"
    delivery: string
    eligible: number
    detail: string | null
  }
  const payload = z.object({
    type: z.enum(["message_action", "block_actions"]),
    api_app_id: identifier.optional(),
    team: z.object({ id: identifier }),
    channel: z.object({ id: identifier }),
    user: z.object({ id: identifier }),
    trigger_id: z.string().max(512).optional(),
    callback_id: z.string().max(128).optional(),
    message: z.object({ ts, thread_ts: ts.optional() }).optional(),
    actions: z
      .array(z.object({ action_id: z.string().max(100), value: z.string().uuid() }))
      .max(1)
      .optional(),
  })
  async function bytes(req: Request) {
    const reader = req.body?.getReader()
    if (!reader) return
    let size = 0
    const chunks: Uint8Array[] = []
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > 96 * 1024) {
        await reader.cancel()
        return
      }
      chunks.push(part.value)
    }
    return Buffer.concat(chunks)
  }
  const ok = () => new Response(null, { status: 200, headers: { "cache-control": "no-store" } })
  export async function receive(req: Request, now = Date.now()) {
    const config = configured(),
      secret = process.env.OPENSCIENCE_SLACK_SIGNING_SECRET
    if (!config || !secret) return new Response("Shortcut unavailable.", { status: 404 })
    const date = req.headers.get("x-slack-request-timestamp") ?? "",
      signature = req.headers.get("x-slack-signature") ?? ""
    if (!/^\d{10}$/.test(date) || Math.abs(now / 1000 - Number(date)) > 300 || !/^v0=[a-f\d]{64}$/.test(signature))
      return new Response("Invalid signature.", { status: 401 })
    if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded"))
      return new Response("Expected signed form data.", { status: 415 })
    const body = await bytes(req)
    if (!body) return new Response("Oversized or empty form.", { status: 413 })
    const expected =
      "v0=" +
      createHmac("sha256", secret)
        .update("v0:" + date + ":")
        .update(body)
        .digest("hex")
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature)))
      return new Response("Invalid signature.", { status: 401 })
    const raw = new URLSearchParams(body.toString()).get("payload")
    const parsed = payload.safeParse(
      await Promise.resolve()
        .then(() => JSON.parse(raw ?? "null"))
        .catch(() => null),
    )
    if (!parsed.success) return new Response("Unsupported interaction.", { status: 400 })
    const event = parsed.data
    // Slack's message-action payload can omit api_app_id. The application-specific signing secret is always mandatory.
    if (
      (event.api_app_id && event.api_app_id !== config.app) ||
      event.team.id !== config.team ||
      event.channel.id !== config.channel ||
      !config.users.includes(event.user.id)
    )
      return new Response("This workspace, channel or user is outside the grant.", { status: 403 })
    if (event.type === "message_action") {
      if (event.callback_id !== "openscience_research" || !event.trigger_id || !event.message)
        return new Response("Unknown shortcut.", { status: 400 })
      const replay = createHash("sha256")
        .update(event.team.id + "\n" + event.trigger_id)
        .digest("hex")
      const thread = event.message.thread_ts ?? event.message.ts
      store((db) =>
        db
          .query(
            "INSERT OR IGNORE INTO slack_requests(id,replay,project,policy,channel,thread,actor,created,state,notice,delivery,eligible) VALUES (?,?,?,?,?,?,?,?,'awaiting','confirm','ready',0)",
          )
          .run(crypto.randomUUID(), replay, config.project, stamp(config), config.channel, thread, event.user.id, now),
      )
      return ok()
    }
    const action = event.actions?.[0],
      thread = event.message?.thread_ts
    if (
      !action ||
      !thread ||
      !["openscience_research_approve", "openscience_research_decline"].includes(action.action_id)
    )
      return new Response("Unknown decision.", { status: 400 })
    const status = store((db) =>
      db
        .transaction(() => {
          const row = db.query<Row, [string]>("SELECT * FROM slack_requests WHERE id=?").get(action.value)
          if (
            !row ||
            row.policy !== stamp(config) ||
            row.channel !== event.channel.id ||
            row.thread !== thread ||
            row.actor !== event.user.id
          )
            return 403
          if (row.state !== "awaiting") return 200
          if (now - row.created > 15 * 60_000) return 410
          // Slack can deliver a click before the postMessage response reaches this host.
          if (!["sending", "sent", "uncertain"].includes(row.delivery)) return 409
          if (action.action_id === "openscience_research_decline")
            db.query(
              "UPDATE slack_requests SET state='declined',notice='declined',delivery='ready',eligible=0 WHERE id=?",
            ).run(row.id)
          else db.query("UPDATE slack_requests SET state='approved',delivery='sent' WHERE id=?").run(row.id)
          return 200
        })
        .immediate(),
    )
    return status === 200
      ? ok()
      : new Response("The approval has expired or is outside its original thread.", { status })
  }
  export const Status = z
    .object({
      id: z.string(),
      state: z.string(),
      task: z.string().nullable(),
      delivery: z.string(),
      notice: z.string(),
      created: z.number(),
      detail: z.string().nullable(),
    })
    .meta({ ref: "ResearchSlackStatus" })
  export function list(project: string) {
    return store((db) =>
      db
        .query<z.infer<typeof Status>, [string]>(
          "SELECT id,state,task,delivery,notice,created,detail FROM slack_requests WHERE project=? ORDER BY created DESC LIMIT 100",
        )
        .all(project),
    )
  }
  export function retry(project: string, id: string) {
    return store(
      (db) =>
        db
          .query(
            "UPDATE slack_requests SET delivery='ready',eligible=0,detail=NULL WHERE project=? AND id=? AND delivery IN ('uncertain','rejected')",
          )
          .run(project, id).changes > 0,
    )
  }
  function blocks(row: Row, c: Config) {
    const question = c.plan.instruction.slice(0, 1200),
      route =
        c.plan.route.kind === "model"
          ? c.plan.route.credential + " · " + c.plan.route.provider + "/" + c.plan.route.model
          : "Local measurements"
    const title =
      row.notice === "confirm"
        ? "Approve this research task?"
        : row.notice === "declined"
          ? "Research task declined."
          : row.notice === "blocked"
            ? "Research task could not start."
            : "Research task finished."
    const result = row.task ? Ledger.get(c.project, row.task) : undefined
    const receipt = result?.receipts.at(-1)
    const measurement = receipt
      ? receipt.funding +
        " · " +
        (receipt.observedMicrousd === null
          ? "cost unknown"
          : "$" + (receipt.observedMicrousd / 1e6).toFixed(6) + " " + receipt.evidence)
      : "No receipt"
    const detail =
      row.notice === "confirm"
        ? question +
          "\n" +
          route +
          " · " +
          c.plan.sources.length +
          " selected Result version(s) · " +
          c.plan.runtimeSeconds +
          " seconds · allowance $" +
          (c.plan.allowanceMicrousd / 1e6).toFixed(6)
        : row.notice === "result" && result
          ? result.state +
            " · " +
            result.receipts.length +
            " attempt receipt(s) · " +
            measurement +
            "\n" +
            (result.result ?? result.reason ?? "")
          : (row.detail ?? "")
    const summary = privateContent(detail) ? "Review the private details in OpenScience." : detail
    const body = {
      channel: row.channel,
      thread_ts: row.thread,
      text: title,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        {
          type: "section",
          text: { type: "plain_text", text: (title + "\n" + summary).slice(0, 2900) },
        },
      ] as object[],
    }
    if (row.notice === "confirm")
      body.blocks.push({
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Run task" },
            action_id: "openscience_research_approve",
            value: row.id,
          },
          {
            type: "button",
            text: { type: "plain_text", text: "Decline" },
            action_id: "openscience_research_decline",
            value: row.id,
          },
        ],
      })
    return body
  }
  export async function tick(send: typeof fetch = fetch, now = Date.now()) {
    const c = configured()
    if (!c || !(await Bun.file(path.join(dir, "requests.sqlite")).exists())) return
    const policy = stamp(c)
    // Confirmed jobs use their request UUID at admission. Another worker or a restart can submit the same grant safely.
    const approved = store((db) =>
      db
        .query<Row, [string]>(
          "SELECT * FROM slack_requests WHERE policy=? AND state='approved' ORDER BY created LIMIT 3",
        )
        .all(policy),
    )
    for (const row of approved) {
      try {
        const result = await Instance.provide({
          directory: c.directory,
          projectID: c.project,
          fn: async () => {
            const plan = { ...c.plan, requestID: row.id }
            return (
              Ledger.previous(c.project, plan) ??
              Ledger.submit(c.project, c.directory, plan, await ResearchWorker.review(c.project, plan))
            )
          },
        })
        store((db) =>
          db
            .query("UPDATE slack_requests SET state='running',task=? WHERE id=? AND state='approved'")
            .run(result.id, row.id),
        )
      } catch {
        store((db) =>
          db
            .query(
              "UPDATE slack_requests SET state='blocked',notice='blocked',delivery='ready',eligible=0,detail='Check the project allowance, selected inputs and approved connection.' WHERE id=? AND state='approved'",
            )
            .run(row.id),
        )
      }
    }
    const pending = store((db) =>
      db
        .query<Row, [string]>("SELECT * FROM slack_requests WHERE policy=? AND state='running' ORDER BY created")
        .all(policy),
    )
    for (const row of pending) {
      const task = row.task && Ledger.get(c.project, row.task)
      if (task && !["queued", "running"].includes(task.state))
        store((db) =>
          db
            .query(
              "UPDATE slack_requests SET state='finished',notice='result',delivery='ready',eligible=0 WHERE id=? AND state='running'",
            )
            .run(row.id),
        )
    }
    const row = store((db) =>
      db
        .transaction(() => {
          db.query(
            "UPDATE slack_requests SET delivery='uncertain',detail='Delivery is unconfirmed. Check the original thread before retrying.' WHERE delivery='sending' AND eligible<=?",
          ).run(now)
          db.query(
            "UPDATE slack_requests SET state='expired',delivery='expired' WHERE state='awaiting' AND created<?",
          ).run(now - 15 * 60_000)
          const item = db
            .query<Row, [string, number]>(
              "SELECT * FROM slack_requests WHERE policy=? AND delivery='ready' AND eligible<=? ORDER BY created LIMIT 1",
            )
            .get(policy, now)
          if (item)
            db.query("UPDATE slack_requests SET delivery='sending',eligible=? WHERE id=?").run(now + 60_000, item.id)
          return item
        })
        .immediate(),
    )
    if (!row) return
    const finish = (delivery: string, detail: string | null, eligible = 0) =>
      store((db) =>
        db
          .query(
            "UPDATE slack_requests SET delivery=?,detail=?,eligible=? WHERE id=? AND notice=? AND delivery='sending'",
          )
          .run(delivery, detail, eligible, row.id, row.notice),
      )
    try {
      const res = await send("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env.OPENSCIENCE_SLACK_BOT_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify(blocks(row, c)),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      })
      if (res.status === 429) {
        const wait = Number(res.headers.get("retry-after"))
        finish("ready", null, now + 1000 * (Number.isFinite(wait) && wait > 0 ? Math.min(wait, 86400) : 60))
        return
      }
      if (res.status >= 500) {
        finish("uncertain", "Slack delivery is unconfirmed. Check the thread before retrying.")
        return
      }
      const result = (await res.json()) as { ok?: boolean }
      if (res.ok && result.ok === true) finish("sent", null)
      else finish("rejected", "Slack rejected the message. Check the bot installation and channel membership.")
    } catch {
      finish("uncertain", "Slack delivery is unconfirmed. Check the thread before retrying.")
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined,
    working = false
  export function start() {
    if (timer || !configured()) return
    timer = setInterval(() => {
      if (working) return
      working = true
      void tick()
        .catch(() => Log.Default.error("Slack research could not update its delivery queue."))
        .finally(() => {
          working = false
        })
    }, 1000)
    timer.unref()
  }
}
