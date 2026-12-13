// Token-protected loopback channel between the backend sidecar and the shell,
// plus the note pusher that reports take-over/hand-back to the sidecar.
// Pure Node: no Electron import, so it is tested from bun.
import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import path from "node:path"
import { BROWSER } from "./control.mjs"

// The visual's actions, the website actions, the agent's handover and the
// backend's answer for an outside link an agent act clicked in a visual.
const ACTIONS = new Set([
  "open",
  "capture",
  "frames",
  "act",
  "inspect",
  "record",
  "figure",
  ...BROWSER,
  "browser_handover",
  "visual_link",
])
const BODY_LIMIT = 1_000_000
const NOTE_ATTEMPTS = 3
const NOTE_TIMEOUT_MS = 5_000

class BadRequest extends Error {}

/** @param {import("node:http").ServerResponse} response @param {number} status @param {unknown} body */
function respond(response, status, body, extra = {}) {
  if (response.headersSent) return
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...extra,
  })
  response.end(payload)
}

/** @param {string | undefined} header @param {string} token */
function authorized(header, token) {
  const prefix = "Bearer "
  if (typeof header !== "string" || !header.startsWith(prefix)) return false
  const given = Buffer.from(header.slice(prefix.length))
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** @param {import("node:http").IncomingMessage} request */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const onData = (chunk) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        done = true
        request.off("data", onData)
        request.pause()
        reject(new BadRequest("The command body is too large"))
        return
      }
      chunks.push(chunk)
    }
    request.on("data", onData)
    request.once("end", () => done || resolve(Buffer.concat(chunks).toString("utf8")))
    request.once("error", (error) => done || reject(error))
  })
}

/** @param {string} text */
function parseCommand(text) {
  let input
  try {
    input = JSON.parse(text)
  } catch {
    throw new BadRequest("The command body is not valid JSON")
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new BadRequest("The command must be an object")
  if (typeof input.sessionID !== "string" || !input.sessionID)
    throw new BadRequest("sessionID must be a non-empty string")
  if (typeof input.directory !== "string" || !path.isAbsolute(input.directory))
    throw new BadRequest("directory must be an absolute path")
  if (!ACTIONS.has(input.action)) throw new BadRequest("action is not a known visual action")
  const args = input.args === undefined ? {} : input.args
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new BadRequest("args must be an object")
  return { sessionID: input.sessionID, directory: input.directory, action: input.action, args }
}

/**
 * @param {{
 *   control: import("./control.mjs").Control,
 *   execute: (command: any, signal: AbortSignal) => Promise<{ result: any, images?: any[] }>,
 *   token?: string,
 *   files?: boolean,
 * }} options
 * @returns {Promise<{ url: string, token: string, close(): Promise<void> }>}
 */
export async function startChannel({ control, execute, token, files = true }) {
  if (token !== undefined && !/^[0-9a-f]{64}$/.test(token))
    throw new Error("The visual channel token must be 64 lowercase hex characters")
  const secret = token ?? randomBytes(32).toString("hex")

  /** @param {import("node:http").IncomingMessage} request @param {import("node:http").ServerResponse} response */
  async function handle(request, response) {
    if (request.url !== "/command" || request.method !== "POST") {
      respond(response, 404, { ok: false, error: "Not found" })
      return
    }
    if (!authorized(request.headers.authorization, secret)) {
      respond(response, 401, { ok: false, error: "Unauthorized" })
      return
    }
    let command
    try {
      command = parseCommand(await readBody(request))
    } catch (error) {
      if (!(error instanceof BadRequest)) throw error
      // Stop reading an oversized upload instead of buffering the rest.
      response.once("finish", () => request.destroy())
      respond(response, 400, { ok: false, error: error.message }, { Connection: "close" })
      return
    }
    // Refuse before control.run can queue a local file for a later hand-back.
    if (
      !files &&
      ((!BROWSER.has(command.action) && command.action !== "browser_handover") ||
        command.action === "browser_download" ||
        command.action === "browser_upload")
    ) {
      respond(response, 400, { ok: false, error: "This browser supports websites without file transfers." })
      return
    }
    let outcome
    try {
      outcome = await control.run(command.sessionID, command.action, command.args, (signal) => execute(command, signal))
    } catch (error) {
      respond(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }
    if (outcome.status === "refused") respond(response, 409, { ok: false, refused: "person" })
    else if (outcome.status === "queued") respond(response, 202, { ok: true, queued: true })
    else {
      const { result, images } = outcome.value ?? {}
      respond(response, 200, { ok: true, result, ...(images?.length ? { images } : {}) })
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      respond(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    })
  })
  server.unref()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (typeof address !== "object" || !address) throw new Error("The visual channel did not start")
  return {
    url: `http://127.0.0.1:${address.port}`,
    token: secret,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      }),
  }
}

/**
 * @param {{
 *   sidecar: () => string | undefined,
 *   token: string,
 *   fetch?: typeof fetch,
 *   retryMs?: number,
 *   log?: (...args: unknown[]) => void,
 * }} options
 */
export function createNotePusher({
  sidecar,
  token,
  fetch: fetcher = globalThis.fetch,
  // Three attempts within about two seconds when the sidecar refuses: a hand-back waits for them.
  retryMs = 1_000,
  log = console.warn,
}) {
  /** @type {{ sessionID: string, note: string, attempts: number, done: (sent: boolean) => void }[]} */
  const pending = []
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  let flushing = false
  let closed = false

  /** @param {{ sessionID: string, note: string }} item */
  async function send(item) {
    const base = sidecar()
    if (!base) throw new Error("the sidecar address is unknown")
    const res = await fetcher(`${base}/desktop/visual/notes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionID: item.sessionID, note: item.note }),
      signal: AbortSignal.timeout(NOTE_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`the sidecar answered ${res.status}`)
  }

  async function flush() {
    if (flushing || closed) return
    flushing = true
    clearTimeout(timer)
    timer = undefined
    try {
      while (pending.length > 0 && !closed) {
        const head = pending[0]
        head.attempts++
        try {
          await send(head)
          pending.shift()
          head.done(true)
        } catch (error) {
          if (head.attempts >= NOTE_ATTEMPTS) {
            pending.shift()
            head.done(false)
            log(
              `Dropped visual note ${head.note} for ${head.sessionID}:`,
              error instanceof Error ? error.message : error,
            )
            continue
          }
          if (closed) break
          timer = setTimeout(() => void flush(), retryMs)
          timer.unref?.()
          break
        }
      }
    } finally {
      flushing = false
    }
  }

  return {
    /**
     * Queues the note; resolves true once the sidecar has it (it rides the
     * conversation's next request from then on), false when it was dropped.
     * @param {string} sessionID @param {"took_over" | "handed_back"} note
     * @returns {Promise<boolean>}
     */
    push(sessionID, note) {
      /** @type {(sent: boolean) => void} */
      let done = () => {}
      const delivered = new Promise((resolve) => (done = resolve))
      pending.push({ sessionID, note, attempts: 0, done })
      void flush()
      return delivered
    },
    close() {
      closed = true
      clearTimeout(timer)
      timer = undefined
      for (const item of pending.splice(0)) item.done(false)
    },
  }
}
