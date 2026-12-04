import { afterAll, expect, test } from "bun:test"

const sidecar = process.env.OPENSCIENCE_DESKTOP_SIDECAR

afterAll(() => {
  if (sidecar === undefined) delete process.env.OPENSCIENCE_DESKTOP_SIDECAR
  else process.env.OPENSCIENCE_DESKTOP_SIDECAR = sidecar
})

test("the packaged build turns on the cookie-encryption fuse", async () => {
  // The builder config refuses to load without a sidecar to package.
  process.env.OPENSCIENCE_DESKTOP_SIDECAR = "/nonexistent/openscience"
  const config = (await import("../../../../frontend/desktop/electron-builder.mjs")).default
  expect(config.electronFuses.enableCookieEncryption).toBe(true)
})

test("the packaged build turns off NODE_OPTIONS and the inspector arguments; running as Node stays for the updater", async () => {
  // Anyone who can start the app could otherwise run code as it (NODE_OPTIONS=--require,
  // --inspect), with its keychain items and its signature. ELECTRON_RUN_AS_NODE stays:
  // the macOS updater runs its detached helper that way (src/updater.mjs launch).
  process.env.OPENSCIENCE_DESKTOP_SIDECAR = "/nonexistent/openscience"
  const config = (await import("../../../../frontend/desktop/electron-builder.mjs")).default
  expect(config.electronFuses).toEqual({
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
  })
})
