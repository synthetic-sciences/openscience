import { Bus } from "@/bus"
import { Instance } from "@/project/instance"
import { HostPath } from "@/sandbox/host-path"
import { Log } from "@/util/log"
import { Session } from "@/session"
import { Storage } from "@/storage/storage"
import { ExecutionHistory, type ExecutionRecord } from "@/science/execution/history"
import { NotebookEvents, type NotebookEvent } from "@/science/execution/events"
import { alignCells, parseCodeCells, type CodeCell } from "./cells"
import { NotebookSaves } from "./saves"
import { NotebookSeen } from "./seen"

const MAX_CHANGED_LINES = 6
const log = Log.create({ service: "science.notebook.tracker" })
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

type Saved = { file: string; actor: "person" | "agent" | "outside"; sessionID?: string; commands?: string[] }
type Draft = Omit<NotebookEvent, "sequence" | "at" | "actor">
type Run = { hash: string; code?: string; at: number }
type Version = { cells: CodeCell[]; at: number }

/** Above this many LCS table cells (after trimming the shared head and tail), the diff is summarised instead. */
const MAX_DIFF_CELLS = 1_000_000

/** Unified-diff style `- old` / `+ new` lines between two sources, at most {@link MAX_CHANGED_LINES}. */
export function changedLines(before: string, after: string) {
  const all = { a: before.replace(/\r\n/g, "\n").split("\n"), b: after.replace(/\r\n/g, "\n").split("\n") }
  // Only the middle that differs needs a table.
  let head = 0
  while (head < all.a.length && head < all.b.length && all.a[head] === all.b[head]) head++
  let tail = 0
  while (
    tail < all.a.length - head &&
    tail < all.b.length - head &&
    all.a[all.a.length - 1 - tail] === all.b[all.b.length - 1 - tail]
  )
    tail++
  const a = all.a.slice(head, all.a.length - tail)
  const b = all.b.slice(head, all.b.length - tail)
  const visible = (lines: string[]) => lines.filter((line) => line.slice(2).trim())
  if ((a.length + 1) * (b.length + 1) > MAX_DIFF_CELLS) {
    // Too large to diff line by line: the first changed lines, then a count.
    const first = visible([...(a.length ? [`- ${a[0]}`] : []), ...(b.length ? [`+ ${b[0]}`] : [])])
    return [...first, `~ ${Math.max(a.length, b.length)} lines changed`].slice(0, MAX_CHANGED_LINES)
  }
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
  const out: string[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++
      j++
    } else if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) out.push(`- ${a[i++]}`)
    else out.push(`+ ${b[j++]}`)
  }
  return visible(out).slice(0, MAX_CHANGED_LINES)
}

function structure(prev: CodeCell[], next: CodeCell[]) {
  const pairs = alignCells(prev, next)
  // A cell that only moved (equal source, no match across a crossing) is not a change.
  const deleted = pairs.filter((p) => p.before && !p.after).map((p) => p.before!)
  const inserted = pairs.filter((p) => p.after && !p.before).map((p) => p.after!)
  const moved = new Set<CodeCell>()
  for (const cell of inserted) {
    const twin = deleted.find((old) => old.hash === cell.hash && !moved.has(old))
    if (twin) {
      moved.add(twin)
      moved.add(cell)
    }
  }
  return pairs.filter(
    (p) => !(p.before && !p.after && moved.has(p.before)) && !(p.after && !p.before && moved.has(p.after)),
  )
}

export namespace NotebookTracker {
  const state = Instance.state(
    async () => {
      // Absolute normalised path -> the cells as last saved, by anyone.
      const versions = new Map<string, Version>()
      const queues = new Map<string, Promise<void>>()
      const unsubscribe = [
        Bus.subscribe(
          NotebookSaves.Event.Changed,
          (evt) =>
            void handle(evt.properties).catch((error) =>
              log.warn("notebook save not tracked", { file: evt.properties.file, error: message(error) }),
            ),
        ),
      ]
      return { versions, queues, unsubscribe }
    },
    async (current) => {
      for (const stop of current.unsubscribe) stop()
    },
  )

  /** Starts turning notebook saves into edit events for the current instance. */
  export function subscribe() {
    void state()
  }

  /** Who to tell: the saver plus the live, unarchived sessions that know the notebook. A deleted session leaves the index. */
  async function sessions(notebook: string, saver: string | undefined) {
    const ids = new Set<string>()
    if (saver) ids.add(saver)
    for (const id of await NotebookSeen.knowers(notebook)) {
      if (ids.has(id)) continue
      const session = await Session.get(id).catch((error) => error)
      if (Storage.NotFoundError.isInstance(session)) {
        await NotebookSeen.forget(notebook, id)
        continue
      }
      if (session instanceof Error) {
        log.warn("session unreadable", { sessionID: id, error: message(session) })
        continue
      }
      if (session.time.archived) continue
      ids.add(id)
    }
    return [...ids]
  }

  /** The latest run of each cell of this notebook across the sessions that will be told, from the journal alone. */
  async function latestRuns(notebook: string, ids: string[], since: number) {
    const projectID = Instance.project.id
    const latest = new Map<string, Run>()
    // Code hashes run in this notebook since the previous save.
    const ranSince = new Set<string>()
    for (const id of ids) {
      const records: ExecutionRecord[] = await ExecutionHistory.lastSequence(projectID, id)
        .then((last) => ExecutionHistory.since(projectID, id, 0, last))
        .catch((error) => {
          log.warn("run history unreadable", { sessionID: id, error: message(error) })
          return []
        })
      for (const record of records) {
        if (record.notebook !== notebook || !record.cellKey || !record.codeHash) continue
        const created = record.timing.created_at
        const at = created.status === "available" ? Date.parse(created.value) || 0 : 0
        if (at >= since) ranSince.add(record.codeHash)
        const prior = latest.get(record.cellKey)
        if (prior && prior.at > at) continue
        latest.set(record.cellKey, {
          hash: record.codeHash,
          code: record.code.status === "available" ? record.code.value : undefined,
          at,
        })
      }
    }
    return { latest, ranSince }
  }

