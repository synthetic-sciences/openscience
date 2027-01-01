import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Sandbox } from "../../src/sandbox/sandbox"
import { tmpdir } from "../fixture/fixture"

const options = { enabled: true, network: "deny", onUnavailable: "error" } as const
const live = test.skipIf(!Sandbox.available())
const windows = process.platform === "win32"
/** For tests that take permissions away, which does not stop root. Windows has no such permissions. */
const user = test.skipIf(!Sandbox.available() || windows || process.getuid?.() === 0)
const linux = test.skipIf(Sandbox.backend() !== "bubblewrap")

afterEach(() => RunPaths.reset())

/** A folder tree from a list of files; a name that ends in "/" is a folder. */
async function tree(names: string[]) {
  const tmp = await tmpdir()
  const root = fs.realpathSync(tmp.path)
  const at = (value: string) => path.join(root, value)
  for (const name of names) {
    fs.mkdirSync(name.endsWith("/") ? at(name) : path.dirname(at(name)), { recursive: true })
    if (!name.endsWith("/")) fs.writeFileSync(at(name), `content of ${name}\n`)
  }
  return {
    root,
    at,
    text: (value: string) => fs.readFileSync(at(value), "utf8"),
    [Symbol.asyncDispose]: () => tmp[Symbol.asyncDispose](),
  }
}

type Grants = { workspace: string[]; readable?: string[]; options?: Sandbox.Options }

