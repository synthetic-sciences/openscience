import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { GitGuard } from "../../src/sandbox/git-guard"
import { Mxc } from "../../src/sandbox/mxc"
import { Sandbox } from "../../src/sandbox/sandbox"
import { tmpdir } from "../fixture/fixture"

const policy = (input: Partial<Mxc.Policy> = {}): Mxc.Policy => ({
  hidden: [],
  readOnly: [],
  writable: ["C:\\work"],
  readable: ["C:\\Windows"],
  temporary: "C:\\Temp\\private",
  network: false,
  ...input,
})

describe("command line", () => {
  test.each([
    [["a.exe", "a b"], 'a.exe "a b"'],
    [["a.exe", 'say "hi"'], 'a.exe "say \\"hi\\""'],
    [["a.exe", "C:\\x y\\"], 'a.exe "C:\\x y\\\\"'],
    [["a.exe", 'a\\"b'], 'a.exe "a\\\\\\"b"'],
    [["a.exe", ""], 'a.exe ""'],
    [["a.exe", "%PATH%", "é", "C:\\x\\"], "a.exe %PATH% é C:\\x\\"],
    [["a.exe", "line\nnext"], 'a.exe "line\nnext"'],
  ])("%j", (argv, line) => {
    expect(Mxc.commandLine(argv)).toBe(line)
  })

  test("a script of cmd.exe gets the quotes of cmd.exe", () => {
    expect(Mxc.commandLine(["C:\\a b\\x.CMD", "a & b", "|", "^x!"])).toEndWith(
      'cmd.exe /d /v:off /s /c ""C:\\a b\\x.CMD" "a & b" "|" "^x!""',
    )
    for (const value of ['a"b', "%PATH%", "a\nb"]) expect(() => Mxc.commandLine(["x.cmd", value])).toThrow("cmd.exe")
  })

  test("refuses what Windows cannot take", () => {
    expect(() => Mxc.commandLine(["a\0b"])).toThrow("NUL")
    expect(() => Mxc.commandLine(["a.exe", "x".repeat(40_000)])).toThrow("too long")
  })
})

