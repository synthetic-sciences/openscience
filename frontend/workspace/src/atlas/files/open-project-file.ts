import { uiStore } from "../store/ui"
import { isVisualFile, type VisualBridge } from "../visual/bridge"
import { fileBridge, openInVisual } from "../visual/open"

/** The project tree and Files list use the same preview and desktop visual routing. */
export function openProjectFile(
  root: string,
  path: string,
  session: string | undefined,
  bridge: VisualBridge | undefined,
  onError: (message: string) => void,
) {
  const visual = fileBridge(bridge)
  if (!visual || !session || !isVisualFile(root, path)) return uiStore.openFile(root, path)
  void openInVisual(visual, session, root, path).then((failed) => {
    if (failed) onError(`${path.split(/[\\/]/).pop()} could not open in Browser. ${failed}`)
  })
}
