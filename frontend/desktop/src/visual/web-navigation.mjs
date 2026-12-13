// UI-only load state. Never put a failed URL, redirect, Chromium diagnostic,
// or the address to retry into the status payload or the agent's tab list.
import { LOAD_TIMEOUT_CODE, NOT_OPENED_PAGE } from "./policy.mjs"

function failure(code) {
  if ([-10, -20, -22, "ERR_ACCESS_DENIED", "ERR_BLOCKED_BY_CLIENT", "ERR_BLOCKED_BY_ADMINISTRATOR"].includes(code))
    return { loadError: "The browser blocked this page." }
  if ((code <= -200 && code > -300) || code === -107 || /^ERR_(?:SSL|CERT)_/.test(code))
    return { loadError: "The browser could not verify a secure connection." }
  if (code === -106 || code === "ERR_INTERNET_DISCONNECTED")
    return { loadError: "You appear to be offline. Check your connection and try again.", transient: true }
  if (code === -105 || code === "ERR_NAME_NOT_RESOLVED")
    return { loadError: "The website could not be found. Check the address and try again.", transient: true }
  if (code === -7 || code === -118 || code === "ERR_TIMED_OUT" || code === LOAD_TIMEOUT_CODE)
    return { loadError: "The website took too long to respond.", transient: true }
  return {
    loadError: "The page could not load. Check your connection or try another address.",
    transient: [
      -100,
      -101,
      -102,
      -109,
      "ERR_CONNECTION_CLOSED",
      "ERR_CONNECTION_RESET",
      "ERR_CONNECTION_REFUSED",
      "ERR_ADDRESS_UNREACHABLE",
    ].includes(code),
  }
}

export function watchNavigation(contents, { changed, fallingBack, refused }) {
  let current = {}
  function begin(url, retry, pending = false) {
    // Chromium can keep a failed address until the next page commits.
    const hideAddress = Boolean(current.loadError || current.hideAddress)
    const attempt = { url, retry, loading: true, pending, hideAddress }
    current = attempt
    changed()
    return attempt
  }

  function finish(attempt, code) {
    if (attempt !== current || current.loadError || fallingBack() || contents.isDestroyed()) return
    if (code === -3 || code === "ERR_ABORTED") code = undefined
    if (code !== undefined) {
      const error = failure(code)
      current = { loadError: error.loadError, retry: error.transient ? attempt.retry : undefined }
    } else {
      if (!current.loading) return
      current = {
        url: current.url,
        httpStatus: current.httpStatus,
        hideAddress: current.hideAddress && contents.getURL() !== current.url,
      }
    }
    changed()
  }

  contents.on("did-start-navigation", (details, url, sameDocument, mainFrame) => {
    if (!(details?.isMainFrame ?? mainFrame) || (details?.isSameDocument ?? sameDocument)) return
    const target = details?.url ?? url
    if (target === NOT_OPENED_PAGE) return
    if (current.loading && current.url === target && !current.started) {
      current.started = true
      return
    }
    begin(target).started = true
  })
  contents.on("did-redirect-navigation", (details, url, _sameDocument, mainFrame) => {
    if (!(details?.isMainFrame ?? mainFrame)) return
    // A sign-in, consent or other redirect must not become a replayable GET.
    current.url = details?.url ?? url
    current.retry = undefined
  })
  contents.on("did-navigate", (_event, url, status) => {
    if (url === NOT_OPENED_PAGE) return
    current = {
      url,
      ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatus: status } : {}),
      loading: Boolean(contents.isLoadingMainFrame?.() ?? contents.isLoading?.()),
    }
    changed()
  })
  function failed(_event, code, _description, url, mainFrame) {
    if (!mainFrame || code === -3 || url === NOT_OPENED_PAGE || fallingBack()) return
    if (current.url && url && current.url !== url) return
    finish(current, code)
  }
  contents.on("did-fail-load", failed)
  contents.on("did-fail-provisional-load", (event, code, description, url, mainFrame) => {
    if (code === -20) failed(event, code, description, url, mainFrame)
  })
  contents.on("did-stop-loading", () => {
    if (contents.isLoadingMainFrame?.() || fallingBack()) return
    if (refused()) return finish(current, -20)
    // The promise can reject immediately after this event without a
    // did-fail-load. Do not publish the failed document as a loaded page.
    if (!current.loading || current.pending) return
    current.loading = false
    changed()
  })

  return {
    start(url, retry) {
      const attempt = begin(url, retry, true)
      return {
        loaded: () => finish(attempt),
        failed: (error) => finish(attempt, error?.errno ?? error?.code ?? -2),
      }
    },
    retry: () => current.loadError && current.retry,
    hideAddress: () => Boolean(current.loadError || current.hideAddress),
    status: () => ({
      ...(current.loading ? { loading: true } : {}),
      ...(current.httpStatus ? { httpStatus: current.httpStatus } : {}),
      ...(current.loadError ? { loadError: current.loadError, canRetry: Boolean(current.retry) } : {}),
    }),
  }
}
