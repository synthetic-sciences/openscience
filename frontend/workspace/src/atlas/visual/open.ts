import { uiStore } from "@/atlas/store/ui"
import { bridgeError, projectFile, type VisualBridge } from "./bridge"

/**
 * Opens a project file in the conversation's visual page, then shows the Browser
 * tab. A failed open leaves the person where they clicked: the error is returned
 * for the caller to show there.
 */
export async function openInVisual(
  bridge: VisualBridge,
  sessionID: string,
  directory: string,
  path: string,
): Promise<string | undefined> {
  try {
    await bridge.open(sessionID, directory, projectFile(directory, path))
  } catch (error) {
    return bridgeError(error)
  }
  uiStore.openContext("visual")
  return undefined
}
