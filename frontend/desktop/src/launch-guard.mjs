// Imported first by main.mjs, so it runs before anything else of the app: a
// packaged build started with a debugger switch exits at once, before
// Chromium opens its DevTools endpoint (launch-switches.mjs).
import { existsSync } from "node:fs"
import { app } from "electron"
import { launchRefusal } from "./launch-switches.mjs"

const refusal = launchRefusal({
  argv: process.argv,
  platform: process.platform,
  packaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  exists: existsSync,
})
if (refusal !== undefined) {
  process.stderr.write(`${refusal}\n`)
  process.exit(1)
}
