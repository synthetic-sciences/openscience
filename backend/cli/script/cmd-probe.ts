// Throwaway: which way of starting a .cmd file works in the sandbox?
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Mxc } from "../src/sandbox/mxc"
const program = Mxc.executable()!
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cp-")))
const dir = path.join(root, "project")
fs.mkdirSync(path.join(dir, "bin"), { recursive: true })
fs.writeFileSync(path.join(dir, "bin", "greet.cmd"), "@echo hello %~1\r\n")
fs.writeFileSync(path.join(dir, "bin", "where.cmd"), "@echo %~dp0\r\n")
const cmd = path.join(process.env.SystemRoot!, "System32", "cmd.exe")
const full = path.join(dir, "bin", "greet.cmd")
let n = 0
const run = async (name: string, line: string, cwd = dir, readable: string[] = [], change: (r: any) => void = () => {}) => {
  const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cpt-")))
  const request = Mxc.request({ program, argv: [cmd], environment: { PATH: `${path.join(dir, "bin")};${process.env.PATH}` }, folders: [], policy: { hidden: [], readOnly: [], writable: [dir], readable: [...Mxc.system(), ...readable], temporary, network: false } }, cwd, process.env)
  request.process.commandLine = line
  change(request)
  const file = path.join(temporary, `r${n++}.json`)
  fs.writeFileSync(file, JSON.stringify(request))
  const child = Bun.spawn([program, "--config", file], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  console.log(`## ${name}: ${await child.exited} out ${JSON.stringify(out.slice(0, 300))} err ${JSON.stringify(err.slice(0, 300))}`)
}
await run("implicit", `${full} x`)
await run("cmd /c full", `${cmd} /d /c ${full} x`)
await run("cmd /c quoted", `${cmd} /d /s /c ""${full}" "two words""`)
await run("cmd /c name on PATH", `${cmd} /d /c greet x`)
await run("cmd /c relative", `${cmd} /d /c bin\\greet.cmd x`)
await run("cmd /c in its folder", `${cmd} /d /c greet.cmd x`, path.join(dir, "bin"))
await run("%~dp0 relative", `${cmd} /d /c bin\\where.cmd`)
await run("full, extended path", `${cmd} /d /c \\\\?\\${full} x`)
await run("full, parents readable", `${cmd} /d /c ${full} x`, dir, [root])
await run("type full", `${cmd} /d /c type ${full}`)
await run("dir parent", `${cmd} /d /c dir /b ${root}`)
await run("dir C:\\", `${cmd} /d /c dir /b C:\\`)
await run("npm by path", `${cmd} /d /s /c ""${Bun.which("npm.cmd") ?? Bun.which("npm")}" --version"`)
console.log("npm at", Bun.which("npm"))
