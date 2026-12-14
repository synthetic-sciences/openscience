import path from "node:path"
import { fileURLToPath } from "node:url"

// On macOS and Windows the engine upgrades web mode only after probing the signed descriptor helper.
export function browserMode(platform, noSandbox, env) {
  if (noSandbox || env.ELECTRON_DISABLE_SANDBOX !== undefined || env.OPENSCIENCE_VISUAL_ENGINE === "0") return
  if (platform === "linux") return "full"
  if (platform === "darwin" || platform === "win32" || env.OPENSCIENCE_VISUAL_ENGINE === "1") return "web"
}

// Always override inherited channel variables. spawn omits undefined values.
export function visualEnvironment(channel, userData) {
  return {
    OPENSCIENCE_DESKTOP_VISUAL_MODE: channel?.mode,
    OPENSCIENCE_DESKTOP_VISUAL_URL: channel?.url,
    OPENSCIENCE_DESKTOP_VISUAL_TOKEN: channel?.token,
    OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS: channel ? path.join(userData, "Partitions") : undefined,
  }
}

// Remote workspaces get an isolated session without a preload. A local
// renderer needs the capabilities only. Channel credentials stay in main.
export function workspaceBridge(remoteSession, mode, tracing) {
  if (remoteSession) return { session: remoteSession }
  const preload = fileURLToPath(new URL("../preload.cjs", import.meta.url))
  if (!mode) return { preload }
  const additionalArguments = ["--openscience-visual-engine"]
  if (tracing) additionalArguments.push("--openscience-visual-trace")
  if (mode === "web") additionalArguments.push("--openscience-visual-web-only")
  return { preload, additionalArguments }
}
