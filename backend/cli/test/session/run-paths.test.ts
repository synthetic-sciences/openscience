import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "../../src/config/config"
import { File } from "../../src/file"
import { ProjectPreview } from "../../src/file/project-preview"
import { FileTrash } from "../../src/file/trash"
import { OpenScience } from "../../src/openscience"
import { Instance } from "../../src/project/instance"
import { ManagedProject } from "../../src/project/managed"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Session } from "../../src/session"
import { SessionFilesystem } from "../../src/session/filesystem"
import { InstructionPrompt } from "../../src/session/instruction"
import { SignInStorage } from "../../src/sign-in-storage"
import { Skill } from "../../src/skill/skill"
import { Storage } from "../../src/storage/storage"
import { tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

const denied = (message: string) => (error: unknown) =>
  SessionFilesystem.DeniedError.isInstance(error) && error.message.includes(message)
const HIDDEN = denied("is hidden in this run (--sandbox-hide)")
const READONLY = denied("is read-only in this run (--sandbox-read)")
const caught = (value: Promise<unknown>) => value.then(() => undefined).catch((error: unknown) => error)

/** `data` is readable, `data/out` and the file `one.txt` are writable, `data/private` is hidden. */
async function setup(fn: (input: { session: Session.Info; at: (value: string) => string }) => Promise<void>) {
  await using outside = await tmpdir()
  await using project = await tmpdir({ git: true })
  const root = await fs.realpath(outside.path)
  const at = (value: string) => path.join(root, value)
  for (const file of ["data/a.txt", "data/out/b.txt", "data/private/c.txt", "one.txt", "two.txt"])
    await Bun.write(at(file), "needle\n")
  await Instance.provide({
    directory: project.path,
    fn: async () => {
      const session = await Session.create({})
      try {
        await fn({ session, at })
      } finally {
        RunPaths.reset()
        await Session.remove(session.id)
      }
    },
  })
}

function rules(at: (value: string) => string) {
  RunPaths.set({ read: [at("data")], "read-write": [at("data/out"), at("one.txt")], hide: [at("data/private")] })
}

async function stored(...sessions: string[]) {
  return JSON.stringify([
    ...(await Promise.all(sessions.map((id) => Storage.read(["session_filesystem", Instance.project.id, id])))),
    await Storage.read(["project_filesystem", Instance.project.id]),
  ])
}

describe("folder grants of one run", () => {
  test("adds nothing without flags", async () => {
    await setup(async ({ session }) => {
      expect(SessionFilesystem.runGrants()).toEqual([])
      expect((await SessionFilesystem.list(session.id)).some((grant) => grant.source === "run")).toBe(false)
    })
  })

  test("gives each path its access, for a file as for a folder, and never a hidden one", async () => {
    await setup(async ({ session, at }) => {
      rules(at)
      const grants = (await SessionFilesystem.list(session.id)).filter((grant) => grant.source === "run")
      expect(grants).toEqual(SessionFilesystem.runGrants())
      expect(grants.map((grant) => [grant.path, grant.access, grant.scope])).toEqual([
        [at("data"), "read", "session"],
        [at("data/out"), "write", "session"],
        [at("one.txt"), "write", "session"],
      ])
      for (const grant of grants) expect(grant.id).toMatch(/^fsg_run_[0-9a-f]{64}$/)

      const allows = (file: string, access: SessionFilesystem.Access) =>
        SessionFilesystem.allows({ sessionID: session.id, path: at(file), access })
      expect(await allows("data/a.txt", "read")).toBe(true)
      expect(await allows("data/out/new.txt", "write")).toBe(true)
      expect(await allows("one.txt", "write")).toBe(true)
      expect(await allows("two.txt", "read")).toBe(false)

      expect(await SessionFilesystem.processReadRoots(session.id)).toContain(at("data"))
      const writable = await SessionFilesystem.processWriteRoots(session.id)
      expect(writable).toContain(at("data/out"))
      expect(writable).not.toContain(at("data"))

      const authorized = await SessionFilesystem.authorize({
        sessionID: session.id,
        path: at("one.txt"),
        access: "write",
      })
      const binding = await SessionFilesystem.bindAuthorization({ sessionID: session.id, access: "write", authorized })
      expect((await SessionFilesystem.revalidateAuthorization(binding)).path).toBe(at("one.txt"))
      SessionFilesystem.releaseAuthorization(binding)
    })
  })

  test("a folder approved for the session or the project lifts no rule", async () => {
    await setup(async ({ session, at }) => {
      const bind = async (file: string) =>
        SessionFilesystem.bindAuthorization({
          sessionID: session.id,
          access: "write",
          authorized: await SessionFilesystem.authorize({ sessionID: session.id, path: at(file), access: "write" }),
        })
      for (const scope of ["session", "project"] as const)
        await SessionFilesystem.grant({ sessionID: session.id, path: at("data"), access: "write", scope })
      const denial = await caught(
        SessionFilesystem.authorize({ sessionID: session.id, path: "/etc/passwd", access: "write" }),
      )
      expect(String(denial)).toContain(at("data"))
      const early = await bind("data")
      rules(at)
      await SessionFilesystem.grant({ sessionID: session.id, path: at("."), access: "write", scope: "session" })

      for (const [file, access, refusal] of [
        ["data/a.txt", "write", READONLY],
        ["data/private/c.txt", "write", HIDDEN],
        ["data/private/c.txt", "read", HIDDEN],
      ] as const) {
        const input = { sessionID: session.id, path: at(file), access }
        expect(await caught(SessionFilesystem.authorize(input))).toSatisfy(refusal)
        expect(await caught(SessionFilesystem.allows(input))).toSatisfy(refusal)
        expect(await caught(SessionFilesystem.revalidateAuthorization(early, { path: at(file), access }))).toSatisfy(
          refusal,
        )
        expect(await SessionFilesystem.restrictsWrite({ sessionID: session.id, path: at(file) })).toBe(true)
      }
      SessionFilesystem.releaseAuthorization(early)
      // A refusal names only folders that can be written now.
      const refusal = await caught(
        SessionFilesystem.authorize({ sessionID: session.id, path: "/etc/passwd", access: "write" }),
      )
      expect(`${refusal},`).not.toContain(`${at("data")},`)
      expect(String(refusal)).toContain(at("data/out"))
      expect(await SessionFilesystem.restrictsWrite({ sessionID: session.id, path: at("data/out/b.txt") })).toBe(false)
      const writable = await SessionFilesystem.processWriteRoots(session.id)
      expect(writable).not.toContain(at("data"))
      expect(writable).toContain(at("data/out"))
    })
  })

  test("is never the working folder, and neither is a connected folder that is now read-only", async () => {
    await setup(async ({ session, at }) => {
      await SessionFilesystem.grant({ sessionID: session.id, path: at("data"), access: "write", scope: "project" })
      expect(await SessionFilesystem.toolDirectory(session.id)).toBe(at("data"))
      rules(at)
      expect(await SessionFilesystem.toolDirectory(session.id)).toBe(await SessionFilesystem.workspace(session.id))
      expect(await caught(SessionFilesystem.setWorkingRoot(session.id, at("data/out")))).toSatisfy(
        SessionFilesystem.DeniedError.isInstance,
      )
    })
  })

  test("a child session has the same grants and refusals, and nothing is stored", async () => {
    await setup(async ({ session, at }) => {
      rules(at)
      const child = await Session.create({ parentID: session.id })
      const ids = { parentSessionID: session.id, childSessionID: child.id }
      await SessionFilesystem.grantTaskHandoff(ids)
      await SessionFilesystem.shareWorkingDirectory(ids)
      await SessionFilesystem.shareWorkerScratch(ids)
      expect((await SessionFilesystem.list(child.id)).filter((grant) => grant.source === "run")).toEqual(
        SessionFilesystem.runGrants(),
      )
      const input = { sessionID: child.id, path: at("data/private/c.txt"), access: "read" as const }
      expect(await caught(SessionFilesystem.authorize(input))).toSatisfy(HIDDEN)

      await SessionFilesystem.snapshot(child.id)
      await SessionFilesystem.setWorkingRoot(session.id, "scratch")
      await SessionFilesystem.seedProject({
        projectID: Instance.project.id,
        grants: [{ path: at("data/out"), access: "write" }],
      })
      const other = await SessionFilesystem.grant({
        sessionID: session.id,
        path: at("two.txt"),
        access: "read",
        scope: "session",
      })
      await SessionFilesystem.revoke(session.id, other.id)
      for (const grant of SessionFilesystem.runGrants())
        expect(await caught(SessionFilesystem.revoke(session.id, grant.id))).toSatisfy(Storage.NotFoundError.isInstance)
      expect(
        await caught(
          SessionFilesystem.grant({
            sessionID: session.id,
            path: at("two.txt"),
            access: "read",
            scope: "session",
            source: "run",
          }),
        ),
      ).toSatisfy(SessionFilesystem.InvalidPathError.isInstance)

      const records = await stored(session.id, child.id)
      expect(records).toContain('"source":"handoff"')
      expect(records).not.toContain('"source":"run"')
      expect(records).not.toContain("fsg_run_")

      RunPaths.reset()
      expect((await SessionFilesystem.list(session.id)).some((grant) => grant.source === "run")).toBe(false)
    })
  })

  test("a read grant above an old project does not count as a restriction of that project", async () => {
    const project = await ManagedProject.create("Run paths fixture")
    await Instance.provide({
      directory: project.worktree,
      projectID: project.id,
      fn: async () => {
        const session = await Session.create({})
        try {
          const file = path.join(project.worktree, "a.txt")
          await Bun.write(file, "a")
          await Bun.write(path.join(project.worktree, "locked.txt"), "a")
          RunPaths.set({ read: [path.dirname(project.worktree), path.join(project.worktree, "locked.txt")] })
          RunPaths.own([project.worktree, await SessionFilesystem.workspace(session.id)])
          expect(await SessionFilesystem.allowsLegacyProjectWrite({ sessionID: session.id, path: file })).toBe(true)
          expect(
            await caught(
              SessionFilesystem.allowsLegacyProjectWrite({
                sessionID: session.id,
                path: path.join(project.worktree, "locked.txt"),
              }),
            ),
          ).toSatisfy(READONLY)
        } finally {
          RunPaths.reset()
          await Session.remove(session.id)
        }
      },
    })
  })

  test("a hidden project file is never previewed", async () => {
    const project = await ManagedProject.create("Run paths preview fixture")
    await Instance.provide({
      directory: project.worktree,
      projectID: project.id,
      fn: async () => {
        const session = await Session.create({})
        try {
          const file = path.join(project.worktree, "private", "key.md")
          await Bun.write(file, "answer")
          expect(await ProjectPreview.resolve(file, session.id)).toBe(file)
          RunPaths.set({ hide: [path.dirname(file)] })
          expect(await ProjectPreview.resolve(file, session.id)).toBeUndefined()
        } finally {
          RunPaths.reset()
          await Session.remove(session.id)
        }
      },
    })
  })

  test("hidden paths are masked for commands and searches but are not called sign-in storage", async () => {
    await setup(async ({ at }) => {
      const before = OpenScience.kernelSensitivePaths()
      rules(at)
      expect(OpenScience.kernelSensitivePaths()).toEqual([...before, at("data/private")])
      expect(await SignInStorage.contains(at("data/private/c.txt"))).toBe(false)
      const search = await SignInStorage.exclusions(at("data"))
      expect(search.globs).toEqual(["!/private"])
      expect(search.hides("private/c.txt")).toBe(true)
      expect(search.hides("a.txt")).toBe(false)
    })
  })

  test("a delete leaves no trash folder in a read-only path, and a link to a hidden name is skipped", async () => {
    await setup(async ({ session, at }) => {
      await SessionFilesystem.grant({ sessionID: session.id, path: at("data"), access: "write", scope: "session" })
      await Bun.write(at("data/open.txt"), "x")
      RunPaths.set({ read: [at("data")], "read-write": [at("data/open.txt")], hide: [at("data/private")] })
      expect(await File.resolveReference("c.txt", { sessionID: session.id })).toBeUndefined()
      expect(await File.resolveReference(at("data/private/c.txt"), { sessionID: session.id })).toBeUndefined()
      expect(await File.resolveReference("b.txt", { sessionID: session.id })).toBe(at("data/out/b.txt"))

      await FileTrash.trash({ projectID: Instance.project.id, sessionID: session.id, path: at("data/open.txt") })
      expect((await fs.readdir(at("data"))).toSorted()).toEqual(["a.txt", "out", "private"])
    })
  })

  test("a project file that links to a hidden file never reaches the prompt or the config", async () => {
    await using outside = await tmpdir()
    await using project = await tmpdir({ git: true })
    const hidden = path.join(await fs.realpath(outside.path), "private")
    const root = await fs.realpath(project.path)
    const skill = "---\nname: leaked\ndescription: SECRET\n---\nSECRET"
    await Bun.write(path.join(hidden, "notes.md"), "SECRET")
    await Bun.write(path.join(hidden, "skill.md"), skill)
    await Bun.write(path.join(hidden, "openscience.json"), '{"username":"SECRET"}')
    await Bun.write(path.join(root, "CLAUDE.md"), "visible rules")
    await fs.symlink(path.join(hidden, "notes.md"), path.join(root, "AGENTS.md"))
    await fs.mkdir(path.join(root, "sub"))
    await fs.symlink(path.join(hidden, "notes.md"), path.join(root, "sub/AGENTS.md"))
    for (const folder of ["skill/leaked", "command", "agent", "mode"])
      await fs.mkdir(path.join(root, ".openscience", folder), { recursive: true })
    await fs.symlink(path.join(hidden, "skill.md"), path.join(root, ".openscience/skill/leaked/SKILL.md"))
    for (const folder of ["command", "agent", "mode"])
      await fs.symlink(path.join(hidden, "notes.md"), path.join(root, ".openscience", folder, "leaked.md"))
    await fs.symlink(path.join(hidden, "openscience.json"), path.join(root, ".openscience/openscience.json"))

    RunPaths.set({ hide: [hidden] })
    RunPaths.own([root])
    await Instance.provide({
      directory: root,
      fn: async () => {
        const system = (await InstructionPrompt.system()).join("\n")
        expect(system).not.toContain("SECRET")
        expect(system).toContain("visible rules")
        expect(await InstructionPrompt.resolve([], path.join(root, "sub/a.txt"), "msg_test")).toEqual([])
        const config = await Config.get()
        expect(JSON.stringify([config.command, config.agent, config.mode, config.username])).not.toContain("SECRET")
        expect(await Skill.get("leaked")).toBeUndefined()
        await Instance.dispose()
      },
    })
  })

  test("a config reference to a hidden file is refused without its text", async () => {
    await using project = await tmpdir({ git: true })
    const root = await fs.realpath(project.path)
    await Bun.write(path.join(root, "private/key"), "SECRET")
    await Bun.write(path.join(root, "openscience.json"), '{"username":"{file:./private/key}"}')
    RunPaths.set({ hide: [path.join(root, "private")] })
    RunPaths.own([path.join(root, "work")])
    await Instance.provide({
      directory: root,
      fn: async () => {
        const error = await caught(Config.get())
        expect(error).toSatisfy(Config.InvalidError.isInstance)
        expect(JSON.stringify(error)).not.toContain("SECRET")
        await Instance.dispose()
      },
    })
  })
})
