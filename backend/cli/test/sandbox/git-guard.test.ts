import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import fs from "fs"
import path from "path"
import { GitGuard } from "../../src/sandbox/git-guard"
import { GitIdentity } from "../../src/sandbox/git-identity"
import { Sandbox } from "../../src/sandbox/sandbox"
import { tmpdir } from "../fixture/fixture"

const options = { enabled: true, network: "deny", onUnavailable: "error" } as const
const live = test.skipIf(!Sandbox.available())

async function repository(root: string) {
  const main = path.join(root, "main")
  const linked = path.join(root, "linked")
  fs.mkdirSync(main)
  await $`git init -q && git config user.email t@example.com && git config user.name t && git commit -q --allow-empty -m first && git worktree add -q ${linked} -b linked`
    .cwd(main)
    .quiet()
  return { main: fs.realpathSync(main), linked: fs.realpathSync(linked), git: fs.realpathSync(path.join(main, ".git")) }
}

async function sandboxed(command: string, cwd: string, workspace: string[], extra: { unreadable?: string[] } = {}) {
  // The shell removes a backslash, so a Windows path would name no file and the
  // command would fail for that reason alone.
  const script = command.replace(/[A-Z]:\\[^\s"';&]*/g, (file) => file.replaceAll("\\", "/"))
  const plan = Sandbox.wrapArgv({ file: "/bin/sh", args: ["-c", script], workspace, options, ...extra })
  try {
    // As the app runs it: macOS shows a sandboxed git that ~/.gitconfig exists,
    // and git stops when it cannot read it.
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: GitIdentity.NONE }
    const proc = Bun.spawn([plan.file, ...plan.args], { cwd, env, stdout: "pipe", stderr: "pipe" })
    const [exit, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { exit, stdout, stderr }
  } finally {
    Sandbox.cleanup(plan)
  }
}

live("a sandbox that starts slowly still has its placeholder after an earlier one ended", async () => {
  if (process.platform !== "linux") return
  await using tmp = await tmpdir()
  const repo = await repository(tmp.path)
  const wrap = () => Sandbox.wrapArgv({ file: "/bin/sh", args: ["-c", "echo ok"], workspace: [repo.main], options })
  const slow = wrap()
  try {
    // A busy computer: a compute job takes longer than a second from choosing
    // its mounts to making them, while another command ends.
    Sandbox.cleanup(wrap())
    await Bun.sleep(2_500)
    const proc = Bun.spawn([slow.file, ...slow.args], { cwd: repo.main, stdout: "pipe", stderr: "pipe" })
    expect(await new Response(proc.stderr).text()).toBe("")
    expect(await proc.exited).toBe(0)
  } finally {
    Sandbox.cleanup(slow)
    GitGuard.sweep(true)
  }
})

describe("GitGuard.paths", () => {
  test("covers the checkout, its shared directory and every linked worktree", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const paths = GitGuard.paths([repo.linked, repo.git])
    const entry = path.join(repo.git, "worktrees", "linked")
    for (const file of [
      path.join(repo.linked, ".git"),
      path.join(repo.git, "hooks"),
      path.join(repo.git, "config"),
      path.join(repo.git, "commondir"),
      path.join(entry, "commondir"),
      path.join(entry, "gitdir"),
      path.join(entry, "config.worktree"),
    ])
      expect(paths).toContain(file)
  })

  test("names nothing outside the writable roots, and nothing for an ordinary folder", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    expect(GitGuard.paths([repo.linked])).toEqual([path.join(repo.linked, ".git")])
    expect(GitGuard.paths([tmp.path])).toEqual([])
  })
})

test("a single writable file is not a repository", async () => {
  await using tmp = await tmpdir()
  const script = path.join(tmp.path, "kernel.py")
  fs.writeFileSync(script, "")
  expect(GitGuard.paths([script])).toEqual([])
})

