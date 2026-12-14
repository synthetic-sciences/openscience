// Only the local workspace can ask for these actions. None are agent tools.
// Links and collections never carry a tab's cookies, title, or navigation history.
import { saveable, validExcerpt } from "./saved-pages.mjs"
import { MAX_WEB_TABS } from "./web-tabs.mjs"

export const libraryActions = new Set([
  "save_bookmark",
  "remove_bookmark",
  "reopen_bookmark",
  "save_tabs",
  "restore_tabs",
  "clear_tabs",
  "reopen_closed",
])

export function browserLibrary({ saved, signedInSite, reports, push, open }) {
  const closed = new Map()
  const allowed = (url) => saveable(url) && !signedInSite(url)
  // Never infer sharing from a directory, display name or a fallback "global" project.
  function project(sessionID) {
    const ids = new Set()
    for (const report of reports.values()) if (report.sessionID === sessionID) ids.add(report.projectID)
    if (ids.size !== 1) return
    const id = ids.values().next().value
    if (typeof id === "string" && /^prj_[0-9a-f]{32}$/.test(id)) return id
  }
  function refresh(projectID) {
    const sessions = new Set()
    for (const report of reports.values()) {
      if (report.sessionID && report.projectID === projectID) sessions.add(report.sessionID)
    }
    for (const id of sessions) push(id)
  }

  function state(sessionID) {
    const projectID = project(sessionID)
    const recent = closed.get(sessionID)
    const tabs = saved.tabs.list(sessionID)
    const bookmarks = projectID ? saved.project.list(projectID) : []
    return {
      projectID,
      bookmarks,
      tabs,
      recent: allowed(recent) ? recent : undefined,
      tabsLocked: saved.tabs.locked(sessionID),
      projectLocked: Boolean(projectID && saved.project.locked(projectID)),
    }
  }
  function changed() {
    throw new Error("The pages changed. Review the list and try again.")
  }
  function same(urls, expected) {
    if (!Array.isArray(urls) || urls.length !== expected.length || expected.some((url, i) => urls[i] !== url)) changed()
  }
  function act(sessionID, action, args, tabs, active) {
    const reopen = (urls) => {
      if (!urls.length || !urls.every(allowed))
        throw new Error("Only regular HTTPS pages without sign-ins can be reopened.")
      const needed = urls.filter((url) => !tabs.some((tab) => tab.url === url)).length
      if (tabs.length + needed > MAX_WEB_TABS)
        throw new Error("Close a tab first. Restoring pages will not replace open tabs.")
      return open(sessionID, urls)
    }
    if (action === "reopen_closed") {
      const url = closed.get(sessionID)
      if (!url || url !== args.url) changed()
      const result = reopen([url])
      closed.delete(sessionID)
      push(sessionID)
      return result
    }
    if (action === "save_tabs") {
      const urls = [...new Set(tabs.filter((tab) => tab.saveable && allowed(tab.url)).map((tab) => tab.url))]
      if (!urls.length) changed()
      same(args.urls, urls)
      same(args.previous, saved.tabs.list(sessionID))
      saved.tabs.write(sessionID, urls)
      push(sessionID)
      return
    }
    if (action === "restore_tabs" || action === "clear_tabs") {
      const urls = saved.tabs.list(sessionID)
      same(args.urls, urls)
      if (action === "restore_tabs") return reopen(urls)
      saved.tabs.write(sessionID, [])
      push(sessionID)
      return
    }
    const id = project(sessionID)
    if (!id || id !== args.projectID) throw new Error("Return to the original project to use these bookmarks.")
    const bookmarks = saved.project.list(id)
    const exists = bookmarks.some((item) => item.url === args.url)
    if (action === "save_bookmark") {
      const current = tabs.find((item) => item.id === active)
      if (!current?.saveable || current.id !== args.tab || current.url !== args.url || !allowed(current.url)) changed()
      if (exists) return
      if (bookmarks.length >= 20) throw new Error("Remove a bookmark first. Each project holds 20.")
      const group = typeof args.group === "string" ? args.group.trim().normalize() : ""
      saved.project.write(id, [{ url: current.url, group }, ...bookmarks])
      return refresh(id)
    }
    if (!exists) changed()
    if (action === "reopen_bookmark") return reopen([args.url])
    if (action !== "remove_bookmark") throw new Error("Unknown bookmark action")
    saved.project.write(
      id,
      bookmarks.filter((item) => item.url !== args.url),
    )
    refresh(id)
  }

  // This path is native only. A web IPC payload cannot supply excerpt text.
  function selection({ sessionID, window, current, url, text, dialog }) {
    const id = project(sessionID)
    if (!id || !dialog?.showMessageBox) return []
    const excerpt = text.replace(/\s+/g, " ")
    const bookmarks = saved.project.list(id)
    const existing = bookmarks.find((item) => item.url === url)
    const ready = validExcerpt(excerpt) && !saved.project.locked(id) && (Boolean(existing) || bookmarks.length < 20)
    const owns = () =>
      ready && current() === window && id === project(sessionID) && allowed(url) && saved.project.list(id) === bookmarks

    return [
      {
        label: "Save excerpt to project…",
        enabled: ready,
        async click() {
          if (!owns()) return
          const lifetime = saved.persistent ? "Saved on this device." : "Available until the app closes."
          const result = await dialog
            .showMessageBox(window, {
              type: "question",
              message: existing?.excerpt
                ? "Replace this project’s saved excerpt?"
                : "Save this excerpt to project bookmarks?",
              detail: ["Visible in all chats in this project. " + lifetime, url, excerpt].join("\n\n"),
              buttons: ["Cancel", existing?.excerpt ? "Replace excerpt" : "Save excerpt"],
              cancelId: 0,
              defaultId: 0,
              noLink: true,
            })
            .catch(() => undefined)
          // Navigation, sign-in, sign-out or another window editing the project
          // during the preview invalidates the approval.
          if (result?.response !== 1 || !owns()) return
          const entry = { url, group: existing?.group ?? "", excerpt }
          try {
            saved.project.write(id, [entry, ...bookmarks.filter((item) => item.url !== url)])
          } catch {
            await dialog
              .showMessageBox(window, {
                type: "warning",
                message: "Couldn’t save the excerpt. Check your system keyring and disk space.",
              })
              .catch(() => undefined)
            return
          }
          refresh(id)
        },
      },
    ]
  }

  return {
    state,
    act,
    selection,
    close(sessionID, tab) {
      // Memory only, and a sensitive tab never falls back to a different last tab.
      if (tab?.saveable && allowed(tab.url)) closed.set(sessionID, tab.url)
      else closed.delete(sessionID)
    },
    forget: (sessionID) => closed.delete(sessionID),
    clear: () => closed.clear(),
  }
}
