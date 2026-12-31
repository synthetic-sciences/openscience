// Throwaway: which request does MXC refuse?
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Mxc } from "../src/sandbox/mxc"
const program = Mxc.executable()!
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dg-")))
const dir = path.join(root, "project")
fs.mkdirSync(path.join(dir, "sub"), { recursive: true })
fs.writeFileSync(path.join(dir, "file"), "x")
const cmd = path.join(process.env.SystemRoot!, "System32", "cmd.exe")
let n = 0
const run = async (name: string, change: Partial<Mxc.Policy>) => {
  const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dgt-")))
  const request = Mxc.request({ program, argv: [cmd, "/d", "/c", "echo ok"], environment: {}, folders: [], policy: { hidden: [], readOnly: [], writable: [dir], readable: Mxc.system(), temporary, network: false, ...change } }, dir, process.env)
  const file = path.join(temporary, `r${n++}.json`)
  fs.writeFileSync(file, JSON.stringify(request))
  const child = Bun.spawn([program, "--config", file], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  console.log(`## ${name}: exit ${await child.exited} ${JSON.stringify((out + err).slice(0, 330))}`)
}
const sys = Mxc.system()
await run("nothing special", {})
await run("readable missing, parent exists", { readable: [...sys, path.join(root, "none")] })
await run("readable missing, parent missing", { readable: [...sys, path.join(root, "none", "deeper")] })
await run("readable on a missing drive", { readable: [...sys, "Q:\\tools"] })
await run("hidden missing, parent exists", { hidden: [path.join(root, "none")] })
await run("hidden missing, parent missing", { hidden: [path.join(root, "none", "deeper", "x")] })
await run("hidden missing in the project", { hidden: [path.join(dir, "none", "x")] })
await run("read-only missing in the project", { readOnly: [path.join(dir, "none")] })
await run("read-only missing, parent missing", { readOnly: [path.join(dir, "none", "x")] })
await run("writable missing", { writable: [dir, path.join(root, "none", "x")] })
await run("readable is a file", { readable: [...sys, path.join(dir, "file")] })
await run("path with ending backslash", { readable: [...sys, dir + "\\sub\\"] })