describe("environment", () => {
  test("has one entry for a name, whatever its capitals", () => {
    const env = Mxc.environment(
      { Path: "C:\\old", SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\l", "=C:": "C:\\x", GONE: undefined },
      { environment: { PATH: "C:\\new", TEMP: "C:\\t" }, folders: ["C:\\first", "C:\\second"] },
    )
    expect(env.toSorted()).toEqual([
      "LOCALAPPDATA=C:\\l",
      "PATH=C:\\first;C:\\second;C:\\new",
      "SystemRoot=C:\\Windows",
      "TEMP=C:\\t",
    ])
  })

  test("always has the two names that MXC demands", () => {
    const names = Mxc.environment({}, { environment: {}, folders: [] }).map((line) => line.split("=")[0])
    expect(names).toEqual(["SystemRoot", "LOCALAPPDATA"])
  })
})

describe("files", () => {
  test("each kind of rule goes to its list", () => {
    expect(
      Mxc.filesystem(
        policy({ hidden: ["C:\\work\\private"], readOnly: ["C:\\work\\.git\\config"], readable: ["C:\\data"] }),
      ),
    ).toEqual({
      readwritePaths: ["C:\\work", "C:\\Temp\\private"],
      readonlyPaths: ["C:\\work\\.git\\config", "C:\\data"],
      deniedPaths: ["C:\\work\\private"],
    })
  })

  test("a grant in a hidden folder is left out, whatever its capitals", () => {
    const rules = Mxc.filesystem(
      policy({
        hidden: ["C:\\Hidden"],
        writable: ["c:\\hidden\\open", "C:\\hidden-not"],
        readable: ["C:\\HIDDEN\\read"],
        readOnly: ["C:\\hidden\\fixed"],
      }),
    )
    expect(rules.readwritePaths).toEqual(["C:\\hidden-not", "C:\\Temp\\private"])
    expect(rules.readonlyPaths).toEqual([])
  })

  test("the private temp folder stays, also below a hidden folder", () => {
    expect(Mxc.filesystem(policy({ hidden: ["C:\\Temp"] })).readwritePaths).toContain("C:\\Temp\\private")
  })

  test("read-only wins over writable for one path, and readable does not", () => {
    expect(Mxc.filesystem(policy({ readOnly: ["c:\\WORK"] })).readwritePaths).toEqual(["C:\\Temp\\private"])
    const rules = Mxc.filesystem(policy({ readable: ["C:\\work", "C:\\work\\sub", "C:\\"] }))
    expect(rules.readwritePaths).toContain("C:\\work")
    expect(rules.readonlyPaths).toEqual(["C:\\"])
  })

  test("a writable folder in a read-only one stays writable", () => {
    const rules = Mxc.filesystem(policy({ readOnly: ["C:\\runs"], writable: ["C:\\runs\\7"] }))
    expect(rules.readwritePaths).toContain("C:\\runs\\7")
    expect(rules.readonlyPaths).toContain("C:\\runs")
  })
})

describe("folders that must stay in place", () => {
  test("a writable folder, and those between it and a guarded path", () => {
    expect(
      Mxc.pinned(
        policy({
          hidden: ["C:\\work\\a\\b\\secret", "C:\\elsewhere\\x\\y"],
          readOnly: ["C:\\work\\.git\\config", "C:\\work\\.git\\hooks", "C:\\work\\top"],
        }),
      ),
    ).toEqual(["C:\\work", "C:\\work\\a", "C:\\work\\a\\b", "C:\\work\\.git"])
  })

  test("counted from the outermost writable folder", () => {
    expect(
      Mxc.pinned(policy({ writable: ["C:\\work\\in", "C:\\work"], readOnly: ["C:\\work\\in\\.git\\config"] })),
    ).toEqual(["C:\\work", "C:\\work\\in", "C:\\work\\in\\.git"])
  })
})

describe("request", () => {
  const make = (input: Partial<Mxc.Policy>) =>
    Mxc.request(
      { program: "wxc", argv: ["C:\\a.exe"], environment: { SECRET: "s-1" }, folders: [], policy: policy(input) },
      "C:\\work",
      {},
    )

  test("network off and on", () => {
    expect(make({ network: false }).network).toEqual({
      egress: { default: "deny" },
      ingress: { default: "deny", hostLoopback: "deny" },
    })
    expect(make({ network: true }).network).toEqual({
      egress: { default: "allow" },
      ingress: { default: "allow", hostLoopback: "allow" },
    })
  })

  test("a proxy closes everything else, whatever `network` says", () => {
    const value = make({ network: true, proxy: "http://os:s@127.0.0.1:4711" })
    expect(value.network.egress.default).toBe("deny")
    expect(value.runtimeConfig).toEqual({ networkProxy: "http://os:s@127.0.0.1:4711" })
  })

  test("the program gets only the environment that we name", () => {
    const value = make({})
    expect(value.process.inheritDefaultEnv).toBe(false)
    expect(value.process.env).toContain("SECRET=s-1")
    expect(value.process.commandLine).toBe("C:\\a.exe")
  })
})

describe("programs installed for one user", () => {
  test("Git, R and the Python of a virtual environment open the folder they need", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mxc-programs-")))
    const make = async (...files: string[]) => {
      for (const file of files) await Bun.write(path.join(root, file), "x")
    }
    const found = (folder: string) => [...new Set(Sandbox.windowsInstallation(path.join(root, folder)))]
    await make("Git/cmd/git.exe", "Git/mingw64/bin/git.exe", "Git/usr/bin/bash.exe", "shims/git.exe")
    expect(found("Git/cmd")).toEqual([path.join(root, "Git")])
    expect(found("Git/mingw64/bin")).toEqual([path.join(root, "Git")])
    expect(found("shims")).toEqual([])

    await make("R/bin/Rscript.exe", "R/bin/x64/Rscript.exe", "R/library/base/DESCRIPTION")
    expect(found("R/bin")).toEqual([path.join(root, "R")])
    expect(found("R/bin/x64")).toEqual([path.join(root, "R")])

    await make("Python312/python.exe", "Documents/letter")
    await make("msys64/mingw64/bin/python.exe", "msys64/mingw64/lib/python3.9/os.py", "tools/bin/python.exe")
    expect(found("msys64/mingw64/bin")).toEqual([path.join(root, "msys64", "mingw64")])
    expect(found("tools/bin")).toEqual([])
    const settings = path.join(root, "venv", "pyvenv.cfg")
    await Bun.write(settings, `home = ${path.join(root, "Python312")}\r\nversion = 3.12\r\n`)
    expect(found("venv/Scripts")).toEqual([path.join(root, "Python312")])
    // A command can write this file, so it cannot open just any folder.
    for (const home of [
      path.join(root, "Documents"),
      `/${path.join(root, "Python312")}`,
      "\\\\server\\share",
      "\\??\\UNC\\server\\share",
    ]) {
      await Bun.write(settings, `home = ${home}\n`)
      expect(found("venv/Scripts")).toEqual([])
    }
    await fs.rm(root, { recursive: true, force: true })
  })
})

test("the agent learns why git could not write its settings", () => {
  const output = "error: could not lock config file .git/config: Permission denied"
  expect(GitGuard.refused(output, "", "win32")).toBe(true)
  expect(GitGuard.refused(output, "", "linux")).toBe(false)
})

test.skipIf(process.platform === "win32")("a check that crashes without a word gets another try", async () => {
  await using tmp = await tmpdir()
  const count = path.join(tmp.path, "count")
  const program = async (body: string) => {
    const file = path.join(tmp.path, "wxc-exec")
    await fs.rm(count, { force: true })
    await fs.writeFile(file, `#!/bin/sh\necho x >> "${count}"\n${body}\n`, { mode: 0o755 })
    return file
  }
  const tries = async () => (await fs.readFile(count, "utf8")).trim().split("\n").length
  expect(Mxc.problem(await program(`[ $(wc -l < "${count}") = 2 ] || exit 5`), ["C:\\a.exe"])).toBeUndefined()
  expect(await tries()).toBe(2)
  expect(Mxc.problem(await program("exit 5"), ["C:\\a.exe"])).toBe("exit code 5")
  expect(await tries()).toBe(3)
  // An answer is final.
  expect(Mxc.problem(await program("echo refused; exit 5"), ["C:\\a.exe"])).toBe("exit code 5 refused")
  expect(await tries()).toBe(1)
})

