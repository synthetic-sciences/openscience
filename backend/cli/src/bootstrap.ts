// Resolve an inherited descriptor before initializing the CLI or any user configuration.
if (process.argv[2] === "__openscience_desktop_file_path__") {
  const { desktopFilePath } = await import("./process/desktop-file-path")
  const file = desktopFilePath()
  if (!file) process.exit(1)
  await Bun.write(Bun.stdout, JSON.stringify(file))
  process.exit(0)
}

const updateSwap = "--desktop-update-swap"

// Keep the signed updater exchange independent of normal CLI initialization.
// In particular, do not preload account/provider configuration or import the
// command graph before the already-verified application slots are exchanged.
if (process.argv[2] === updateSwap) {
  try {
    const { DarwinUpdateSwap } = await import("./process/darwin-update-swap")
    process.exit(await DarwinUpdateSwap.run(process.argv[3] ?? ""))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

// Runs this program as plain Bun, for a formatter or a language server. The
// variable is set here, because a launcher that got it would be plain Bun too.
if (process.argv[2] === "__openscience_bun__") {
  const child = Bun.spawn([process.execPath, ...process.argv.slice(3)], {
    env: { ...process.env, BUN_BE_BUN: "1" },
    stdio: ["inherit", "inherit", "inherit"],
    windowsHide: true,
  })
  process.exit(await child.exited)
}

// Draws one PDF page and exits, so that a slow page never holds up the server.
if (process.argv[2] === "__openscience_pdf_page__") {
  const { PdfPage } = await import("./util/pdf-page")
  process.exit(await PdfPage.run(process.argv.slice(3)))
}

// Worker environments intentionally omit application configuration. Dispatch
// the ownership supervisor before the command graph can initialize a different
// data root or migrate the user's default storage in that reduced environment.
if (process.argv[2] === "__openscience_windows_job_launcher__") {
  try {
    const { WindowsJobLauncher } = await import("./process/windows-job-launcher")
    process.exit(await WindowsJobLauncher.run(process.argv.slice(3)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

// Starts a program in the Windows sandbox. It must keep the environment it was
// given, so nothing of the application may load first.
if (process.argv[2] === "__openscience_mxc_launcher__") {
  try {
    const { Mxc } = await import("./sandbox/mxc")
    process.exit(await Mxc.run(process.argv[3] ?? ""))
  } catch (error) {
    console.error(
      `OpenScience could not start the sandbox, so the command did not run: ${error instanceof Error ? error.message : error}`,
    )
    process.exit(126)
  }
}

if (process.argv[2] === "__openscience_darwin_responsibility_launcher__") {
  try {
    const { DarwinResponsibilityLauncher } = await import("./process/darwin-responsibility-launcher")
    process.exit(await DarwinResponsibilityLauncher.run(process.argv.slice(3)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

// Desktop sidecars establish their exact parent/death receipt before loading
// provider configuration or the command graph. A hard-killed desktop can then
// never strand a half-initialized runtime that blocks update rollback.
if (process.env.OPENSCIENCE_DESKTOP_PARENT_PID || process.env.OPENSCIENCE_DESKTOP_PARENT_TOKEN) {
  const { DesktopParent } = await import("./process/desktop-parent")
  DesktopParent.launch()
}

await import("./index")
