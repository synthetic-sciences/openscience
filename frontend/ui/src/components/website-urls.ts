/**
 * Website addresses as the chat shows them: origin and path. A sign-in page's
 * address can carry hundreds of characters of one-time values in its query;
 * the model still reads the address as the tool returned it.
 */
export function shortURL(url: string) {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url
  }
}

const ADDRESS = /https?:\/\/[^\s"'<>\\]+/g

/**
 * `text` with each website address in it shown short (shortURL). The full
 * address is not kept in the page, not even as a hover title: a sign-in page's
 * one-time values would sit one hover away.
 */
export function shortURLs(text: string) {
  return text.replace(ADDRESS, shortURL)
}

/** The labels a Browser row's summary uses (the UI's own strings). */
export type BrowserSummaryLabels = {
  done: (action: string) => string
  status: (status: string) => string
  notApproved: (url: string) => string
  closed: (tab: string) => string
  handedBack: string
  notHandedBack: string
  signedIn: string
}

/**
 * A Browser row's details as the person reads them: the page's title and
 * short address, then what happened (done, a status other than 200, a page
 * not approved, a tab closed for room, the hand-back, "signed in" only when
 * the page is), one line each. Never the raw JSON or the page's snapshot.
 * Any text around the tool's JSON line stays (addresses short). Undefined
 * when the output carries no JSON object: the row shows it as it is.
 */
export function browserSummary(output: string, labels: BrowserSummaryLabels): string | undefined {
  const lines = output.split("\n")
  let at = -1
  let result: Record<string, unknown> | undefined
  for (let i = 0; i < lines.length && result === undefined; i++) {
    const line = lines[i].trim()
    if (!line.startsWith("{")) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) [at, result] = [i, parsed]
    } catch {}
  }
  if (!result) return undefined
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")
  const out: string[] = []
  if (text(result.title)) out.push(text(result.title))
  if (text(result.url)) out.push(shortURL(text(result.url)))
  if (text(result.done)) out.push(labels.done(text(result.done)))
  if (typeof result.status === "number" && result.status !== 200) out.push(labels.status(String(result.status)))
  if (text(result.notApproved)) out.push(labels.notApproved(shortURL(text(result.notApproved))))
  if (text(result.closed)) out.push(labels.closed(text(result.closed)))
  if (result.handedBack === true) out.push(labels.handedBack)
  if (result.handedBack === false) out.push(labels.notHandedBack)
  if (result.signedIn === true) out.push(labels.signedIn)
  const kept = (part: string[]) => part.filter((line) => line.trim()).map(shortURLs)
  return [...kept(lines.slice(0, at)), ...out, ...kept(lines.slice(at + 1))].join("\n")
}
