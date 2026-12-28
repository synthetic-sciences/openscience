import { $ } from "bun"
import { expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { Project } from "../../src/project/project"
import { Sandbox } from "../../src/sandbox/sandbox"
import { Server } from "../../src/server/server"
import { sandboxedExecution, tmpdir } from "../fixture/fixture"

// A read-only mount belongs to the file it was made over. Git replaces its
// config file on every change, which would leave the new one writable in a
// notebook kernel that is already running.
test.skipIf(!Sandbox.available())(
  "setting the remote keeps git config protected in a running sandbox",
  async () => {
    await using _sandbox = await sandboxedExecution()
    await using local = await tmpdir({ git: true })
    const created = await Project.fromDirectory(local.path)
    const config = path.join(local.path, ".git", "config")
    const before = fs.readFileSync(config, "utf8")
    const plan = Sandbox.wrapArgv({
      file: "/bin/sh",
      args: ["-c", "echo up; while read x; do echo planted >> .git/config && echo wrote || echo refused; done"],
      workspace: [local.path],
      options: { enabled: true, network: "deny", onUnavailable: "error" },
    })
    const kernel = Bun.spawn([plan.file, ...plan.args], {
      cwd: local.path,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    })
    const reader = kernel.stdout.getReader()
    const line = async () => new TextDecoder().decode((await reader.read()).value).trim()
    try {
      expect(await line()).toBe("up")
      for (const url of ["https://github.com/example/one.git", "https://github.com/example/two.git"]) {
        const response = await Server.internalFetch()("http://openscience.internal/api/repo/remote", {
          method: "POST",
          headers: { "content-type": "application/json", "x-openscience-project": created.project.id },
          body: JSON.stringify({ url }),
        })
        expect(await response.json()).toMatchObject({ remote: url })
        kernel.stdin.write("\n")
        kernel.stdin.flush()
        expect(await line()).toBe("refused")
      }
      expect(await $`git config --get-all remote.origin.fetch`.cwd(local.path).text()).toBe(
        "+refs/heads/*:refs/remotes/origin/*\n",
      )
      const after = fs.readFileSync(config, "utf8")
      expect(after.startsWith(before)).toBe(true)
      expect(after).not.toContain("planted")
      expect(fs.readdirSync(path.join(local.path, ".git")).filter((name) => name.includes("lock"))).toEqual([])
    } finally {
      kernel.stdin.end()
      await kernel.exited
      Sandbox.cleanup(plan)
    }
  },
  30_000,
)

test("setting the remote keeps extra URLs and the mode of a read-only config", async () => {
  await using _sandbox = await sandboxedExecution()
  await using local = await tmpdir({ git: true })
  const created = await Project.fromDirectory(local.path)
  const config = path.join(local.path, ".git", "config")
  const set = (url: string) =>
    Server.internalFetch()("http://openscience.internal/api/repo/remote", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openscience-project": created.project.id },
      body: JSON.stringify({ url }),
    }).then((response) => response.json())
  fs.chmodSync(config, 0o444)
  expect(await set("https://github.com/example/one.git")).toMatchObject({
    remote: "https://github.com/example/one.git",
  })
  if (process.platform !== "win32") expect(fs.statSync(config).mode & 0o777).toBe(0o444)
  fs.chmodSync(config, 0o644)
  await $`git remote set-url --add origin https://github.com/example/mirror.git`.cwd(local.path).quiet()
  const before = fs.readFileSync(config, "utf8")
  expect(await set("https://github.com/example/two.git")).toMatchObject({
    error: expect.stringContaining("multiple values"),
  })
  expect(fs.readFileSync(config, "utf8")).toBe(before)
}, 30_000)

test("the Repository tab works in a linked worktree whose repository is elsewhere", async () => {
  await using _sandbox = await sandboxedExecution()
  await using main = await tmpdir({ git: true })
  await using other = await tmpdir()
  const linked = path.join(other.path, "linked")
  await $`git worktree add -q ${linked} -b linked`.cwd(main.path).quiet()
  const { project } = await Project.fromDirectory(linked)
  const call = (method: string, action: string, body?: object) =>
    Server.internalFetch()(`http://openscience.internal/api/repo/${action}?directory=${encodeURIComponent(linked)}`, {
      method,
      headers: { "content-type": "application/json", "x-openscience-project": project.id },
      body: body && JSON.stringify({ directory: linked, ...body }),
    }).then((response) => response.json())
  expect(await call("GET", "status")).toMatchObject({ isGit: true, branch: "linked" })
  fs.writeFileSync(path.join(linked, "a"), "a")
  expect(await call("POST", "commit", { message: "from the tab" })).toMatchObject({ committed: true })
  const url = "https://github.com/example/linked.git"
  expect(await call("POST", "remote", { url })).toMatchObject({ remote: url })
  expect((await $`git remote get-url origin`.cwd(main.path).text()).trim()).toBe(url)
}, 30_000)
