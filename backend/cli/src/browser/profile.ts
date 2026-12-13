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
  const NAMES = [path.join("@synsci", "desktop"), "OpenScience"]
  // web-signins.json is the sign-ins record's old place, kept in case a
  // leftover survives (the shell deletes it at start).
  const ENTRIES = ["Partitions", "web-state", "web-downloads", "web-uploads", "web-signins.json"]

  /** The shell's sign-in storage: beside the partitions folder the running
   * shell names (any platform), and in its default user-data folders on Linux. */
  export function paths(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
    const partitions = env.OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS
    const config =
      env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
        ? env.XDG_CONFIG_HOME
        : path.join(env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir(), ".config")
    const folders = [
      ...(partitions && path.isAbsolute(partitions) ? [path.dirname(path.resolve(partitions))] : []),
      ...(platform === "linux" ? NAMES.map((name) => path.join(config, name)) : []),
    ]
    return [
      ...new Set([
        ...(partitions && path.isAbsolute(partitions) ? [path.resolve(partitions)] : []),
        ...folders.flatMap((folder) => ENTRIES.map((entry) => path.join(folder, entry))),
      ]),
    ]
  }
}
