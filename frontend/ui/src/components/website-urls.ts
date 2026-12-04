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
