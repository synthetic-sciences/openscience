import { describe, expect, test } from "bun:test"
import { Mxc } from "../../src/sandbox/mxc"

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
