import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { TEST_BUILD_MARKER } from "./src/launch-switches.mjs"
import { windowsSigning } from "./windows-signing.mjs"

const source = process.env.OPENSCIENCE_DESKTOP_SIDECAR
if (!source) throw new Error("OPENSCIENCE_DESKTOP_SIDECAR must point to the native OpenScience runtime")
const wxcExec = path.join(path.dirname(path.resolve(source)), "wxc-exec.exe")
// electron-builder only warns about a missing file.
if (process.platform === "win32" && !existsSync(wxcExec)) throw new Error(`${wxcExec} is missing`)
// Local builds follow the CLI version instead of a hardcoded fallback that
// silently goes stale between releases.
const version =
  process.env.OPENSCIENCE_VERSION ||
  JSON.parse(readFileSync(new URL("../../backend/cli/package.json", import.meta.url), "utf8")).version

const name = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "linux"
const signed = process.env.OPENSCIENCE_DESKTOP_SIGNED === "true"

export default {
  // No package ever holds the test-build marker (only script/test-copy.mjs
  // writes it, into a check's own copy): the build fails if one does.
  afterPack: async ({ appOutDir, packager }) => {
    const marker = path.join(packager.getResourcesDir(appOutDir), TEST_BUILD_MARKER)
    if (existsSync(marker)) throw new Error(`The package holds ${marker}; it must never ship`)
  },
  appId: "ai.syntheticsciences.openscience",
  productName: "OpenScience",
  executableName: "openscience",
  artifactName: `OpenScience-${name}-\${arch}.\${ext}`,
  extraMetadata: { version },
  directories: { output: "dist" },
  files: ["src/**/*", "src/visual/lib/**/*", "package.json"],
  extraResources: [
    {
      from: path.resolve(source),
      to: process.platform === "win32" ? "sidecar/openscience.exe" : "sidecar/openscience",
    },
    // Starts commands in the Windows sandbox; the runtime looks for it beside itself.
    ...(process.platform === "win32" ? [{ from: wxcExec, to: "sidecar/wxc-exec.exe" }] : []),
    // The project's licence and third-party notices travel with the app; the
    // bundled visual libraries' own licence texts are in src/visual/lib/licenses.
    { from: fileURLToPath(new URL("../../LICENSE", import.meta.url)), to: "LICENSE" },
    { from: fileURLToPath(new URL("../../NOTICE", import.meta.url)), to: "NOTICE" },
  ],
  asar: true,
  // The visual engine serves these with plain file descriptors, which cannot
  // read inside app.asar; main.mjs points libDir at the unpacked copy.
  asarUnpack: ["src/visual/lib/**"],
  // Chromium then encrypts the cookie store with the OS keyring (the web
  // partition's sign-ins above all). One-way: existing plain cookies are
  // encrypted when next written. Never turn it off in a later release: every
  // user's stored cookies (website sign-ins and the workspace's own) would
  // become unreadable.
  //
  // Off: NODE_OPTIONS and the --inspect arguments, each of which lets anyone
  // who can start the app run code as it, and ELECTRON_RUN_AS_NODE outside
  // macOS. On macOS it stays on: the updater runs its detached helper as
  // ELECTRON_RUN_AS_NODE=1 (updater.mjs launch; updates are macOS-only). So on
  // macOS anyone who can start the app can still run code as it, signed and
  // with its keychain items: `ELECTRON_RUN_AS_NODE=1 OpenScience -e ...` runs
  // Node, and neither main.mjs nor the switch guard runs in that mode. That
  // stays open until the follow-up: a --desktop-update-helper mode in main.mjs,
  // then RunAsNode off on macOS too. The debugger switches no fuse covers are
  // refused at start (src/launch-guard.mjs). The packaged checks run a copy
  // of their own with the inspector fuse turned back on (script/test-copy.mjs).
  //
  // Not on: the ASAR-integrity fuses. The test-build marker that lets a copy
  // start with a debugger (src/launch-switches.mjs) grants no more than write
  // access to the app's folder only while app.asar may be replaced as freely;
  // turning ASAR integrity on means revisiting the marker first.
  electronFuses: {
    runAsNode: process.platform === "darwin",
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
  },
  mac: {
    // Keep the CLI/process executable lowercase on every platform, but brand
    // the macOS bundle exactly as the updater's immutable staging contract.
    // electron-builder otherwise derives `openscience.app` from the global
    // executableName even though productName is OpenScience.
    executableName: "OpenScience",
    target: ["dmg", "zip"],
    icon: "build/icon.icns",
    category: "public.app-category.developer-tools",
    identity: signed ? undefined : "-",
    forceCodeSigning: signed,
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    notarize: signed && process.env.APPLE_ID ? true : false,
    extendInfo: {
      NSDesktopFolderUsageDescription:
        "OpenScience accesses Desktop files only when you choose a project or file there.",
      NSDocumentsFolderUsageDescription:
        "OpenScience accesses Documents files only when you choose a project or file there.",
      NSDownloadsFolderUsageDescription:
        "OpenScience accesses Downloads files only when you choose a project or file there.",
      NSRemovableVolumesUsageDescription:
        "OpenScience accesses removable volumes only when you choose a project or file there.",
      NSNetworkVolumesUsageDescription:
        "OpenScience accesses network volumes only when you choose a project or file there.",
    },
  },
  // Sign the outermost installer as well as the app bundle. The release
  // workflow notarizes and staples this signed DMG after electron-builder
  // finishes so Gatekeeper can validate the exact downloaded container.
  dmg: { sign: signed },
  win: {
    target: ["nsis"],
    icon: "build/icon.ico",
    ...(process.platform === "win32"
      ? windowsSigning(process.env)
      : { forceCodeSigning: false, signExecutable: false }),
  },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true },
  linux: { target: ["AppImage"], category: "Science;Development", icon: "build/icon.png" },
}
