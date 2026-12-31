// Why does a Git Bash fail in the sandbox? Every message goes to results/diagnose.txt.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Mxc } from "../backend/cli/src/sandbox/mxc"

const root = path.dirname(process.argv[1]!)
const program = path.join(root, "wxc-exec.exe")
const lines: string[] = []
fs.mkdirSync(path.join(root, "results"), { recursive: true })
const say = (text: string) => {
  console.log(text)
  lines.push(text)
  fs.writeFileSync(path.join(root, "results", "diagnose.txt"), lines.join("\n"))
}
const CHECK = '[ "$( (echo a; echo b) | tail -n 1 )" = b ]'
type Change = { environment?: Record<string, string>; own?: boolean; hidden?: string[]; inherit?: boolean }
async function run(name: string, argv: string[], readable: string[], change: Change = {}) {
  const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "openscience-diag-")))
  const environment = {
    ...(change.own ? { TEMP: temporary, TMP: temporary, TMPDIR: temporary } : {}),
    ...change.environment,
  }
  const request: any = Mxc.request(
    {
      program,
      argv,
      environment,
      folders: [],
      policy: {
        hidden: change.hidden ?? [],
        readOnly: [],
        writable: [],
        readable: [...Mxc.system(), ...readable],
        temporary,
        network: false,
      },
    },
    temporary,
    process.env,
  )
  if (change.inherit) request.process.inheritDefaultEnv = true
  const file = path.join(temporary, "request.json")
  fs.writeFileSync(file, JSON.stringify(request))
  const start = performance.now()
  const child = Bun.spawn([program, "--config", file], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => child.kill(), 60_000)
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const code = await child.exited
  clearTimeout(timer)
  say(
    `${code === 0 ? "ok  " : "FAIL"} ${name}: exit ${code}, ${Math.round(performance.now() - start)} ms ${JSON.stringify((out + err).slice(0, 700))}`,
  )
  fs.rmSync(temporary, { recursive: true, force: true })
}

say(`TEMP ${os.tmpdir()} -> ${fs.realpathSync.native(os.tmpdir())}`)
say(
  `names set: ${Object.keys(process.env)
    .filter((name) => /^(HOME|MSYS|CYGWIN|SHELL|BASH|USER|TERM)/i.test(name))
    .join(" ")}`,
)
const cmd = path.join(process.env.SystemRoot!, "System32", "cmd.exe")
const missing = path.join(root, "none", "a", "b")
await run("cmd", [cmd, "/d", "/c", "echo ok"], [])
await run("a hidden path without its folder (must fail)", [cmd, "/d", "/c", "echo ok"], [], { hidden: [missing] })
await run("the same with the fix", [cmd, "/d", "/c", "echo ok"], [], { hidden: [Mxc.deniable(missing)] })

const kit = path.join(root, "..", "mxc-test")
const archive = path.join(kit, "PortableGit-2.98.0-rc1-64-bit.7z.exe")
const fresh = path.join(root, "git fresh", "2.98")
fs.rmSync(path.dirname(fresh), { recursive: true, force: true })
if (fs.existsSync(archive)) {
  fs.mkdirSync(fresh, { recursive: true })
  const start = performance.now()
  const code = await Bun.spawn([archive, "-y", `-o${fresh}`], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  }).exited
  say(`unpack: exit ${code}, ${Math.round(performance.now() - start)} ms`)
}
for (const [label, folder] of [
  ["fresh", fresh],
  ["earlier copy", path.join(kit, "git298")],
  ["installed", "C:\\Program Files\\Git"],
] as const) {
  if (!fs.existsSync(folder)) {
    say(`${label}: not there`)
    continue
  }
  const git = fs.realpathSync.native(folder)
  const bash = path.join(git, "bin", "bash.exe")
  await run(`${label}, check, first`, [bash, "-c", CHECK], [git])
  await run(`${label}, check, second`, [bash, "-c", CHECK], [git])
  await run(`${label}, echo`, [bash, "-c", "echo hi; pwd; echo $HOME $TMP $PATH"], [git])
  await run(`${label}, pipe`, [bash, "-c", "echo hi | tail -n 1"], [git])
  await run(`${label}, subshell`, [bash, "-c", "(echo hi)"], [git])
  await run(`${label}, usr/bin/bash`, [path.join(git, "usr", "bin", "bash.exe"), "-c", CHECK], [git])
  await run(`${label}, own temp`, [bash, "-c", CHECK], [git], { own: true })
  await run(`${label}, own temp and HOME`, [bash, "-c", CHECK], [git], {
    own: true,
    environment: { HOME: os.tmpdir() },
  })
  await run(`${label}, default environment added`, [bash, "-c", CHECK], [git], { own: true, inherit: true })
  await run(`${label}, no profile`, [bash, "--noprofile", "--norc", "-c", CHECK], [git], { own: true })
}
fs.rmSync(path.dirname(fresh), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
say("diagnosis finished")
