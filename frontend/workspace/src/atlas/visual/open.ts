import { toast } from "@/atlas/Toast"
import { uiStore } from "@/atlas/store/ui"
import { bridgeError, projectFile, type VisualBridge } from "./bridge"

/** Opens a project file in the conversation's visual page and shows the Visual tab. */
export async function openInVisual(bridge: VisualBridge, sessionID: string, directory: string, path: string) {
  uiStore.openContext("visual")
  try {
    await bridge.open(sessionID, directory, projectFile(directory, path))
    return true
  } catch (error) {
    toast.error("Couldn’t open the visual", bridgeError(error))
    return false
  }
}