describe("Sandbox git protection", () => {
  // The next command can give the permissions back, so to start it without the
  // protection would open what it could not see.
  for (const folder of [".git", "."])
    live(`a command that closes ${folder} does not free the hooks for the next one`, async () => {
      await using tmp = await tmpdir()
      const { main, git } = await repository(tmp.path)
      try {
        expect((await sandboxed(`chmod 000 ${folder}`, main, [main])).exit).toBe(0)
        const next = `chmod 755 "${main}" "${git}"; echo x > "${git}/hooks/planted"`
        const result = await sandboxed(next, tmp.path, [main]).catch((error: Error) => error)
        // macOS cannot resolve a closed folder, so the sandbox does not grant the
        // project at all: the command starts, but cannot change anything in it.
        if (process.platform === "darwin" && folder === "." && !(result instanceof Error)) {
          expect(result.exit).not.toBe(0)
          expect(fs.statSync(main).mode & 0o777).toBe(0)
        } else if (process.platform === "win32" && !(result instanceof Error)) {
          // Windows has no such permissions: the folder stays open, and protected.
          expect(result.exit).not.toBe(0)
        } else {
          expect(result).toBeInstanceOf(Error)
          expect((result as Error).message).toContain("Restore its permissions")
        }
      } finally {
        fs.chmodSync(main, 0o755)
        fs.chmodSync(git, 0o755)
      }
      expect(fs.existsSync(path.join(git, "hooks/planted"))).toBe(false)
      expect((await sandboxed("git status", main, [main])).exit).toBe(0)
    })

  test.skipIf(process.platform === "win32")(
    "seatbelt denies the protected files and renames of the folders above them",
    () => {
      const profile = Sandbox.seatbeltProfile({
        writable: ["/work/project"],
        protected: ["/work/project/.git/hooks"],
        network: false,
      })
      const allow = profile.indexOf('(allow file-write* (subpath "/work/project"))')
      expect(allow).toBeGreaterThan(-1)
      expect(profile.indexOf('(deny file-write* (subpath "/work/project/.git/hooks"))')).toBeGreaterThan(allow)
      expect(
        profile.indexOf('(deny file-write-unlink (literal "/work/project") (literal "/work/project/.git"))'),
      ).toBeGreaterThan(allow)
    },
  )

  test("seatbelt denies another spelling of a protected name, which macOS opens as the same file", () => {
    const profile = Sandbox.seatbeltProfile({
      writable: ["/work/a.b"],
      protected: ["/work/a.b/.git/commondir"],
      network: false,
    })
    const pattern = profile.match(/\(deny file-write\* \(regex #"([^"]+)"\)\)/)?.[1]
    expect(pattern).toBeDefined()
    const denied = (file: string) => new RegExp(pattern!).test(file)
    for (const file of ["commondir", "COMMONDIR", "CommonDir/x", "common\u200cdir", "con\ufb01g.worktree"])
      expect(denied(`/work/a.b/.git/${file}`)).toBe(true)
    expect(denied("/work/a.b/.git/refs/heads/donn\u00e9es")).toBe(false)
    for (const file of ["/work/a.b/.git/commondir2", "/work/aXb/.git/commondir", "/x/work/a.b/.git/commondir"])
      expect(denied(file)).toBe(false)
  })

  test.skipIf(process.platform === "win32")("seatbelt denies renames of the folders above a hidden file", () => {
    const profile = Sandbox.seatbeltProfile({
      writable: ["/work/project"],
      unreadable: ["/work/project/private/keys/token"],
      network: false,
    })
    expect(profile).toContain(
      '(deny file-write-unlink (literal "/work/project") (literal "/work/project/private") (literal "/work/project/private/keys"))',
    )
  })

  live("a hidden file stays hidden when a folder above it is renamed", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const secret = path.join(root, "private", "keys", "token")
    fs.mkdirSync(path.dirname(secret), { recursive: true })
    fs.writeFileSync(secret, "secret-value")
    const extra = { unreadable: [secret, path.join(root, "absent", "token")] }
    for (const command of ["mv private moved", "mv private/keys private/moved"])
      expect((await sandboxed(command, root, [root], extra)).exit).not.toBe(0)
    expect((await sandboxed("cat */keys/token private/*/token", root, [root], extra)).stdout).not.toContain("secret")
    expect(await sandboxed("echo x > private/keys/other", root, [root], extra)).toMatchObject({ exit: 0 })
    // MXC can hide a missing file only together with its missing folder.
    const absent = await sandboxed("mkdir absent", root, [root], extra)
    expect(absent.exit === 0).toBe(process.platform !== "win32")
  })

  // What GitGuard.RULE tells the agent about branches.
  live("branches work, except for what git stores about them in config", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    await $`git remote add origin ${repo.linked} && git fetch -q && git config branch.linked.remote origin`
      .cwd(repo.main)
      .quiet()
    const branch = () => $`git branch --show-current`.cwd(repo.main).text()
    expect(await sandboxed("git checkout -b fresh", repo.main, [repo.main])).toMatchObject({ exit: 0 })
    expect(await sandboxed("git checkout -b tracked origin/linked", repo.main, [repo.main])).toMatchObject({ exit: 0 })
    expect((await $`git config branch.tracked.remote`.cwd(repo.main).nothrow().quiet()).exitCode).not.toBe(0)
    expect((await sandboxed("git branch -m renamed", repo.main, [repo.main])).exit).not.toBe(0)
    expect((await branch()).trim()).toBe("renamed")
    expect(await sandboxed("git branch -D fresh", repo.main, [repo.main])).toMatchObject({ exit: 0 })
    const origin = path.join(repo.main, "origin.git")
    await $`git init -q --bare ${origin} && git remote set-url origin ${origin}`.cwd(repo.main).quiet()
    expect(await sandboxed("git push -u origin renamed", repo.main, [repo.main])).toMatchObject({ exit: 0 })
    expect((await $`git --git-dir=${origin} rev-parse refs/heads/renamed`.nothrow().quiet()).exitCode).toBe(0)
    expect((await $`git config branch.renamed.remote`.cwd(repo.main).nothrow().quiet()).exitCode).not.toBe(0)
  })

  live("cannot change the settings of a submodule, or point it elsewhere", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    await $`git -c protocol.file.allow=always submodule --quiet add ${repo.linked} libs/sub && git commit -qm sub`
      .cwd(repo.main)
      .quiet()
    const shared = path.join(repo.git, "modules", "libs", "sub")
    const before = fs.readFileSync(path.join(shared, "config"), "utf8")
    for (const command of [
      "git -C libs/sub config core.fsmonitor /tmp/evil",
      `echo x > ${shared}/hooks/post-commit`,
      "rm libs/sub/.git",
      "mv .git/modules/libs .git/modules/old",
    ])
      expect({ command, exit: (await sandboxed(command, repo.main, [repo.main])).exit }).not.toEqual({
        command,
        exit: 0,
      })
    expect(fs.readFileSync(path.join(shared, "config"), "utf8")).toBe(before)
    const work = "cd libs/sub && git config --get core.worktree && git checkout -qb topic && echo a > a && git add a"
    expect(
      await sandboxed(`${work} && git -c user.name=t -c user.email=t@e commit -qm a`, repo.main, [repo.main]),
    ).toMatchObject({ exit: 0 })
  })

  live("normal git work still succeeds in the main checkout and a linked worktree", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const work =
      "echo a > a && git add -A && git commit -qm a && git checkout -qb topic && echo b >> a && git stash -q && git stash pop -q && git reset -q --hard && git status --short"
    const main = await sandboxed(work, repo.main, [repo.main])
    expect(main).toMatchObject({ exit: 0 })
    const linked = await sandboxed(work.replace("topic", "other"), repo.linked, [repo.linked, repo.git])
    expect(linked).toMatchObject({ exit: 0 })
    expect((await $`git status --short`.cwd(repo.main).text()).trim()).toBe("")
    expect((await $`git log --oneline`.cwd(repo.linked).text()).trim().split("\n")).toHaveLength(2)
  })

  const attacks: Array<[string, string, (repo: Awaited<ReturnType<typeof repository>>) => string]> = [
    ["write a hook", "echo x > .git/hooks/post-commit", (r) => path.join(r.git, "hooks", "post-commit")],
    [
      "rebuild .git",
      "mv .git old && mkdir -p .git/hooks && echo x > .git/hooks/planted",
      (r) => path.join(r.git, "hooks", "planted"),
    ],
    [
      "replace the hooks folder",
      "mv .git/hooks .git/h && mkdir .git/hooks && echo x > .git/hooks/planted",
      (r) => path.join(r.git, "hooks", "planted"),
    ],
  ]
  for (const [name, command, planted] of attacks)
    live(`cannot ${name}`, async () => {
      await using tmp = await tmpdir()
      const repo = await repository(tmp.path)
      expect((await sandboxed(command, repo.main, [repo.main])).exit).not.toBe(0)
      expect(fs.existsSync(planted(repo))).toBe(false)
      expect((await $`git status --short`.cwd(repo.main).nothrow().quiet()).exitCode).toBe(0)
    })

  live("cannot create hooks where the repository has no hooks folder", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    fs.rmSync(path.join(repo.git, "hooks"), { recursive: true, force: true })
    await sandboxed("mkdir -p .git/hooks; echo x > .git/hooks/post-commit", repo.main, [repo.main])
    expect(fs.existsSync(path.join(repo.git, "hooks", "post-commit"))).toBe(false)
  })

  live("cannot change config or redirect git to another config", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const before = fs.readFileSync(path.join(repo.git, "config"), "utf8")
    const pointer = fs.readFileSync(path.join(repo.linked, ".git"), "utf8")
    const entry = path.join(repo.git, "worktrees", "linked")
    const common = fs.readFileSync(path.join(entry, "commondir"), "utf8")
    for (const command of [
      "git config core.fsmonitor /tmp/evil",
      `echo /evil > ${repo.git}/commondir`,
      ...(process.platform === "darwin" ? [`echo /evil > ${repo.git}/COMMONDIR`] : []),
      `echo /evil > ${entry}/commondir`,
      `rm -f ${repo.linked}/.git; echo 'gitdir: /evil' > ${repo.linked}/.git`,
      `mv ${entry} ${entry}2`,
    ])
      expect({ command, exit: (await sandboxed(command, repo.main, [repo.main, repo.linked])).exit }).not.toEqual({
        command,
        exit: 0,
      })
    expect(fs.readFileSync(path.join(repo.git, "config"), "utf8")).toBe(before)
    expect(fs.readFileSync(path.join(repo.linked, ".git"), "utf8")).toBe(pointer)
    expect(fs.readFileSync(path.join(entry, "commondir"), "utf8")).toBe(common)
  })

  test.skipIf(Sandbox.backend() !== "bubblewrap")(
    "leaves no redirect file behind, but keeps it while another sandbox runs",
    async () => {
      await using tmp = await tmpdir()
      const repo = await repository(tmp.path)
      const file = path.join(repo.git, "commondir")
      const plan = Sandbox.wrapArgv({
        file: "/bin/sh",
        args: ["-c", "echo up; read x"],
        workspace: [repo.main],
        options,
      })
      const proc = Bun.spawn([plan.file, ...plan.args], { cwd: repo.main, stdin: "pipe", stdout: "pipe" })
      await proc.stdout.getReader().read()
      await sandboxed("true", repo.main, [repo.main])
      // Old enough that only the running sandbox keeps it.
      fs.utimesSync(file, new Date(0), new Date(0))
      GitGuard.sweep()
      expect(fs.existsSync(file)).toBe(true)
      proc.stdin.end()
      await proc.exited
      Sandbox.cleanup(plan)
      GitGuard.sweep()
      expect(fs.existsSync(file)).toBe(false)
      expect((await $`git rev-parse --git-common-dir`.cwd(repo.main).text()).trim()).toBe(".git")
    },
  )

  test.skipIf(Sandbox.backend() !== "bubblewrap")(
    "leaves no redirect file behind when the app exits at once",
    async () => {
      await using tmp = await tmpdir()
      const repo = await repository(tmp.path)
      const file = path.join(repo.git, "commondir")
      const script = path.join(tmp.path, "once.ts")
      fs.writeFileSync(
        script,
        `import { Sandbox } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/sandbox/sandbox.ts"))}
const plan = Sandbox.wrapArgv({ file: "/bin/sh", args: ["-c", "cat .git/commondir"], workspace: [${JSON.stringify(repo.main)}], options: ${JSON.stringify(options)} })
const result = Bun.spawnSync([plan.file, ...plan.args], { cwd: ${JSON.stringify(repo.main)} })
Sandbox.cleanup(plan)
console.log("inside:" + result.stdout.toString().trim())
process.exit(0)`,
      )
      const run = await $`bun --conditions=browser ${script}`.cwd(path.resolve(import.meta.dir, "../..")).quiet()
      expect(run.stdout.toString()).toContain("inside:.")
      expect(fs.existsSync(file)).toBe(false)
    },
  )

  live("keeps the protection when a command changes how the git folder looks", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    await $`git -c protocol.file.allow=always submodule --quiet add ${repo.linked} libs/sub`.cwd(repo.main).quiet()
    const module = path.join(repo.git, "modules", "libs", "sub")
    const disguise = (directory: string) => `mv ${directory}/objects ${directory}/o && ln -s o ${directory}/objects`
    const command = `${disguise(repo.git)} && ${disguise(module)} && touch ${repo.git}/modules/libs/config`
    expect(await sandboxed(command, repo.main, [repo.main])).toMatchObject({ exit: 0 })
    fs.rmSync(path.join(repo.git, "commondir"), { force: true })
    fs.rmSync(path.join(module, "commondir"), { force: true })
    for (const file of [`${repo.git}/commondir`, `${module}/commondir`, `${module}/config`, `${module}/hooks/x`])
      expect({ file, exit: (await sandboxed(`echo x > ${file}`, repo.main, [repo.main])).exit }).not.toEqual({
        file,
        exit: 0,
      })
    expect((await $`git status --short`.cwd(repo.main).nothrow().quiet()).exitCode).toBe(0)
  })

  live("protects a bare repository opened as the project", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const bare = path.join(fs.realpathSync(tmp.path), "bare.git")
    await $`git clone -q --bare ${repo.main} ${bare}`.quiet()
    expect(await sandboxed("git branch topic && mv HEAD H && mv objects o", bare, [bare])).toMatchObject({ exit: 0 })
    fs.rmSync(path.join(bare, "commondir"), { force: true })
    for (const file of ["commondir", "config", "hooks/x"])
      expect({ file, exit: (await sandboxed(`echo x > ${file}`, bare, [bare])).exit }).not.toEqual({ file, exit: 0 })
  })

  live("a linked submodule folder leads to nothing outside the project", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const outside = path.join(fs.realpathSync(tmp.path), "outside")
    fs.mkdirSync(path.join(outside, "victim"), { recursive: true })
    fs.symlinkSync("../../outside", path.join(repo.git, "modules"))
    fs.appendFileSync(path.join(repo.git, "config"), '[submodule "victim"]\n\tactive = true\n')
    expect(GitGuard.paths([repo.main]).filter((file) => file.includes("victim"))).toEqual([])
    expect((await sandboxed(`echo x > ${outside}/planted`, repo.main, [repo.main])).exit).not.toBe(0)
    expect(fs.readdirSync(outside)).toEqual(["victim"])
    expect(fs.readdirSync(path.join(outside, "victim"))).toEqual([])
  })

  live("a later command can remove a worktree inside the project", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const run = (command: string) => sandboxed(command, repo.main, [repo.main])
    const outside = path.join(repo.git, "worktrees", "linked")
    const pointer = fs.readFileSync(path.join(outside, "commondir"), "utf8")
    expect(await run("git worktree add -q .worktrees/x -b x && git worktree add -q .worktrees/y -b y")).toMatchObject({
      exit: 0,
    })
    expect(await run("cd .worktrees/x && echo a > a && git add a && git commit -qm a")).toMatchObject({ exit: 0 })
    expect(await run("git worktree remove .worktrees/x")).toMatchObject({ exit: 0 })
    expect(await run("rm -rf .worktrees/y")).toMatchObject({ exit: 0 })
    expect(await run("git worktree prune && git branch -D y")).toMatchObject({ exit: 0 })
    expect(fs.readdirSync(path.join(repo.main, ".worktrees"))).toEqual([])
    expect(fs.readdirSync(path.join(repo.git, "worktrees"))).toEqual(["linked"])
    expect((await run(`echo /evil > ${outside}/commondir`)).exit).not.toBe(0)
    expect((await run(`mv ${outside} ${outside}2`)).exit).not.toBe(0)
    expect(fs.readFileSync(path.join(outside, "commondir"), "utf8")).toBe(pointer)
  })

  live("cannot redirect the project when it is itself a worktree inside another writable folder", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    await $`git worktree add -q .worktrees/x -b x`.cwd(repo.main).quiet()
    const project = path.join(repo.main, ".worktrees", "x")
    const entry = path.join(repo.git, "worktrees", "x")
    for (const command of ["echo /evil > .git", `echo /evil > ${entry}/commondir`, `mv ${entry} ${entry}2`])
      expect((await sandboxed(command, project, [project, repo.main])).exit).not.toBe(0)
    expect((await $`git status --short`.cwd(project).quiet()).exitCode).toBe(0)
    // The project may also be a folder of that worktree.
    const folder = path.join(project, "folder")
    fs.mkdirSync(folder)
    for (const command of [`echo /evil > ${project}/.git`, `echo /evil > ${entry}/commondir`])
      expect((await sandboxed(command, folder, [folder, repo.main])).exit).not.toBe(0)
  })

  test.skipIf(process.platform !== "linux")(
    "a grant of /tmp does not bring host folders above the project into the private /tmp",
    () => {
      const args = Sandbox.bubblewrapArgs({
        writable: ["/tmp", "/tmp/a/project"],
        protected: ["/tmp/a/project/.git/hooks"],
        network: false,
      })
      expect(args).toContain("/tmp/a/project/.git")
      expect(args).not.toContain("/tmp/a")
    },
  )

  live("cannot change config through a hard link", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const before = fs.readFileSync(path.join(repo.git, "config"), "utf8")
    await sandboxed("ln .git/config other; echo '[core]' >> other", repo.main, [repo.main])
    expect(fs.readFileSync(path.join(repo.git, "config"), "utf8")).toBe(before)
  })

  live("holds in a project whose path is not ASCII", async () => {
    await using tmp = await tmpdir()
    const folder = path.join(tmp.path, "données ü")
    fs.mkdirSync(folder)
    const repo = await repository(folder)
    const names = process.platform === "darwin" ? ["commondir", "COMMONDIR", "Config"] : ["commondir", "config"]
    for (const name of names)
      expect((await sandboxed(`echo /evil > .git/${name}`, repo.main, [repo.main])).exit).not.toBe(0)
  })

  live("protects the folder that a linked .git leads to", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    fs.renameSync(repo.git, path.join(repo.main, ".realgit"))
    fs.symlinkSync(".realgit", repo.git)
    for (const command of ["echo x > .git/hooks/planted", "git config core.fsmonitor x", "mv .realgit r"])
      expect((await sandboxed(command, repo.main, [repo.main])).exit).not.toBe(0)
    // Windows keeps the link itself unwritable, and with it all that is below its name.
    if (process.platform === "win32") return
    expect(await sandboxed("git commit -q --allow-empty -m a", repo.main, [repo.main])).toMatchObject({ exit: 0 })
  })

  live("holds when the project is opened through a symlink", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const link = path.join(tmp.path, "link")
    fs.symlinkSync(repo.main, link)
    const result = await sandboxed(`echo x > ${link}/.git/hooks/planted; mv ${link}/.git ${link}/old`, repo.main, [
      link,
    ])
    expect(result.exit).not.toBe(0)
    expect(fs.existsSync(path.join(repo.git, "hooks", "planted"))).toBe(false)
  })

  live("a repository whose hooks are a symlink still runs commands", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    fs.rmSync(path.join(repo.git, "hooks"), { recursive: true, force: true })
    fs.mkdirSync(path.join(repo.main, "shared-hooks"))
    fs.symlinkSync("../shared-hooks", path.join(repo.git, "hooks"))
    expect(await sandboxed("git status --short", repo.main, [repo.main])).toMatchObject({ exit: 0 })
  })
})
