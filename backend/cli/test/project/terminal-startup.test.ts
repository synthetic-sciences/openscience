import { expect, test } from "bun:test"
import { dlopen, FFIType } from "bun:ffi"
import os from "node:os"
import { spawn } from "bun-pty"
import { terminalArgs, terminalEnv } from "../../src/pty/environment"
import { WindowsJobLauncher } from "../../src/process/windows-job-launcher"
import { tmpdir } from "../fixture/fixture"

const shell = process.platform === "darwin" ? "/bin/zsh" : Bun.which("bash")

test.skipIf(!shell || process.platform === "win32")(
  "terminal discovers a command from the user's shell profile",
  async () => {
    await using directory = await tmpdir()
    const script = `${directory.path}/profile-bin/research-command`
    await Bun.write(script, "#!/bin/sh\nprintf 'PROFILE_COMMAND_%s\\n' READY\n")
    await Bun.$`chmod +x ${script}`.quiet()
    const profile = `export PATH="${directory.path}/profile-bin:$PATH"\n`
    await Bun.write(`${directory.path}/.zprofile`, profile)
    await Bun.write(`${directory.path}/.bash_profile`, profile)
    const terminal = spawn(shell!, terminalArgs(shell!), {
      name: "xterm-256color",
      cwd: directory.path,
      env: terminalEnv(
        { HOME: directory.path, ZDOTDIR: directory.path, PATH: "/usr/bin:/bin" },
        "project_fixture",
        "ses_fixture",
        shell!,
      ),
    })
    const output: string[] = []
    terminal.onData((data) => output.push(data))
    const exited = new Promise<void>((resolve) => terminal.onExit(() => resolve()))
    try {
      terminal.write("research-command\rexit\r")
      await exited
      expect(output.join("")).toContain("PROFILE_COMMAND_READY")
    } finally {
      terminal.kill()
    }
  },
)

test.skipIf(process.platform !== "win32")(
  "Ctrl+C in a Windows terminal stops the program, not the shell",
  async () => {
    // A test runner can start without Ctrl+C, and its programs inherit that.
    const kernel = dlopen("kernel32.dll", {
      SetConsoleCtrlHandler: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    })
    kernel.symbols.SetConsoleCtrlHandler(null, 0)
    kernel.close()
    const launch = WindowsJobLauncher.wrap({ file: process.env.COMSPEC!, args: ["/d", "/q"] })
    const terminal = spawn(launch.file, launch.args, {
      name: "xterm-256color",
      cwd: os.tmpdir(),
      env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => !!entry[1])),
    })
    const state = { output: "", ended: false }
    terminal.onData((data) => (state.output += data))
    const exited = new Promise<void>((resolve) =>
      terminal.onExit(() => {
        state.ended = true
        resolve()
      }),
    )
    const shown = async (text: string) => {
      for (const _ of Array(100).keys()) {
        if (state.output.includes(text)) return
        await Bun.sleep(100)
      }
      throw new Error(`The terminal did not show ${text}: ${state.output}`)
    }
    try {
      await WindowsJobLauncher.release(launch.release!, terminal.pid)
      terminal.write("ping -n 60 127.0.0.1\r")
      await shown("127.0.0.1:")
      terminal.write("\x03")
      await Bun.sleep(1_000)
      // The result, which the typed line does not contain.
      terminal.write("set /a 6*7000+1\r")
      await shown("42001")
      expect(state.ended).toBe(false)
      terminal.write("exit\r")
      await exited
    } finally {
      terminal.kill()
    }
  },
  30_000,
)
