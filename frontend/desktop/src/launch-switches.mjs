// The command-line switches a packaged build refuses: each opens the app to a
// debugger or to another program (Chromium's DevTools protocol, Node's
// inspector, V8's own flags, a command wrapped around its child processes:
// --renderer-cmd-prefix, --gpu-launcher, any *-cmd-prefix or *-launcher), so
// anyone who can start it could act as it, its keychain items and its
// signature included. The fuses (electron-builder.mjs) turn off --inspect and
// NODE_OPTIONS; this covers the switches no fuse does. launch-guard.mjs
// applies it. It does not cover ELECTRON_RUN_AS_NODE, on macOS still on
// (electron-builder.mjs says why), where the app's code never runs.
//
// --js-flags is refused after V8 has started in the browser process: flags
// that act then (--logfile, --prof) have taken effect; no code has run and no
// renderer starts.
import path from "node:path"

/**
 * In a check's own test copy of a packaged build (script/test-copy.mjs writes
 * it into resources/): the copy runs under the check's debugger. Writing it
 * takes write access to the app's folder, which is control of the app already.
 */
export const TEST_BUILD_MARKER = "openscience-test-build"
// That holds while the ASAR-integrity fuses are off (electron-builder.mjs):
// with them on, app.asar could not be replaced, and the marker would be the
// weakest point. The build fails if a package ever holds the marker.

// Debuggers, V8 flags, child processes wrapped in a command, and any program
// run as Chromium's child processes (--browser-subprocess-path).
const REFUSED =
  /^(remote-debugging-port|remote-debugging-pipe|inspect|js-flags)(?:$|[=-])|^browser-subprocess-path(?:$|=)|^[a-z0-9-]*(-cmd-prefix|-launcher)(?:$|=)/

/**
 * The first refused switch in `argv` (after the program's path), as given.
 * Chromium reads a switch after "--" or "-", and "/" on Windows, where switch
 * names are not case-sensitive; any spelling counts.
 * @param {string[]} argv
 * @param {string} platform
 * @returns {string | undefined}
 */
export function refusedSwitch(argv, platform) {
  const prefix = platform === "win32" ? /^(--|-|\/)/ : /^(--|-)/
  for (const arg of argv.slice(1)) {
    const found = String(arg).match(prefix)
    if (!found) continue
    const name = String(arg).slice(found[0].length).toLowerCase()
    if (REFUSED.test(name)) return arg
  }
  return undefined
}

/**
 * Why this start is refused, or undefined: only a packaged build, and not a
 * test copy, refuses.
 * @param {{ argv: string[], platform: string, packaged: boolean, resourcesPath: string, exists: (file: string) => boolean }} start
 * @returns {string | undefined}
 */
export function launchRefusal({ argv, platform, packaged, resourcesPath, exists }) {
  if (!packaged) return undefined
  const arg = refusedSwitch(argv, platform)
  if (arg === undefined) return undefined
  if (resourcesPath && exists(path.join(resourcesPath, TEST_BUILD_MARKER))) return undefined
  return `OpenScience does not start with ${arg}: it would let another program control the app.`
}