test("a crash is named, and an ordinary exit code is not", () => {
  expect(Mxc.crashed(0xc0000005)).toContain("0xC0000005")
  expect(Mxc.crashed(-1073741819)).toContain("0xC0000005")
  for (const code of [0, 1, 5, 66, 255, 0xc000013a]) expect(Mxc.crashed(code)).toBeUndefined()
})

test("reads the state of a service, whatever the language", () => {
  const answer = (state: string) =>
    `SERVICE_NAME: WebClient \r\n  TYPE : 20  WIN32_SHARE_PROCESS  \r\n  STATE : ${state} \r\n  WIN32_EXIT_CODE : 0  (0x0)\r\n`
  expect(Mxc.running(answer("4  RUNNING"))).toBe(true)
  expect(Mxc.running(answer("1  STOPPED"))).toBe(false)
  expect(Mxc.running("")).toBe(false)
})

describe("a bash that did not start", () => {
  const message = "\nThe target executable exited with STATUS_DLL_INIT_FAILED (0xC0000142). More text.\n"

  /** Start a program that writes `errors[n]` and ends with `codes[n]` the nth time. */
  async function run(errors: string[], codes: number[], begins?: boolean) {
    await using tmp = await tmpdir()
    const count = path.join(tmp.path, "count")
    const program = path.join(tmp.path, "program.ts")
    const begun = path.join(tmp.path, "begun")
    await fs.writeFile(count, "")
    await fs.writeFile(
      program,
      `import fs from "node:fs"
       const n = fs.readFileSync(${JSON.stringify(count)}, "utf8").length
       fs.appendFileSync(${JSON.stringify(count)}, "x")
       fs.writeSync(1, "out" + n)
       fs.writeSync(2, ${JSON.stringify(errors)}[n])
       if (${begins === true}) fs.writeFileSync(${JSON.stringify(begun)}, "")
       const code = ${JSON.stringify(codes)}[n]
       if (code > 255) {
         // process.exit keeps the last part of a code only.
         const { dlopen, FFIType } = await import("bun:ffi")
         dlopen("kernel32.dll", { ExitProcess: { args: [FFIType.u32], returns: FFIType.void } }).symbols.ExitProcess(code)
       }
       process.exit(code)`,
    )
    const launcher = path.join(tmp.path, "launcher.ts")
    await fs.writeFile(
      launcher,
      `import { Mxc } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/sandbox/mxc.ts"))}
       process.exit(await Mxc.start([process.execPath, ${JSON.stringify(program)}], ${begins === undefined ? "undefined" : JSON.stringify(begun)}))`,
    )
    const proc = Bun.spawn([process.execPath, launcher], { stdout: "pipe", stderr: "pipe" })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { code, stdout, stderr, starts: (await fs.readFile(count, "utf8")).length }
  }

  test("starts once more, and its message stays out of the answer", async () => {
    expect(await run([message, "warning"], [66, 3])).toEqual({
      code: 3,
      stdout: "out0out1",
      stderr: "warning",
      starts: 2,
    })
  })

  test("reports the message when the second start fails too", async () => {
    expect(await run([message, message], [66, 66])).toMatchObject({ code: 66, stderr: message, starts: 2 })
  })

  test.skipIf(process.platform !== "win32")("starts once more after a crash, but only when nothing ran", async () => {
    const crash = 0xc0000005
    expect(await run(["", ""], [crash, 3], false)).toEqual({ code: 3, stdout: "out0out1", stderr: "", starts: 2 })
    for (const begins of [true, undefined])
      expect(await run([""], [crash], begins)).toMatchObject({
        code: 5,
        stderr: expect.stringContaining("The program crashed with the Windows error 0xC0000005"),
        starts: 1,
      })
    expect(await run(["", ""], [crash, crash], false)).toMatchObject({
      stderr: expect.stringContaining("0xC0000005"),
      starts: 2,
    })
    // An ordinary exit code 5 is an answer.
    expect(await run([""], [5], false)).toMatchObject({ code: 5, stderr: "", starts: 1 })
  })

  test("a command that ran is never repeated", async () => {
    expect(await run(["no input\n"], [66])).toMatchObject({ code: 66, stderr: "no input\n", starts: 1 })
    expect(await run([`started\n${message}`], [66])).toMatchObject({
      code: 66,
      stderr: `started\n${message}`,
      starts: 1,
    })
    expect(await run([message], [1])).toMatchObject({ code: 1, stderr: message, starts: 1 })
    expect(await run([""], [66])).toMatchObject({ code: 66, stderr: "", starts: 1 })
    const long = "x".repeat(300_000)
    expect(await run([long], [0])).toMatchObject({ code: 0, stderr: long, starts: 1 })
  })
})
