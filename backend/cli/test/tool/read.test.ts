import { describe, expect, test } from "bun:test"
import path from "path"
import fs from "fs/promises"
import { ReadTool } from "../../src/tool/read"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"
import { PermissionNext } from "../../src/permission/next"
import { Agent } from "../../src/agent/agent"
import { SessionFilesystem } from "../../src/session/filesystem"

const FIXTURES_DIR = path.join(import.meta.dir, "fixtures")

const ctx = {
  sessionID: "test",
  messageID: "",
  callID: "",
  agent: "research",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => {},
  ask: async () => {},
}

describe("tool.read external_directory permission", () => {
  test("allows reading absolute path inside project directory", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "test.txt"), "hello world")
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "test.txt") }, ctx)
        expect(result.output).toContain("hello world")
      },
    })
  })

  test("allows reading file in subdirectory inside project directory", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "subdir", "test.txt"), "nested content")
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "subdir", "test.txt") }, ctx)
        expect(result.output).toContain("nested content")
      },
    })
  })

  test("asks for external_directory permission when reading absolute path outside project", async () => {
    await using outerTmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "secret.txt"), "secret data")
      },
    })
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const requests: Array<Omit<PermissionNext.Request, "id" | "sessionID" | "tool">> = []
        const testCtx = {
          ...ctx,
          ask: async (req: Omit<PermissionNext.Request, "id" | "sessionID" | "tool">) => {
            requests.push(req)
          },
        }
        await read.execute({ filePath: path.join(outerTmp.path, "secret.txt") }, testCtx)
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq).toBeDefined()
        expect(extDirReq!.patterns.some((p) => p.includes(outerTmp.path))).toBe(true)
      },
    })
  })

  test("asks for external_directory permission when reading relative path outside project", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const requests: Array<Omit<PermissionNext.Request, "id" | "sessionID" | "tool">> = []
        const testCtx = {
          ...ctx,
          ask: async (req: Omit<PermissionNext.Request, "id" | "sessionID" | "tool">) => {
            requests.push(req)
          },
        }
        // This will fail because file doesn't exist, but we can check if permission was asked
        await read.execute({ filePath: "../outside.txt" }, testCtx).catch(() => {})
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq).toBeDefined()
      },
    })
  })

  test("does not ask for external_directory permission when reading inside project", async () => {
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Bun.write(path.join(dir, "internal.txt"), "internal content")
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const requests: Array<Omit<PermissionNext.Request, "id" | "sessionID" | "tool">> = []
        const testCtx = {
          ...ctx,
          ask: async (req: Omit<PermissionNext.Request, "id" | "sessionID" | "tool">) => {
            requests.push(req)
          },
        }
        await read.execute({ filePath: path.join(tmp.path, "internal.txt") }, testCtx)
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq).toBeUndefined()
      },
    })
  })

  test("asks for external_directory permission when an internal symlink resolves outside the project", async () => {
    await using outside = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "secret.txt"), "external secret")
      },
    })
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await fs.symlink(outside.path, path.join(dir, "escape"))
      },
    })

    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const requests: Array<Omit<PermissionNext.Request, "id" | "sessionID" | "tool">> = []
        const testCtx = {
          ...ctx,
          ask: async (req: Omit<PermissionNext.Request, "id" | "sessionID" | "tool">) => {
            requests.push(req)
          },
        }
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "escape", "secret.txt") }, testCtx)
        expect(result.output).toContain("external secret")
        expect(requests.some((request) => request.permission === "external_directory")).toBe(true)
      },
    })
  })

  test("refuses a file swapped to a symlink during read approval", async () => {
    if (process.platform === "win32") return
    await using outside = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "secret.txt"), "must remain private"),
    })
    await using tmp = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "target.txt"), "approved public bytes"),
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const target = path.join(tmp.path, "target.txt")
        const read = await ReadTool.init()
        await expect(
          read.execute(
            { filePath: target },
            {
              ...ctx,
              ask: async (request) => {
                if (request.permission !== "read") return
                await fs.unlink(target)
                await fs.symlink(path.join(outside.path, "secret.txt"), target)
              },
            },
          ),
        ).rejects.toBeInstanceOf(SessionFilesystem.InvalidPathError)
        expect(await fs.readFile(path.join(outside.path, "secret.txt"), "utf8")).toBe("must remain private")
      },
    })
  })
})

