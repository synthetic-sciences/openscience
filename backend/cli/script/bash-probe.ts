// Throwaway: why does the new Git Bash fail here?
import path from "node:path"
import os from "node:os"
import fs from "node:fs"
import { Mxc } from "../src/sandbox/mxc"
import { GitBash } from "../src/shell/git-bash"
const root = fs.mkdtempSync(path.join(os.tmpdir(), "bp-"))
const archive = path.join(root, "git.exe")
await Bun.write(archive, await fetch(GitBash.RELEASE.url))
const git = path.join(root, "git")
console.log("unpack", await Bun.spawn([archive, "-y", `-o${git}`], { env: process.env }).exited, fs.readdirSync(git).join(" "))
const program = Mxc.executable()!
let n = 0
const run = async (name: string, argv: string[], change: (request: any) => void = () => {}) => {
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "bpt-"))
  const request = Mxc.request({ program, argv, environment: { TEMP: temporary, TMP: temporary }, folders: [], policy: { hidden: [], readOnly: [], writable: [], readable: [...Mxc.system(), fs.realpathSync.native(git)], temporary, network: false } }, temporary, process.env)
  change(request)
  const file = path.join(temporary, `r${n++}.json`)
  fs.writeFileSync(file, JSON.stringify(request))
  const child = Bun.spawn([program, "--config", file], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => child.kill(), 15_000)
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  clearTimeout(timer)
  console.log(`## ${name}: ${await child.exited}\n   out ${JSON.stringify(out.slice(0, 300))}\n   err ${JSON.stringify(err.slice(0, 700))}`)
}
const bash = path.join(git, "bin", "bash.exe")
const inner = path.join(git, "usr", "bin", "bash.exe")
await run("builtin", [bash, "-c", "echo hi; echo $BASH_VERSION"])
await run("inner builtin", [inner, "-c", "echo hi"])
await run("subshell", [bash, "-c", "(echo sub)"])
await run("external", [bash, "-c", "/usr/bin/uname -a"])
await run("pipe", [bash, "-c", "echo a | cat"])
await run("check", [bash, "-c", '[ "$( (echo a; echo b) | tail -n 1 )" = b ]; echo $?'])
await run("no desktop isolation", [bash, "-c", "echo a | cat"], (r) => { delete r.processContainer.ui })
await run("container isolation", [bash, "-c", "echo a | cat"], (r) => { r.processContainer.ui = { isolation: "container" } })
await run("git", [path.join(git, "cmd", "git.exe"), "--version"])
