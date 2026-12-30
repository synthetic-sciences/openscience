import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { BashTool } from "../../src/tool/bash"
import { Instance } from "../../src/project/instance"
import { executionSession, sandboxedExecution, tmpdir } from "../fixture/fixture"
import { Sandbox } from "../../src/sandbox/sandbox"
import { SessionFilesystem } from "../../src/session/filesystem"
import { Session } from "../../src/session"
import { Snapshot } from "../../src/snapshot"

async function context() {
  const session = await executionSession()
  return {
    sessionID: session.id,
    messageID: "",
    callID: "",
    agent: "research" as const,
    abort: AbortSignal.any([]),
    messages: [],
    metadata: () => {},
    ask: async () => {},
  }
}

// End-to-end through the real bash tool (not the Sandbox module in isolation):
// with the sandbox enabled, a command that writes outside the workspace must be
// blocked, while one that writes inside must succeed. The sandbox policy is read
// only from trusted (global + managed) config — never project config — so we
// enable it via the test-isolated managed config dir, not a project file.
describe("tool.bash sandbox integration", () => {
  test.skipIf(!Sandbox.available())(
    "its caches stay out of git status, and it follows no link to do that",
    async () => {
      await using _ = await sandboxedExecution()
      await using outside = await tmpdir()
      for (const linked of [undefined, ".openscience", ".openscience/cache"]) {
        await using tmp = await tmpdir({ git: true })
        if (linked) {
          fs.mkdirSync(path.dirname(path.join(tmp.path, linked)), { recursive: true })
          fs.symlinkSync(outside.path, path.join(tmp.path, linked))
        }
        await Instance.provide({
          directory: tmp.path,
          fn: async () => {
            const session = await Session.create({ workspace: "project" })
            const bash = await BashTool.init()
            const result = await bash.execute(
              {
                command:
                  'mkdir -p "$PYTHONPYCACHEPREFIX" && echo x > "$PYTHONPYCACHEPREFIX/a.pyc"; git status --short -uall',
                description: "cache",
              },
              { ...(await context()), sessionID: session.id },
            )
            if (!linked) expect(result.output.trim()).toBe("")
          },
        })
      }
      // From source, Bun's own cache can appear there; the installed program has none.
      const written = fs.readdirSync(outside.path, { recursive: true }).map(String)
      expect(written.filter((name) => name.endsWith(".gitignore"))).toEqual([])
    },
  )

  test("confines the bash tool's writes to the workspace", async () => {
    if (!Sandbox.available()) return // no OS backend on this platform — nothing to enforce

    await using tmp = await tmpdir({ git: true })
    const managedDir = process.env.OPENSCIENCE_TEST_MANAGED_CONFIG_DIR!
    const managedFile = path.join(managedDir, "openscience.json")
    fs.mkdirSync(managedDir, { recursive: true })
    fs.writeFileSync(managedFile, JSON.stringify({ sandbox: { enabled: true, network: "deny" } }))

    const outside = path.join(os.homedir(), `.openscience-bash-escape-${process.pid}`)
    fs.rmSync(outside, { force: true })

    try {
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const ctx = await context()
          const workspace = await SessionFilesystem.workspace(ctx.sessionID)
          const bash = await BashTool.init()

          const inside = await bash.execute(
            { command: `printf hi > inside.txt && cat inside.txt`, description: "write inside workspace" },
            ctx,
          )
          expect(inside.metadata.exit).toBe(0)
          expect(fs.existsSync(path.join(workspace, "inside.txt"))).toBe(true)

          if (Bun.which("python3")) {
            const python = await bash.execute(
              {
                command: `python -c "import encodings; print('runtime-ok')"`,
                description: "check canonical Python runtime",
              },
              ctx,
            )
            expect(python.metadata.exit).toBe(0)
            expect(python.output).toContain("runtime-ok")
          }

          const escape = await bash.execute(
            { command: `printf x > "${outside}"`, description: "write outside workspace" },
            ctx,
          )
          expect(escape.metadata.exit).not.toBe(0)
          expect(fs.existsSync(outside)).toBe(false)
        },
      })
    } finally {
      fs.rmSync(outside, { force: true })
      // don't leak "sandbox on" into any test that runs after this one
      fs.rmSync(managedFile, { force: true })
    }
  }, 15_000)

  test("runs Git normally from a linked worktree", async () => {
    if (!Sandbox.available()) return

    await using _sandbox = await sandboxedExecution()
    await using tmp = await tmpdir({ git: true })
    const suffix = Math.random().toString(36).slice(2)
    const linked = `${tmp.path}-linked-${suffix}`
    const branch = `linked-${suffix}`
    await Bun.$`git worktree add ${linked} -b ${branch}`.cwd(tmp.path).quiet()

    try {
      await Instance.provide({
        directory: linked,
        fn: async () => {
          const ctx = await context()
          const grants = await SessionFilesystem.list(ctx.sessionID)
          const common = await fs.promises.realpath(path.join(tmp.path, ".git"))
          expect(grants.some((grant) => grant.path === common)).toBe(false)

          const result = await (
            await BashTool.init()
          ).execute(
            {
              command:
                'test "$GIT_CONFIG_NOSYSTEM" = "1" && test "$GIT_CONFIG_GLOBAL" = "/dev/null" && git branch --show-current && git status --porcelain',
              workdir: linked,
              description: "check linked worktree state",
            },
            ctx,
          )
          expect(result.metadata.exit, result.output).toBe(0)
          expect(result.output.trim()).toBe(branch)
        },
      })
    } finally {
      await Bun.$`git worktree remove --force ${linked}`.cwd(tmp.path).quiet().nothrow()
      await fs.promises.rm(linked, { recursive: true, force: true })
    }
  }, 15_000)

  test("captures concurrent immediate command output from a linked worktree", async () => {
    if (!Sandbox.available()) return

    await using _sandbox = await sandboxedExecution()
    await using tmp = await tmpdir({ git: true })
    const suffix = Math.random().toString(36).slice(2)
    const linked = `${tmp.path}-linked-concurrent-${suffix}`
    const branch = `linked-concurrent-${suffix}`
    await Bun.$`git worktree add ${linked} -b ${branch}`.cwd(tmp.path).quiet()

    try {
      await Instance.provide({
        directory: linked,
        fn: async () => {
          const bash = await BashTool.init()
          const results = await Promise.all(
            Array.from({ length: 8 }, async () => {
              const ctx = await context()
              const [result] = await Promise.all([
                bash.execute(
                  {
                    command: `printf output-${branch}`,
                    workdir: linked,
                    description: "capture immediate command output concurrently",
                  },
                  ctx,
                ),
                Snapshot.track(),
              ])
              return result
            }),
          )
          expect(results.map((result) => result.output.trim())).toEqual(Array(8).fill(`output-${branch}`))
        },
      })
    } finally {
      await Bun.$`git worktree remove --force ${linked}`.cwd(tmp.path).quiet().nothrow()
      await fs.promises.rm(linked, { recursive: true, force: true })
    }
  }, 30_000)

  test.skipIf(!Sandbox.available())("explains a refused change to git settings, and only that", async () => {
    await using tmp = await tmpdir({ git: true })
    await using _sandbox = await sandboxedExecution()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const ctx = await context()
        const bash = await BashTool.init()
        const run = (command: string) => bash.execute({ command, workdir: tmp.path, description: "git" }, ctx)
        for (const command of [
          "git config core.fsmonitor x",
          "echo x > .git/hooks/post-commit; true",
          "mv .git old",
          "seq 1 2000; echo x > .git/hooks/post-commit",
          "cd .git/hooks && echo x > post-commit",
        ]) {
          expect((await run(command)).output).toContain("The sandbox protects .git")
        }
        for (const command of [
          "git status --short",
          "cat /missing/.github/x",
          "echo https://h/r.git; echo 'chown: x: Operation not permitted'",
          "false",
          'ls .git; d=/usr; touch "$d/x"',
        ]) {
          expect((await run(command)).output).not.toContain("The sandbox protects .git")
        }
      },
    })
  })

  // The note about a refusal is found by its system message.
  test.skipIf(!Sandbox.available())("prints system messages in English and keeps the rest of the locale", async () => {
    await using tmp = await tmpdir({ git: true })
    await using _sandbox = await sandboxedExecution()
    const before = process.env.LC_ALL
    process.env.LC_ALL = "C.UTF-8"
    try {
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const ctx = await context()
          const bash = await BashTool.init()
          const command = 'echo "[$LC_ALL|$LC_MESSAGES|$LANG|$LC_CTYPE|$LC_TIME]"'
          const result = await bash.execute({ command, description: "locale" }, ctx)
          expect(result.output).toContain("[|C|C.UTF-8|C.UTF-8|C.UTF-8]")
        },
      })
    } finally {
      if (before === undefined) delete process.env.LC_ALL
      else process.env.LC_ALL = before
    }
  })
})
