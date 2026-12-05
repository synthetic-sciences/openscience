import type { OpenScienceClient } from "@synsci/sdk/v2/client"

/** What the agent sees when it browses: the pane's first-use notice and Customize → Browser say it. */
export const BROWSER_PRIVACY =
  "The agent can see the pages it opens, including sites you're signed in to, and what it sees is sent to your AI model (on the managed route through Synthetic Sciences' proxy). Websites can contain instructions meant to mislead it."

export type BrowserSettingsClient = Pick<OpenScienceClient["settings"]["browser"], "get" | "set">

/** The settings the server stores (blocked hosts and the scholarly domain list are served beside them). */
export type BrowserSettingsState = NonNullable<Awaited<ReturnType<BrowserSettingsClient["get"]>>["data"]>["state"]

/**
 * The one writer of the browser settings. The server replaces them whole, so
 * every write reads them first and changes only what `edit` returns; a change
 * made elsewhere before the read is kept. `edit` returns undefined for no change.
 */
export async function updateBrowserSettings(
  settings: () => BrowserSettingsClient,
  edit: (state: BrowserSettingsState) => BrowserSettingsState | undefined,
): Promise<BrowserSettingsState> {
  const read = await settings().get()
  if (!read.data) throw new Error("The browser settings could not be read")
  const next = edit(read.data.state)
  if (!next) return read.data.state
  const result = await settings().set(next)
  if (result.data) return result.data.state
  const message = result.error?.errors?.[0]?.message
  throw new Error(typeof message === "string" ? message : "The browser settings could not be saved")
}