describe("tool.read env file permissions in the default contained mode", () => {
  const cases: [string, boolean][] = [
    [".env", true],
    [".env.local", true],
    [".env.production", true],
    [".env.development.local", true],
    [".env.example", false],
    [".envrc", false],
    ["environment.ts", false],
  ]

  describe.each(["research", "plan"])("agent=%s", (agentName) => {
    test.each(cases)("%s asks=%s", async (filename, shouldAsk) => {
      await using tmp = await tmpdir({
        init: (dir) => Bun.write(path.join(dir, filename), "content"),
      })
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const agent = await Agent.get(agentName)
          let askedForEnv = false
          const ctxWithPermissions = {
            ...ctx,
            ask: async (req: Omit<PermissionNext.Request, "id" | "sessionID" | "tool">) => {
              for (const pattern of req.patterns) {
                const rule = PermissionNext.evaluate(req.permission, pattern, agent.permission)
                if (rule.action === "ask" && req.permission === "read") {
                  askedForEnv = true
                }
                if (rule.action === "deny") {
                  throw new PermissionNext.DeniedError(agent.permission)
                }
              }
            },
          }
          const read = await ReadTool.init()
          await read.execute({ filePath: path.join(tmp.path, filename) }, ctxWithPermissions)
          expect(askedForEnv).toBe(shouldAsk)
        },
      })
    })
  })
})

describe("tool.read truncation", () => {
  test("streams a bounded window from a huge sparse text file", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const handle = await fs.open(path.join(dir, "huge.txt"), "w")
        await handle.write(`first\nsecond\n${"padding\n".repeat(10_000)}`)
        await handle.truncate(512 * 1024 * 1024)
        await handle.close()
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "huge.txt"), limit: 1 }, ctx)
        expect(result.output).toContain("first")
        expect(result.output).not.toContain("second")
        expect(result.output).toContain("File has more lines")
        expect(result.output.length).toBeLessThan(10_000)
        expect(result.metadata.truncated).toBe(true)
      },
    })
  })

  test("rejects an oversized PDF before allocating its contents", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const handle = await fs.open(path.join(dir, "huge.pdf"), "w")
        await handle.write("%PDF-1.7\n")
        await handle.truncate(32 * 1024 * 1024 + 1)
        await handle.close()
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        await expect(read.execute({ filePath: path.join(tmp.path, "huge.pdf") }, ctx)).rejects.toThrow(
          "PDF too large to attach (33554433 bytes > 33554432)",
        )
      },
    })
  })

  test("rejects invalid line windows before touching the file", async () => {
    const read = await ReadTool.init()
    await expect(read.execute({ filePath: "missing.txt", offset: -1 }, ctx)).rejects.toThrow("invalid arguments")
    await expect(read.execute({ filePath: "missing.txt", offset: 1.5 }, ctx)).rejects.toThrow("invalid arguments")
    await expect(read.execute({ filePath: "missing.txt", limit: 10_001 }, ctx)).rejects.toThrow("invalid arguments")
  })

  test("truncates large file by bytes and sets truncated metadata", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const content = await Bun.file(path.join(FIXTURES_DIR, "models-api.json")).text()
        await Bun.write(path.join(dir, "large.json"), content)
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "large.json") }, ctx)
        expect(result.metadata.truncated).toBe(true)
        expect(result.output).toContain("Output truncated at")
        expect(result.output).toContain("bytes")
      },
    })
  })

  test("truncates by line count when limit is specified", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        await Bun.write(path.join(dir, "many-lines.txt"), lines)
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "many-lines.txt"), limit: 10 }, ctx)
        expect(result.metadata.truncated).toBe(true)
        expect(result.output).toContain("File has more lines")
        expect(result.output).toContain("line0")
        expect(result.output).toContain("line9")
        expect(result.output).not.toContain("line10")
      },
    })
  })

  test("does not truncate small file", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "small.txt"), "hello world")
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "small.txt") }, ctx)
        expect(result.metadata.truncated).toBe(false)
        expect(result.output).toContain("End of file")
      },
    })
  })

  test("respects offset parameter", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const lines = Array.from({ length: 20 }, (_, i) => `line${i}`).join("\n")
        await Bun.write(path.join(dir, "offset.txt"), lines)
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "offset.txt"), offset: 10, limit: 5 }, ctx)
        expect(result.output).toContain("line10")
        expect(result.output).toContain("line14")
        expect(result.output).not.toContain("line0")
        expect(result.output).not.toContain("line15")
      },
    })
  })

  test("truncates long lines", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const longLine = "x".repeat(3000)
        await Bun.write(path.join(dir, "long-line.txt"), longLine)
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "long-line.txt") }, ctx)
        expect(result.output).toContain("...")
        expect(result.output.length).toBeLessThan(3000)
      },
    })
  })

  test("image files set truncated to false", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        // 1x1 red PNG
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
          "base64",
        )
        await Bun.write(path.join(dir, "image.png"), png)
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "image.png") }, ctx)
        expect(result.metadata.truncated).toBe(false)
        expect(result.attachments).toBeDefined()
        expect(result.attachments?.length).toBe(1)
      },
    })
  })

  test("Anthropic images with any dimension > 2000px are rejected to avoid poisoning session history", async () => {
    // The fixture at large-image.png is 2560x1422. Anthropic's API rejects
    // images with any dimension > 2000px in multi-image requests, and a single
    // rejected image poisons every subsequent turn in the session. The Read
    // tool throws up-front so the bad image never enters message history.
    await Instance.provide({
      directory: FIXTURES_DIR,
      fn: async () => {
        const read = await ReadTool.init()
        await expect(
          read.execute(
            { filePath: path.join(FIXTURES_DIR, "large-image.png") },
            { ...ctx, extra: { model: { providerID: "anthropic", id: "claude-sonnet" } } },
          ),
        ).rejects.toThrow(/Image too large to attach \(2560x1422\)/)
      },
    })
  })

  test("does not apply Anthropic's image dimension limit to an OpenAI model routed through OpenRouter", async () => {
    await Instance.provide({
      directory: FIXTURES_DIR,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute(
          { filePath: path.join(FIXTURES_DIR, "large-image.png") },
          { ...ctx, extra: { model: { providerID: "openrouter", id: "openai/gpt-5.6-sol" } } },
        )
        expect(result.attachments).toHaveLength(1)
        expect(result.output).toBe("Image read successfully: 2560×1422 PNG, 2625 KB.")
        expect(result.metadata).toMatchObject({ image: { mime: "image/png", width: 2560, height: 1422 } })
      },
    })
  })

  test(".fbs files (FlatBuffers schema) are read as text, not images", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        // FlatBuffers schema content
        const fbsContent = `namespace MyGame;

table Monster {
  pos:Vec3;
  name:string;
  inventory:[ubyte];
}

root_type Monster;`
        await Bun.write(path.join(dir, "schema.fbs"), fbsContent)
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "schema.fbs") }, ctx)
        // Should be read as text, not as image
        expect(result.attachments).toBeUndefined()
        expect(result.output).toContain("namespace MyGame")
        expect(result.output).toContain("table Monster")
      },
    })
  })
})