  export async function handle(saved: Saved) {
    if (!NotebookSaves.tracked(saved.file)) return
    const current = await state()
    const key = await NotebookSaves.normalize(saved.file)
    const previous = current.queues.get(key) ?? Promise.resolve()
    const next = previous
      .then(() => apply(current.versions, key, saved))
      .catch((error) => log.warn("notebook save not tracked", { file: saved.file, error: message(error) }))
    current.queues.set(key, next)
    await next
    if (current.queues.get(key) === next) current.queues.delete(key)
  }

  /**
   * The agent read the whole notebook: keep that text as the baseline when the
   * tracker has none yet (the first save since the server started), so that save
   * is diffed against what the agent saw. Never replaces an existing baseline.
   */
  export async function remember(file: string, text: string) {
    if (!NotebookSaves.tracked(file)) return
    const current = await state()
    const key = await NotebookSaves.normalize(file)
    const previous = current.queues.get(key) ?? Promise.resolve()
    const next = previous.then(() => {
      if (!current.versions.has(key)) current.versions.set(key, { cells: parseCodeCells(file, text), at: Date.now() })
    })
    current.queues.set(key, next)
    await next
    if (current.queues.get(key) === next) current.queues.delete(key)
  }

  async function apply(versions: Map<string, Version>, key: string, saved: Saved) {
    const text = await HostPath.text(saved.file).catch(() => undefined)
    if (text === undefined) return
    const cells = parseCodeCells(saved.file, text)
    const previous = versions.get(key)
    const prev = previous?.cells
    versions.set(key, { cells, at: Date.now() })
    // The agent made this save itself: it only moves the baseline.
    if (saved.actor === "agent") return

    const notebook = NotebookSeen.relative(saved.file)
    const everyone = await sessions(notebook, saved.actor === "person" ? saved.sessionID : undefined)
    // A session running a command may have written this itself (an nbformat or
    // jupytext script): it is not told, its baseline moves to this version.
    const ran = new Set(saved.actor === "outside" ? (saved.commands ?? []) : [])
    for (const id of everyone.filter((id) => ran.has(id))) await NotebookSeen.markKnown(id, saved.file, cells)
    const ids = everyone.filter((id) => !ran.has(id))
    if (!ids.length) return
    const edit = (after: CodeCell, lines?: string[]): Draft => ({
      kind: "edit",
      language: after.language,
      notebook,
      cellKey: after.key,
      cellPosition: after.position,
      firstLine: after.firstLine,
      ...(lines ? { changedLines: lines } : {}),
    })

    if (!prev) {
      // No baseline (first save since boot): judge each session by what its agent last saw,
      // and by the cell's latest run: saved with the code that last ran is not stale, and the
      // changed lines are measured from that run.
      const { latest, ranSince } = await latestRuns(notebook, ids, 0)
      for (const id of ids) {
        const seen = (await NotebookSeen.read(id).catch(() => undefined))?.seen[notebook]
        if (!seen) continue
        for (const cell of cells) {
          const hash = seen[cell.key]
          if (hash === undefined || hash === cell.hash) continue
          const run = latest.get(cell.key)
          if (run?.hash === cell.hash || ranSince.has(cell.hash)) continue
          const lines = run?.code !== undefined ? changedLines(run.code, cell.source) : undefined
          await NotebookEvents.record({ projectID: Instance.project.id }, id, {
            ...edit(cell, lines),
            actor: saved.actor,
          })
        }
      }
      return
    }

    const { latest: runs, ranSince } = await latestRuns(notebook, ids, previous!.at)
    const drafts: Draft[] = []
    for (const pair of structure(prev, cells)) {
      if (pair.before && pair.after) {
        if (pair.before.hash === pair.after.hash) continue
        // A position key moves with an insert or delete above: the run may sit
        // under the cell's new key, so look under both, and by content.
        const run = runs.get(pair.after.key) ?? runs.get(pair.before.key)
        // Saved with the content that last ran: nothing is stale.
        if (run?.hash === pair.after.hash || ranSince.has(pair.after.hash)) continue
        drafts.push(edit(pair.after, changedLines(run?.code ?? pair.before.source, pair.after.source)))
      } else if (pair.after)
        drafts.push({
          kind: "insert",
          language: pair.after.language,
          notebook,
          cellKey: pair.after.key,
          cellPosition: pair.after.position,
          firstLine: pair.after.firstLine,
          changedLines: pair.after.source
            .split("\n")
            .filter((line) => line.trim())
            .slice(0, MAX_CHANGED_LINES)
            .map((line) => `+ ${line}`),
        })
      else if (pair.before)
        drafts.push({
          kind: "delete",
          language: pair.before.language,
          notebook,
          cellKey: pair.before.key,
          cellPosition: pair.before.position,
          firstLine: pair.before.firstLine,
        })
    }

    for (const id of ids)
      for (const draft of drafts)
        await NotebookEvents.record({ projectID: Instance.project.id }, id, { ...draft, actor: saved.actor })
  }
}
