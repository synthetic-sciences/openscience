/** What can enforce the sandbox: macOS, Linux, Windows, or nothing here. */
export const SANDBOX_BACKENDS = ["seatbelt", "bubblewrap", "mxc", "none"] as const
export type SandboxBackend = (typeof SANDBOX_BACKENDS)[number]