async function run(input: string, cwd: string, grants: Grants) {
  // The shell removes a backslash, so a Windows path would name no file.
  const command = input.replace(/[A-Z]:\\[^\s"';&]*/g, (file) => file.replaceAll("\\", "/"))
  const plan = Sandbox.plan({ command, shell: "/bin/sh", cwd, options, ...grants })
  try {
    const proc = Bun.spawn([plan.file, ...(plan.args ?? [])], { cwd, stdout: "pipe", stderr: "pipe" })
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

/** Run each command alone, and expect every one to fail as a command: a
 * sandbox that cannot start would otherwise look like a refusal. */
async function refused(commands: string[], cwd: string, grants: Grants) {
  for (const command of commands) {
    const result = await run(`echo started; ${command}`, cwd, grants)
    expect({ command, stdout: result.stdout.split("\n")[0], stderr: result.stderr }).toMatchObject({
      command,
      stdout: "started",
    })
    expect({ command, exit: result.exit }).not.toEqual({ command, exit: 0 })
  }
}

describe("hide", () => {
  live("a hidden folder in a writable one cannot be read, moved or written", async () => {
    await using t = await tree(["run/a/private/note", "run/a/open"])
    RunPaths.set({ "read-write": ["run"], hide: ["run/a/private"] }, t.root)
    const grants = { workspace: [t.at("run")] }
    await refused(
      ["cat a/private/note", "mv a b", "mv a/private a/p", "rm -rf a/private", "echo x > a/private/new"],
      t.at("run"),
      grants,
    )
    expect(await run("echo x > a/beside && cat a/open", t.at("run"), grants)).toMatchObject({ exit: 0 })
    expect((await run("cat */*/note; ls -R", t.at("run"), grants)).stdout).not.toContain("note")
    expect(t.text("run/a/private/note")).toContain("content of")
    expect(fs.readdirSync(t.at("run/a/private"))).toEqual(["note"])
  })

  live("a hidden file is unreadable and stays as it was", async () => {
    await using t = await tree(["run/secret", "run/open"])
    RunPaths.set({ "read-write": ["run"], hide: ["run/secret"] }, t.root)
    const grants = { workspace: [t.at("run")] }
    await refused(["mv secret s", "echo x > secret", "mv open secret"], t.at("run"), grants)
    expect((await run("cat secret; cp secret copy; cat copy", t.at("run"), grants)).stdout).not.toContain("content")
    expect(t.text("run/secret")).toContain("content of")
  })

  live("wins over a read-write path and an approved folder inside it", async () => {
    await using t = await tree(["run/private/deep/note", "run/private/other/note"])
    RunPaths.set({ "read-write": ["run", "run/private/deep"], hide: ["run/private"] }, t.root)
    const grants = {
      workspace: [t.at("run"), t.at("run/private/deep"), t.at("run/private/other")],
      readable: [t.at("run/private/other")],
    }
    await refused(["cat private/deep/note", "cat private/other/note", "echo x > private/deep/new"], t.at("run"), grants)
  })

  live("applies inside a folder that is only readable", async () => {
    await using t = await tree(["data/private/note", "data/open", "work/"])
    RunPaths.set({ read: ["data"], hide: ["data/private"] }, t.root)
    const grants = { workspace: [t.at("work")], readable: [t.at("data")] }
    expect(await run(`cat ${t.at("data/open")}`, t.at("work"), grants)).toMatchObject({ exit: 0 })
    await refused([`cat ${t.at("data/private/note")}`], t.at("work"), grants)
  })

  live("a hidden path that is missing or leads elsewhere stops the process", async () => {
    await using t = await tree(["run/private/note", "run/secret", "run/pub/"])
    RunPaths.set({ "read-write": ["run"], hide: ["run/private", "run/secret"] }, t.root)
    const start = () =>
      Sandbox.plan({ command: "true", shell: "/bin/sh", cwd: t.root, options, workspace: [t.at("run")] })
    const stops = (name: string) => {
      expect(start).toThrow(Sandbox.UnavailableError)
      expect(start).toThrow(t.at(name))
    }
    fs.rmSync(t.at("run/private"), { recursive: true })
    stops("run/private")
    fs.symlinkSync("pub", t.at("run/private"))
    stops("run/private")
    fs.unlinkSync(t.at("run/private"))
    const grants = { workspace: [t.at("run")] }
    // Once it is back it is hidden, also when it is a file where a folder was.
    fs.writeFileSync(t.at("run/private"), "again")
    await refused(["cat private | grep again"], t.at("run"), grants)
    fs.unlinkSync(t.at("run/private"))
    fs.mkdirSync(t.at("run/private"))
    fs.writeFileSync(t.at("run/private/note"), "again")
    await refused(["cat private/note"], t.at("run"), grants)
    fs.rmSync(t.at("run/secret"))
    stops("run/secret")
    fs.writeFileSync(t.at("run/secret"), "again")
    await refused(["cat secret | grep again"], t.at("run"), grants)
  })

  live("the private temp folder works even inside a hidden or read-only folder", async () => {
    await using t = await tree(["tmp/note", "work/"])
    const before = process.env.TMPDIR
    process.env.TMPDIR = t.at("tmp")
    try {
      for (const rule of ["hide", "read"] as const) {
        RunPaths.reset()
        RunPaths.set({ [rule]: ["tmp"] }, t.root)
        const grants = { workspace: [t.at("work")], readable: [t.at("tmp")] }
        expect(await run('echo x > "$TMPDIR/f" && cat "$TMPDIR/f"', t.at("work"), grants)).toMatchObject({
          exit: 0,
          stdout: "x\n",
        })
        await refused([`echo x > ${t.at("tmp/new")}`], t.at("work"), grants)
        const read = await run(`cat ${t.at("tmp/note")}`, t.at("work"), grants)
        expect(read.stdout.includes("content")).toBe(rule === "read")
      }
    } finally {
      if (before === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = before
    }
  })
})

describe("read and read-write", () => {
  live("a read-only file in a writable folder can be read, not changed or moved away", async () => {
    await using t = await tree(["run/a/config", "run/a/other"])
    RunPaths.set({ "read-write": ["run"], read: ["run/a/config"] }, t.root)
    const grants = { workspace: [t.at("run")] }
    expect(await run("cat a/config && echo x > a/new", t.at("run"), grants)).toMatchObject({ exit: 0 })
    await refused(
      ["echo x > a/config", "mv a/other a/config", "rm -f a/config", "mv a b", "chmod 777 a/config"],
      t.at("run"),
      grants,
    )
    expect(t.text("run/a/config")).toBe("content of run/a/config\n")
  })

  live("the most specific rule decides at every depth", async () => {
    await using t = await tree(["run/data/mid/out/deep/locked", "run/data/x"])
    RunPaths.set({ "read-write": ["run", "run/data/mid/out"], read: ["run/data", "run/data/mid/out/deep"] }, t.root)
    // A caller that has only the outer folder gets the same rules.
    for (const workspace of [[t.at("run/data/mid/out"), t.at("run")], [t.at("run")]]) {
      const grants = { workspace }
      expect(await run("echo x > new && echo x > data/mid/out/new", t.at("run"), grants)).toMatchObject({ exit: 0 })
      await refused(
        [
          "echo x > data/x",
          "echo x > data/mid/new",
          "echo x > data/mid/out/deep/locked",
          "mv data/mid/out data/mid/o",
          "mv data/mid/out out",
          "mv data d",
        ],
        t.at("run"),
        grants,
      )
    }
  })

  live("a read-write folder or file in a read-only folder is writable, and the folder is not", async () => {
    await using t = await tree(["data/out/x", "data/log", "data/set", "work/"])
    RunPaths.set({ read: ["data"], "read-write": ["data/out", "data/log"] }, t.root)
    const grants = { workspace: [t.at("work"), t.at("data/out"), t.at("data/log")], readable: [t.at("data")] }
    expect(await run("cat set && echo x > out/new && echo x > log", t.at("data"), grants)).toMatchObject({ exit: 0 })
    expect(t.text("data/log")).toBe("x\n")
    // Windows lets a command delete a file that it may write.
    const remove = windows ? [] : ["rm -f log"]
    await refused(["echo x > set", "echo x > new", "mv out ../work/out", ...remove], t.at("data"), grants)
  })

  live("a read-only parent leaves the project writable, with its git settings still protected", async () => {
    await using t = await tree(["run/7/wt/.git/hooks/", "run/7/wt/.git/objects/", "run/7/wt/.git/HEAD", "run/7/x"])
    fs.writeFileSync(t.at("run/7/wt/.git/config"), "")
    RunPaths.set({ "read-write": ["run"], read: ["run/7"] }, t.root)
    RunPaths.own([t.at("run/7/wt")])
    for (const workspace of [[t.at("run/7/wt")], [t.at("run"), t.at("run/7/wt")]]) {
      const grants = { workspace, readable: [t.at("run/7")] }
      expect(await run("echo x > new && echo x > .git/MERGE_MSG", t.at("run/7/wt"), grants)).toMatchObject({ exit: 0 })
      await refused(
        ["echo x > ../x", "echo x > .git/hooks/planted", "mv .git g", "mv ../wt ../w"],
        t.at("run/7/wt"),
        grants,
      )
    }
  })

  live("a read-only git folder gets no placeholder files", async () => {
    await using t = await tree(["work/.git/objects/", "work/.git/HEAD"])
    RunPaths.set({ read: ["work/.git"] }, t.root)
    await refused(["echo x > .git/config"], t.at("work"), { workspace: [t.at("work")] })
    expect(fs.readdirSync(t.at("work/.git")).toSorted()).toEqual(["HEAD", "objects"])
  })

  live("a rule inside .git opens nothing that is closed without it", async () => {
    const files = [".git/objects/", ".git/HEAD", ".git/hooks/x", ".git/config"]
    for (const rules of [
      { read: [".git/hooks"] },
      { read: [".git/config"] },
      { hide: [".git/hooks"] },
      { read: [".git"], "read-write": [".git/hooks", ".git/config"] },
    ]) {
      await using t = await tree(files.map((name) => `work/${name}`))
      RunPaths.reset()
      RunPaths.set(rules, t.at("work"))
      await refused(
        ["hooks/planted", "config", "commondir"].map((name) => `echo x > .git/${name}`),
        t.at("work"),
        { workspace: [t.at("work")] },
      )
    }
  })

  live("an approved folder or allowWrite does not make a read path writable", async () => {
    await using t = await tree(["data/sub/x", "data/x", "work/"])
    RunPaths.set({ read: ["data"] }, t.root)
    const grants = {
      workspace: [t.at("work"), t.at("data/sub")],
      readable: [t.at("data")],
      options: { ...options, allowWrite: [t.at("data"), t.at("data/sub")] },
    }
    expect(await run("cat sub/x", t.at("data"), grants)).toMatchObject({ exit: 0 })
    await refused(["echo x > x", "echo x > sub/x"], t.at("data"), grants)
    // Approving a folder above it changes nothing either.
    const above = { workspace: [t.at("work"), t.root] }
    await refused(["echo x > x", "echo x > sub/x", "mv ../data ../d"], t.at("data"), above)
  })

  live("a command cannot redirect a later command's folder with a link", async () => {
    await using t = await tree(["run/a/out/", "outside/note"])
    RunPaths.set({ "read-write": ["run", "run/a/out"] }, t.root)
    const grants = { workspace: [t.at("run"), t.at("run/a/out")] }
    // Windows lets it move the folder, so there only the next check counts.
    if (!windows) await refused(["mv a b", "mv a/out a/o", "rmdir a/out"], t.at("run"), grants)
    // Should it be redirected all the same, no process starts.
    fs.renameSync(t.at("run/a"), t.at("run/b"))
    fs.mkdirSync(t.at("run/a"))
    fs.symlinkSync(t.at("outside"), t.at("run/a/out"))
    expect(() => Sandbox.plan({ command: "true", shell: "/bin/sh", cwd: t.root, options, ...grants })).toThrow(
      Sandbox.UnavailableError,
    )
  })

  live("a read path that is missing or replaced by a link stops the process", async () => {
    await using t = await tree(["run/config", "run/dir/x", "other"])
    const grants = { workspace: [t.at("run")] }
    const plan = () => Sandbox.plan({ command: "true", shell: "/bin/sh", cwd: t.at("run"), options, ...grants })
    const wrap = () => Sandbox.wrapArgv({ file: "/bin/sh", args: ["-c", "true"], options, ...grants })
    RunPaths.set({ read: ["run/config"] }, t.root)
    expect(await run("true", t.at("run"), grants)).toMatchObject({ exit: 0 })
    fs.rmSync(t.at("run/config"))
    for (const start of [plan, wrap]) expect(start).toThrow(Sandbox.UnavailableError)
    fs.symlinkSync(t.at("other"), t.at("run/config"))
    for (const start of [plan, wrap]) expect(start).toThrow(t.at("run/config"))
  })
})

describe("a folder that a command makes unsearchable", () => {
  const modes = async (root: string, folder: string, grants: Grants) => {
    const start = () => Sandbox.plan({ command: "true", shell: "/bin/sh", cwd: root, options, ...grants })
    expect(await run(`chmod 000 "${folder}"`, root, grants)).toMatchObject({ exit: 0 })
    try {
      expect(start).toThrow(Sandbox.UnavailableError)
    } finally {
      fs.chmodSync(folder, 0o755)
    }
    expect(await run("true", root, grants)).toMatchObject({ exit: 0 })
  }

  user("does not lift a rule on a path in it", async () => {
    await using t = await tree(["run/a/private/note", "run/a/secret", "run/a/config", "run/a/out/"])
    const grants = { workspace: [t.at("run")] }
    for (const [rule, name] of [
      ["hide", "private"],
      ["hide", "secret"],
      ["read", "config"],
      ["read-write", "out"],
    ] as const) {
      RunPaths.reset()
      RunPaths.set({ [rule]: [`run/a/${name}`] }, t.root)
      for (const folder of ["run/a", "run"]) await modes(t.root, t.at(folder), grants)
    }
  })

  user("does not uncover a private sign-in file either", async () => {
    await using t = await tree(["run/a/token", "other"])
    RunPaths.set({ read: ["other"] }, t.root)
    const unreadable = [t.at("run/a/token")]
    const start = () =>
      Sandbox.plan({ command: "true", shell: "/bin/sh", cwd: t.root, workspace: [t.at("run")], unreadable, options })
    fs.chmodSync(t.at("run/a"), 0)
    try {
      expect(start).toThrow(Sandbox.UnavailableError)
    } finally {
      fs.chmodSync(t.at("run/a"), 0o755)
    }
  })

  live("does not lift a rule while another command keeps changing it", async () => {
    await using t = await tree(["run/a/private/note", "run/a/secret", "run/a/config"])
    RunPaths.set({ "read-write": ["run"], hide: ["run/a/private", "run/a/secret"], read: ["run/a/config"] }, t.root)
    const grants = { workspace: [t.at("run")] }
    const loop = Sandbox.plan({
      command: "while :; do chmod 000 a; chmod 755 a; done",
      shell: "/bin/sh",
      cwd: t.at("run"),
      options,
      ...grants,
    })
    const background = Bun.spawn([loop.file, ...loop.args!], { cwd: t.at("run"), stdout: "ignore", stderr: "ignore" })
    try {
      const tries = Array.from({ length: 5 }, () => "cat a/private/note a/secret; echo x > a/config").join("; ")
      for (let i = 0; i < 40; i++) {
        // Not starting at all is a right answer here.
        const result = await run(tries, t.at("run"), grants).catch((error) => {
          if (!(error instanceof Sandbox.UnavailableError)) throw error
          return { stdout: "" }
        })
        expect(result.stdout).not.toContain("content")
      }
    } finally {
      background.kill()
      await background.exited
      Sandbox.cleanup(loop)
      fs.chmodSync(t.at("run/a"), 0o755)
    }
    expect(t.text("run/a/config")).toBe("content of run/a/config\n")
  })

  test.skipIf(windows)("seatbelt keeps the rules it was given when a folder cannot be searched", async () => {
    await using t = await tree(["run/a/private/note"])
    const policy = () =>
      Sandbox.seatbeltProfile({
        writable: [t.at("run")],
        unreadable: [t.at("run/a/private")],
        network: false,
        run: { limits: [{ path: t.at("run"), write: true }], hidden: [], links: [], temporary: t.at("tmp") },
      })
    const before = policy()
    expect(before).toContain(`(deny file-read* (subpath "${t.at("run/a/private")}")`)
    fs.chmodSync(t.at("run/a"), 0)
    try {
      expect(policy()).toBe(before)
    } finally {
      fs.chmodSync(t.at("run/a"), 0o755)
    }
  })
})

describe("a path typed through a symlink", () => {
  live("works for extra folders and holds for limits at both spellings", async () => {
    await using t = await tree(["real/in/x", "real/in/config", "real/in/private/note", "real/set/x", "work/"])
    // Two links, one relative with a "..".
    fs.symlinkSync("work/../second", t.at("first"))
    fs.symlinkSync(t.at("real"), t.at("second"))
    RunPaths.set(
      { "read-write": ["first/in"], read: ["real/in/config", "real/set"], hide: ["real/in/private"] },
      t.root,
    )
    const grants = { workspace: [t.at("work"), t.at("real/in")], readable: [t.at("real/set")] }
    for (const base of ["first", "second", "real"].map(t.at)) {
      const open = `cat ${base}/set/x ${base}/in/config && echo x > ${base}/in/new`
      expect(await run(open, t.at("work"), grants)).toMatchObject({ exit: 0 })
      await refused(
        [
          `cat ${base}/in/private/note`,
          `echo x > ${base}/in/config`,
          `echo x > ${base}/set/x`,
          `mv ${base}/in/private ${base}/in/p`,
        ],
        t.at("work"),
        grants,
      )
    }
  })

  live("an extra folder works when the link lies in a folder of the run", async () => {
    await using t = await tree(["real/config", "real/private/note", "work/"])
    fs.symlinkSync("../real", t.at("work/link"))
    RunPaths.set({ "read-write": ["work/link"], read: ["real/config"], hide: ["real/private"] }, t.root)
    const grants = { workspace: [t.at("work"), t.at("work/link")] }
    expect(await run("cat link/config && echo x > link/new", t.at("work"), grants)).toMatchObject({ exit: 0 })
    await refused(["cat link/private/note", "echo x > link/config"], t.at("work"), grants)
  })

  live("a typed path that now leads elsewhere stops the process", async () => {
    await using t = await tree(["real/note", "other/note", "work/"])
    fs.symlinkSync(t.at("real"), t.at("link"))
    RunPaths.set({ "read-write": ["link/note"] }, t.root)
    const start = () =>
      Sandbox.plan({ command: "true", shell: "/bin/sh", cwd: t.root, options, workspace: [t.at("work")] })
    expect(await run("true", t.at("work"), { workspace: [t.at("work")] })).toMatchObject({ exit: 0 })
    fs.unlinkSync(t.at("link"))
    fs.symlinkSync(t.at("other"), t.at("link"))
    expect(start).toThrow(Sandbox.UnavailableError)
    expect(start).toThrow(t.at("link/note"))
  })

  live("limits hold in a project that is opened through a link", async () => {
    await using t = await tree(["real/a/config", "real/a/private/note"])
    fs.symlinkSync(t.at("real"), t.at("link"))
    RunPaths.set({ read: ["real/a/config"], hide: ["real/a/private"] }, t.root)
    RunPaths.own([t.at("link")])
    const grants = { workspace: [t.at("link")] }
    expect(await run(`echo x > ${t.at("link/new")}`, t.at("link"), grants)).toMatchObject({ exit: 0 })
    for (const base of ["link", "real"].map(t.at))
      await refused(
        [`cat ${base}/a/private/note`, `echo x > ${base}/a/config`, `mv ${base}/a ${base}/b`],
        t.at("link"),
        grants,
      )
  })
})

describe("without a sandbox", () => {
  test("a run with paths starts no process, whatever the settings say", async () => {
    await using t = await tree(["data/"])
    const start = (options?: Sandbox.Options) => [
      () => Sandbox.plan({ command: "true", shell: "/bin/sh", cwd: t.root, workspace: [t.root], options }),
      () => Sandbox.wrapArgv({ file: "/bin/sh", args: [], workspace: [t.root], options }),
    ]
    const off: Array<Sandbox.Options | undefined> = [undefined, {}, { enabled: false, onUnavailable: "allow" }]
    const missing = Sandbox.available()
      ? []
      : (["warn", "allow", "error"] as const).map((onUnavailable) => ({ enabled: true, onUnavailable }))
    for (const settings of off) for (const attempt of start(settings)) expect(attempt).not.toThrow()
    RunPaths.set({ read: ["data"] }, t.root)
    for (const settings of [...off, ...missing])
      for (const attempt of start(settings)) {
        expect(attempt).toThrow(Sandbox.UnavailableError)
        expect(attempt).toThrow("--sandbox-hide")
      }
  })
})

describe("policy output", () => {
  linux("a command gets the same arguments with no paths and with an empty record", async () => {
    await using t = await tree(["real/.git/HEAD", "real/.git/objects/", "real/.git/hooks/", "secret"])
    fs.symlinkSync(t.at("real"), t.at("link"))
    const args = () => {
      const plan = Sandbox.wrapArgv({
        file: "/bin/sh",
        args: [],
        workspace: [t.at("link")],
        unreadable: [t.at("secret")],
        options,
      })
      Sandbox.cleanup(plan)
      return plan.args.map((value) => value.replaceAll(plan.temporary!, "TEMP"))
    }
    const before = args()
    RunPaths.set({})
    expect(args()).toEqual(before)
    // The link is a mount of its own then, as it was before this feature.
    expect(before.join(" ")).toContain(`--bind-try ${t.at("real")} ${t.at("link")}`)
    expect(before).not.toContain(path.join(os.homedir()))
  })

  test.skipIf(windows)("seatbelt puts the rules from the outermost path in, then renames, then hidden paths", () => {
    const profile = Sandbox.seatbeltProfile({
      writable: ["/work/run", "/work/run/data/out", "/work/run/data/tmp"],
      unreadable: ["/work/run/private"],
      network: false,
      run: {
        limits: [
          { path: "/work/run/data", write: false },
          { path: "/work/run/data/out", write: true },
          { path: "/work/run/data/tmp", write: true },
          { path: "/work/run/data/out/locked", write: false },
        ],
        hidden: [{ path: "/work/run/private", folder: true }],
        links: [],
        temporary: "/work/run/data/tmp",
      },
    })
    const order = [
      '(allow file-write* (subpath "/work/run") (subpath "/work/run/data/out") (subpath "/work/run/data/tmp"))',
      '(deny file-write* (subpath "/work/run/data"))',
      '(allow file-write* (subpath "/work/run/data/out"))',
      '(deny file-write* (subpath "/work/run/data/out/locked"))',
      "(deny file-write-unlink ",
      '(deny file-write* (subpath "/work/run/private"))',
      '(allow file-read* file-write* (subpath "/work/run/data/tmp"))',
    ].map((rule) => profile.indexOf(rule))
    expect(order).not.toContain(-1)
    expect(order).toEqual(order.toSorted((a, b) => a - b))
    // A rule by name is all that keeps a folder in place there.
    const pinned = profile.split("\n").find((line) => line.startsWith("(deny file-write-unlink "))
    for (const folder of ["/work/run", "/work/run/data", "/work/run/data/out"])
      expect(pinned).toContain(`(literal "${folder}")`)
    // It may not exist yet, so what appears below it must be covered too.
    expect(profile).toContain('(deny file-read* (subpath "/work/run/private"))')
  })
})

live("the self-test proves both rules without a record", async () => {
  const result = await Sandbox.selfTest()
  for (const name of [
    "a hidden path inside a writable folder is unreadable",
    "a read-only file inside a writable folder is unwritable",
  ])
    expect(result.checks.find((check) => check.name === name)).toMatchObject({ pass: true })
  expect(result.ok).toBe(true)
  expect(RunPaths.active()).toBe(false)
})
