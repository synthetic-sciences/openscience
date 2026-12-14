import { basePath } from "@/config/base-path"

/** Electron's renderer Notification API hands alerts to the host system. */
export async function systemNotification(title: string, description?: string, href?: string, test = false) {
  const inView = () => document.visibilityState === "visible" && document.hasFocus()
  if (!test && inView()) return "quiet"
  if (!window.Notification) return "unsupported"
  try {
    const permission =
      Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission
    if (permission !== "granted") return "denied"
    if (!test && inView()) return "quiet"
    const notification = new Notification(title, { body: description ?? "" })
    notification.onclick = () => {
      window.focus()
      if (href?.startsWith("/") && !href.startsWith("//") && !href.includes("\\")) {
        window.history.pushState(null, "", basePath + href)
        window.dispatchEvent(new PopStateEvent("popstate"))
      }
      notification.close()
    }
    return "sent"
  } catch {
    return "unsupported"
  }
}