describe("tool.read loaded instructions", () => {
  test("loads AGENTS.md from parent directory and includes in metadata", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "subdir", "AGENTS.md"), "# Test Instructions\nDo something special.")
        await Bun.write(path.join(dir, "subdir", "nested", "test.txt"), "test content")
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const result = await read.execute({ filePath: path.join(tmp.path, "subdir", "nested", "test.txt") }, ctx)
        expect(result.output).toContain("test content")
        expect(result.output).toContain("system-reminder")
        expect(result.output).toContain("Test Instructions")
        expect(result.metadata.loaded).toBeDefined()
        expect(result.metadata.loaded).toContain(path.join(tmp.path, "subdir", "AGENTS.md"))
      },
    })
  })
})

describe("tool.read line accounting", () => {
  test("a newline-terminated file reports the lines it has and no phantom last one", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "terminated.txt"), "a\nb\n")
        await Bun.write(path.join(dir, "unterminated.txt"), "a\nb")
        await Bun.write(path.join(dir, "single.txt"), "only\n")
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const terminated = await read.execute({ filePath: path.join(tmp.path, "terminated.txt") }, ctx)
        // The trailing newline ends the last line, it does not start a new one.
        expect(terminated.output).toContain("(End of file - total 2 lines)")
        expect(terminated.output).not.toContain("00003|")

        const single = await read.execute({ filePath: path.join(tmp.path, "single.txt") }, ctx)
        expect(single.output).toContain("(End of file - total 1 lines)")
        expect(single.output).not.toContain("00002|")

        // A file with no trailing newline keeps its partial last line.
        const unterminated = await read.execute({ filePath: path.join(tmp.path, "unterminated.txt") }, ctx)
        expect(unterminated.output).toContain("(End of file - total 2 lines)")
        expect(unterminated.output).toContain("00002| b")
      },
    })
  })

  test("offset paging agrees with the reported total", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "rows.txt"), ["one", "two", "three", ""].join("\n"))
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const read = await ReadTool.init()
        const first = await read.execute({ filePath: path.join(tmp.path, "rows.txt"), limit: 2 }, ctx)
        expect(first.output).toContain("File has more lines")
        const rest = await read.execute({ filePath: path.join(tmp.path, "rows.txt"), offset: 2 }, ctx)
        // The hint points past the last real line, so offset 3 is empty and
        // offset 2 is the final line.
        expect(rest.output).toContain("(End of file - total 3 lines)")
        const past = await read.execute({ filePath: path.join(tmp.path, "rows.txt"), offset: 3 }, ctx)
        expect(past.output).not.toContain("00004|")
        expect(past.output).toContain("(End of file - total 3 lines)")
      },
    })
  })
})
