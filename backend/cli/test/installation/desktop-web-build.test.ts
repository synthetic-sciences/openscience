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
