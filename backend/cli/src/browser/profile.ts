import os from "node:os"
import path from "node:path"

// Where the desktop shell keeps the built-in browser's sign-ins: the web
// partition's cookies (under Partitions/), the record of signed-in sites
// (web-state/), the private folder downloads land in before the person keeps
// them, and the snapshots of files the agent uploads (web-uploads/). Without a
// keyring the cookies are plain text on disk, so the agent's file tools and
// sandboxed commands never reach these, whatever outside folder is approved.
export namespace BrowserProfile {
  // Electron derives userData from the desktop package's `name`
  // (@synsci/desktop), not electron-builder's productName; OpenScience is
  // covered too in case the package ever gains a productName.
  const NAMES = [["@synsci", "desktop"], ["OpenScience"]]
  // web-signins.json is the sign-ins record's old place, kept in case a
  // leftover survives (the shell deletes it at start).
  const ENTRIES = ["Partitions", "web-state", "web-downloads", "web-uploads", "web-signins.json"]

  /** The shell's sign-in storage: beside the partitions folder the running
   * shell names (any platform), and in its default user-data folders even outside a desktop session. */
  export function paths(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
    const fs = platform === "win32" ? path.win32 : path.posix
    const configured = env.OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS
    const partitions = configured && fs.isAbsolute(configured) ? fs.resolve(configured) : undefined
    const preferred = platform === "win32" ? env.USERPROFILE : env.HOME
    const home = preferred && fs.isAbsolute(preferred) ? preferred : os.homedir()
    const config = (() => {
      if (platform === "darwin") return fs.join(home, "Library", "Application Support")
      if (platform === "win32")
        return env.APPDATA && fs.isAbsolute(env.APPDATA) ? env.APPDATA : fs.join(home, "AppData", "Roaming")
      if (platform === "linux")
        return env.XDG_CONFIG_HOME && fs.isAbsolute(env.XDG_CONFIG_HOME)
          ? env.XDG_CONFIG_HOME
          : fs.join(home, ".config")
    })()
    const folders = [
      ...(partitions ? [fs.dirname(partitions)] : []),
      ...(config ? NAMES.map((name) => fs.join(config, ...name)) : []),
    ]
    return [
      ...new Set([
        ...(partitions ? [partitions] : []),
        ...folders.flatMap((folder) => ENTRIES.map((entry) => fs.join(folder, entry))),
      ]),
    ]
  }
}
