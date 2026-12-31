// Throwaway: how often does the new Git Bash fail in the sandbox?
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Mxc } from "../backend/cli/src/sandbox/mxc"
const [, , git, mode] = process.argv as string[]
const program = Mxc.executable()!
const root = fs.realpathSync.native(git!)
const at = (...parts: string[]) => path.join(root, ...parts)
const cmd = path.join(process.env.SystemRoot!, "System32", "cmd.exe")
const first = { PATH: `${at("usr", "bin")};${process.env.PATH}` }
const CHECK = '[ "$( (echo a; echo b) | tail -n 1 )" = b ]'
const variants: Record<string, [string[], Record<string, string>?]> = {
  "cmd (control)": [[cmd, "/d", "/c", "exit 0"]],
  "bin/bash :": [[at("bin", "bash.exe"), "-c", ":"]],
  "usr/bin/bash :": [[at("usr", "bin", "bash.exe"), "-c", ":"], first],
  "usr/bin/true": [[at("usr", "bin", "true.exe")], first],
  "bin/bash check": [[at("bin", "bash.exe"), "-c", CHECK]],
  "usr/bin/bash check": [[at("usr", "bin", "bash.exe"), "-c", CHECK], first],
  "bin/bash 25 forks": [
    [
      at("bin", "bash.exe"),
      "-c",
      'n=0; for i in $(seq 25); do [ "$(echo b | tail -n 1)" = b ] || n=$((n+1)); done; [ $n = 0 ] || { echo "$n of 25"; exit 9; }',
    ],
  ],
}
const problems: Record<string, string[]> = {}
const runs: Record<string, number> = {}
async function one(name: string) {
  const [argv, environment = {}] = variants[name]!
  const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cond-")))
  const request = Mxc.request(
    {
      program,
      argv,
      environment,
      folders: [],
      policy: { hidden: [], readOnly: [], writable: [], readable: [...Mxc.system(), root], temporary, network: false },
    },
    temporary,
    process.env,
  )
  const file = path.join(temporary, "r.json")
  fs.writeFileSync(file, JSON.stringify(request))
  const start = performance.now()
  const child = Bun.spawn([program, "--config", file], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const code = await child.exited
  runs[name] = (runs[name] ?? 0) + 1
  if (code !== 0)
    (problems[name] ??= []).push(
      `${code} ${Math.round(performance.now() - start)}ms ${(out + err).trim().slice(0, 160)}`,
    )
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 })
}
const names = Object.keys(variants)
const end = Date.now() + 150_000
await Promise.all(
  Array.from({ length: mode === "parallel" ? 4 : 1 }, async (_, worker) => {
    for (let i = worker; Date.now() < end; i++) await one(names[i % names.length]!)
  }),
)
for (const name of names) {
  const kinds = new Map<string, number>()
  for (const text of problems[name] ?? []) {
    const kind = text.replace(/ \d+ms/, "").replace(/\d+ \[main\] (\w+) \(\d+\)/, "[main] $1")
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }
  console.log(
    `## ${mode} ${name}: ${problems[name]?.length ?? 0} of ${runs[name]} failed ${JSON.stringify([...kinds])} ${
      problems[name]
        ?.slice(0, 3)
        .map((x) => x.split(" ")[1])
        .join(" ") ?? ""
    }`,
  )
}
process.exit(0)
