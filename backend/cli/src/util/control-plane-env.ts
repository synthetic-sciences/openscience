// Environment variables that carry the desktop shell's authority (the update
// channel, the parent handshake, the visual engine's channel and its token).
// No child process the agent or a project can influence may inherit them.
// Kept apart from openscience/index.ts so light modules (git) can strip them
// without importing the whole runtime.
export const CONTROL_PLANE_ENV_PREFIXES = [
  "OPENSCIENCE_DESKTOP_UPDATE_",
  "OPENSCIENCE_DESKTOP_PARENT_",
  "OPENSCIENCE_DESKTOP_VISUAL_",
] as const

/** The environment without the desktop shell's control-plane variables. */
export function withoutControlPlane(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (CONTROL_PLANE_ENV_PREFIXES.some((prefix) => key.toUpperCase().startsWith(prefix))) continue
    result[key] = value
  }
  return result
}
