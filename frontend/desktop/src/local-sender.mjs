// The check every workspace IPC handler applies first: the message comes from
// the top frame of a local workspace window, on the local workspace's origin.
// Pure module: no Electron import, so it is tested from bun.

/**
 * @template Window
 * @param {{ sender: any, senderFrame?: { url: string } | null }} event
 * @param {{
 *   windowOf: (contents: any) => Window | null | undefined,
 *   isLocal: (window: Window) => boolean,
 *   isLocalURL: (url: string) => boolean,
 * }} options
 * @returns {Window | undefined} the sending window, or nothing when the sender is not the local workspace
 */
export function localWorkspaceSender(event, { windowOf, isLocal, isLocalURL }) {
  const owner = windowOf(event.sender)
  if (!owner || !isLocal(owner)) return undefined
  const frame = event.senderFrame
  if (!frame || frame !== event.sender.mainFrame || !isLocalURL(frame.url)) return undefined
  return owner
}
