// Keep the query in the person's input and Chromium's current find request.
// Only a request ID, its owner and non-text counts cross event boundaries.
export function createPageFind({ target, notify }) {
  const sessions = new Map()

  function clear(entry) {
    if (entry.request === undefined) return
    entry.request = undefined
    // The renderer may already be gone. Neither its diagnostic nor the
    // search term belongs in a log or in the IPC error.
    if (entry.contents.isDestroyed()) return
    try {
      entry.contents.stopFindInPage("clearSelection")
    } catch {}
  }

  function stop(sessionID, tab) {
    const entry = sessions.get(sessionID)
    if (!entry || (tab !== undefined && entry.tab !== tab)) return false
    sessions.delete(sessionID)
    entry.detach()
    clear(entry)
    notify(sessionID, entry.window, { closeFind: true })
    return true
  }

  function open(sessionID, tab) {
    const owner = target(sessionID, tab)
    if (!owner) return
    const current = sessions.get(sessionID)
    if (current?.contents === owner.contents && current.window === owner.window) return current
    if (current) stop(sessionID)
    const contents = owner.contents
    const cancel = () => stop(sessionID, tab)
    const started = (details, _url, _inPlace, main) => {
      if (details?.isMainFrame ?? main) cancel()
    }
    const inPage = (_event, _url, main) => {
      if (main) cancel()
    }
    const found = (_event, result) => {
      if (entry.request === undefined || result?.requestId !== entry.request || sessions.get(sessionID) !== entry)
        return
      const active = target(sessionID, tab)
      if (active?.contents !== contents || active.window !== owner.window) return cancel()
      // Chromium uses negative values for fields that have not changed.
      if (Number.isSafeInteger(result.matches) && result.matches >= 0) entry.matches = result.matches
      if (Number.isSafeInteger(result.activeMatchOrdinal) && result.activeMatchOrdinal >= 0)
        entry.active = result.activeMatchOrdinal
      notify(sessionID, entry.window, {
        find: {
          tab,
          active: Math.min(entry.active, entry.matches),
          matches: entry.matches,
          final: result.finalUpdate === true,
        },
      })
    }
    const events = [
      ["found-in-page", found],
      ["did-start-navigation", started],
      ["did-navigate", cancel],
      ["did-navigate-in-page", inPage],
      ["render-process-gone", cancel],
      ["destroyed", cancel],
    ]
    const entry = {
      ...owner,
      tab,
      active: 0,
      matches: 0,
      request: undefined,
      detach() {
        for (const [event, listener] of events) contents.removeListener(event, listener)
      },
    }
    for (const [event, listener] of events) contents.on(event, listener)
    sessions.set(sessionID, entry)
    return entry
  }

  return {
    focus(sessionID, tab) {
      const entry = open(sessionID, tab)
      if (!entry) return
      entry.window.webContents.focus()
      notify(sessionID, entry.window, { focusFind: true })
    },
    search(sessionID, { tab, text, direction }) {
      if (typeof text !== "string" || text.length > 2048 || /[\x00\r\n]/.test(text))
        throw new Error("Enter up to 2048 characters on one line to find.")
      if (direction !== undefined && direction !== "next" && direction !== "previous")
        throw new Error("Choose next or previous.")
      const entry = open(sessionID, tab)
      if (!entry && !text) {
        stop(sessionID, tab)
        return
      }
      if (!entry) throw new Error("Find is available on the current visible website while the agent is idle.")
      if (!text) {
        clear(entry)
        notify(sessionID, entry.window, { find: { tab, active: 0, matches: 0, final: true } })
        return
      }
      // Electron's findNext option means start a new find session.
      const fresh = direction === undefined || entry.request === undefined
      if (fresh) {
        entry.active = 0
        entry.matches = 0
      }
      try {
        entry.request = entry.contents.findInPage(text, { forward: direction !== "previous", findNext: fresh })
      } catch {
        stop(sessionID, tab)
        throw new Error("Find is unavailable on this page.")
      }
    },
    stop,
    stopAll() {
      for (const id of sessions.keys()) stop(id)
    },
  }
}
