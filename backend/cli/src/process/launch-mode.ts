import path from "node:path"

const ISOLATED = "isolated-pty"

export function launchMode(input: { isolatedPty?: boolean; shell?: boolean | string }) {
  if (input.isolatedPty) return ISOLATED
  return input.shell === true ? "1" : typeof input.shell === "string" ? input.shell : "0"
}

// bun-pty merges its env with the server's inherited environment. Rebuild it at
// the final spawn so no inherited API keys or alternate login routes reach the CLI.
export function launchOptions(mode: string, source: NodeJS.ProcessEnv = process.env) {
  if (mode !== ISOLATED) return { env: source, shell: mode === "1" ? true : mode === "0" ? false : mode }
  if (!source.CLAUDE_CONFIG_DIR || !path.isAbsolute(source.CLAUDE_CONFIG_DIR)) {
    throw new Error("The isolated terminal is missing its profile directory.")
  }
  const env: Record<string, string> = {}
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "COLORTERM",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "HOMEDRIVE",
    "HOMEPATH",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "CLAUDE_CONFIG_DIR",
  ]) {
    if (source[key]) env[key] = source[key]
  }
  return { env, shell: false }
}
