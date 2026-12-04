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

export type URLSegment = { text: string; url?: string }

const ADDRESS = /https?:\/\/[^\s"'<>\\]+/g

/** `text` split into plain runs and addresses; an address shows short and keeps its full form in `url`. */
export function urlSegments(text: string): URLSegment[] {
  const segments: URLSegment[] = []
  let last = 0
  for (const match of text.matchAll(ADDRESS)) {
    const start = match.index ?? 0
    if (start > last) segments.push({ text: text.slice(last, start) })
    segments.push({ text: shortURL(match[0]), url: match[0] })
    last = start + match[0].length
  }
  if (last < text.length) segments.push({ text: text.slice(last) })
  return segments
}
