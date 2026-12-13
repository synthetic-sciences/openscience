// Control lock and per-conversation command queue for the built-in browser.
// Pure module: no Electron import, so it is tested from bun.

export const MOVING = new Set(["act", "frames", "record", "figure"])

// Website actions: under the person's control each is refused, and one in
// flight is aborted on take-over, as the moving ones are (a read or capture
// could show what the person types). browser_handover is not one: it is how
// the agent hands the browser over, so it runs whoever has control.
export const BROWSER = new Set([
  "browser_open",
  "browser_read",
  "browser_extract",
  "browser_act",
  "browser_capture",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_tabs",
  "browser_download",
  "browser_upload",
  "browser_confirm",
])

/** @param {string} action */
const personStops = (action) => MOVING.has(action) || BROWSER.has(action)

const REFUSED = Object.freeze({ status: "refused" })
const QUEUED = Object.freeze({ status: "queued" })

/**
 * @typedef {{ control: "agent" | "person", file?: string, tabs: string[] }} ControlState
 * @typedef {{ status: "ran", value: any } | { status: "refused" } | { status: "queued" }} RunResult
 * @typedef {{
 *   state(id: string): ControlState,
 *   takeOver(id: string): void,
 *   handBack(id: string): { queuedOpen?: { file: string } },
 *   run(id: string, action: string, args: Record<string, any>, task: (signal: AbortSignal) => Promise<any>): Promise<RunResult>,
 *   setFile(id: string, file: string): void,
 *   closeTab(id: string, file: string): void,
 *   forget(id: string): void,
 *   onChange(listener: (id: string) => void): () => void,
 * }} Control
 */

/** @returns {Control} */
export function createControl() {
  /** @type {Map<string, any>} */
  const sessions = new Map()
  /** @type {Set<(id: string) => void>} */
  const listeners = new Set()

  /** @param {string} id */
  const get = (id) => {
    let s = sessions.get(id)
    if (!s) {
      s = {
        control: "agent",
        file: undefined,
        tabs: [],
        queuedOpen: undefined,
        queue: [],
        current: undefined,
        pumping: false,
      }
      sessions.set(id, s)
    }
    return s
  }

  /** @param {string} id */
  const emit = (id) => {
    for (const l of [...listeners]) {
      try {
        l(id)
      } catch {
        // A broken listener (e.g. a destroyed webContents) must never break control.
      }
    }
  }

  /** @param {{ action: string }} entry */
  const abortsOnTakeOver = (entry) => personStops(entry.action) || entry.action === "open"

  /** @param {string} id @param {any} s */
  async function pump(id, s) {
    if (s.pumping) return
    s.pumping = true
    try {
      while (s.queue.length > 0) {
        if (sessions.get(id) !== s) return
        const entry = s.queue.shift()
        if (s.control === "person") {
          if (personStops(entry.action)) {
            entry.resolve(REFUSED)
            continue
          }
          if (entry.action === "open" && entry.args?.file !== s.file) {
            s.queuedOpen = { file: entry.args?.file }
            entry.resolve(QUEUED)
            continue
          }
        }
        const controller = new AbortController()
        s.current = { entry, controller }
        try {
          const value = await entry.task(controller.signal)
          entry.resolve({ status: "ran", value })
        } catch (error) {
          if (controller.signal.aborted && s.current?.aborted) entry.resolve(REFUSED)
          else entry.reject(error)
        } finally {
          s.current = undefined
        }
      }
    } finally {
      s.pumping = false
    }
  }

  return {
    state(id) {
      const s = sessions.get(id)
      if (!s) return { control: "agent", tabs: [] }
      /** @type {ControlState} */
      const out = { control: s.control, tabs: [...s.tabs] }
      if (s.file !== undefined) out.file = s.file
      return out
    },

    takeOver(id) {
      const s = get(id)
      if (s.control === "person") return
      s.control = "person"
      // Moving and website commands still waiting never run, even after a quick hand-back.
      s.queue = s.queue.filter((/** @type {any} */ e) => {
        if (!personStops(e.action)) return true
        e.resolve(REFUSED)
        return false
      })
      if (s.current && abortsOnTakeOver(s.current.entry)) {
        s.current.aborted = true
        s.current.controller.abort()
      }
      emit(id)
    },

    handBack(id) {
      const s = get(id)
      const queuedOpen = s.queuedOpen
      s.queuedOpen = undefined
      const changed = s.control !== "agent"
      s.control = "agent"
      const result = queuedOpen ? { queuedOpen } : {}
      if (changed) emit(id)
      return result
    },

    run(id, action, args, task) {
      const s = get(id)
      return new Promise((resolve, reject) => {
        s.queue.push({ action, args, task, resolve, reject })
        void pump(id, s)
      })
    },

    setFile(id, file) {
      const s = get(id)
      if (!s.tabs.includes(file)) s.tabs.push(file)
      s.file = file
      emit(id)
    },

    closeTab(id, file) {
      const s = get(id)
      const i = s.tabs.indexOf(file)
      if (i < 0) return
      s.tabs.splice(i, 1)
      if (s.file === file) s.file = s.tabs[s.tabs.length - 1]
      emit(id)
    },

    forget(id) {
      const s = sessions.get(id)
      if (!s) return
      sessions.delete(id)
      for (const e of s.queue) e.resolve(REFUSED)
      s.queue = []
      if (s.current) {
        s.current.aborted = true
        s.current.controller.abort()
      }
      emit(id)
    },

    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
