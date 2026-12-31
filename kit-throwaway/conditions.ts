// Throwaway: when does the new Git Bash fail with exit code 5?
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { Mxc } from "../backend/cli/src/sandbox/mxc"
const [, , git, output, label] = process.argv as string[]
const program = Mxc.executable()!
const bash = path.join(fs.realpathSync.native(git!), "bin", "bash.exe")
const old = "C:\\Program Files\\Git\\bin\\bash.exe"
const say = (text: string) => (console.log(text), fs.appendFileSync(output!, text + "\n"))
const CHECK = '[ "$( (echo a; echo b) | tail -n 1 )" = b ]'
const check = (name: string) => {
  const hidden = Mxc.problem(program, [bash, "-c", CHECK], [git!])
  const echo = Mxc.problem(program, [bash, "-c", ":"], [git!])
  say(
    `${label} | ${name}: check ${hidden ? "FAIL " + JSON.stringify(hidden.slice(0, 200)) : "ok"}; only ':' ${echo ? "FAIL " + JSON.stringify(echo.slice(0, 200)) : "ok"}`,
  )
}
const count = () =>
  (
    spawnSync("tasklist", ["/fi", "imagename eq bash.exe", "/nh"], { encoding: "utf8" }).stdout.match(/bash\.exe/gi) ??
    []
  ).length
say(
  `${label} | console: ${spawnSync("cmd.exe", ["/d", "/c", "mode con"], { encoding: "utf8", stdio: ["inherit", "pipe", "pipe"] }).status}; bash processes ${count()}`,
)
check("nothing else")
const outside = async (name: string, file: string) => {
  const child = Bun.spawn([file, "-c", "sleep 60; :"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  await Bun.sleep(1500)
  check(name)
  spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"])
  await child.exited
  await Bun.sleep(1000)
}
await outside("the installed bash runs outside", old)
check("after it ended")
await outside("the new bash runs outside", bash)
check("after it ended")
const { spawn } = await import("../backend/cli/node_modules/bun-pty")
for (const [name, file, args] of [
  ["a pty with cmd", "cmd.exe", []],
  ["a pty with the installed bash", old, ["--login", "-i"]],
] as const) {
  const pty = spawn(file, [...args], { name: "xterm-256color", cwd: process.cwd() } as any)
  await Bun.sleep(3000)
  check(name)
  pty.kill()
  await Bun.sleep(1500)
  check(name + ", after it ended")
}
say(`${label} | end`)
process.exit(0)
