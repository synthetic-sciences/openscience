import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js"
import { Button } from "@synsci/ui/button"
import { useDialog } from "@synsci/ui/context/dialog"
import { showToast } from "@synsci/ui/toast"
import { useServer } from "@/context/server"
import { useGlobalSDK } from "@/context/global-sdk"
import { DialogSelectServer } from "@/components/dialog-select-server"
import "./DisconnectedPanel.css"

export function DisconnectedPanel(): JSX.Element {
  const server = useServer()
  const sdk = useGlobalSDK()
  const dialog = useDialog()
  const [offline, setOffline] = createSignal(navigator.onLine === false)
  // Losing the internet does not disconnect a server running on this laptop.
  const unavailable = () => !server.isLocal() && offline()
  const lost = () => server.healthy() === false || unavailable()
  const visible = () => lost() || sdk.reconnecting()
  const retry = () => {
    if (sdk.reconnecting()) sdk.reconnect()
    void server.refresh()
  }
  const network = () => {
    setOffline(navigator.onLine === false)
    if (!offline()) retry()
  }
  window.addEventListener("offline", network)
  window.addEventListener("online", network)
  onCleanup(() => {
    window.removeEventListener("offline", network)
    window.removeEventListener("online", network)
  })
  createEffect((shown: boolean) => {
    const current = visible()
    if (shown && !current) showToast({ title: "Connection restored", variant: "success" })
    return current
  }, false)

  const heading = () => {
    if (unavailable()) return "You’re offline"
    if (!lost()) return "Reconnecting live updates"
    return server.isLocal() ? "Local server unavailable" : "Remote server unavailable"
  }
  const detail = () => {
    if (unavailable()) return "We’ll reconnect when the network returns. Your open work stays here."
    if (!lost()) return "New replies and task progress may be delayed. You can keep drafting."
    return server.isLocal()
      ? "Check that OpenScience is running. We’ll keep trying automatically."
      : "Check the server or your network. We’ll keep trying automatically."
  }

  return (
    <Show when={visible()}>
      <div
        class="workspace-connection"
        role={lost() ? "alert" : "status"}
        aria-label={lost() ? "Server connection lost" : "Reconnecting live updates"}
      >
        <div class="workspace-connection__copy">
          <strong>{heading()}</strong>
          <span>{detail()}</span>
        </div>
        <div class="workspace-connection__actions">
          <Button type="button" size="small" variant="secondary" disabled={server.checking()} onClick={retry}>
            {server.checking() ? "Checking…" : "Retry now"}
          </Button>
          <Show when={lost()}>
            <Button
              type="button"
              size="small"
              variant="ghost"
              onClick={() => dialog.show(() => <DialogSelectServer />)}
            >
              Switch server
            </Button>
          </Show>
        </div>
      </div>
    </Show>
  )
}
