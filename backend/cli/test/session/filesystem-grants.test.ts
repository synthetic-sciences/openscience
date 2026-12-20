import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { ComputeJobs } from "../../src/compute/jobs"
import { Bus } from "../../src/bus"
import { File } from "../../src/file"
import { PermissionNext } from "../../src/permission/next"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { Instance } from "../../src/project/instance"
import { Sandbox } from "../../src/sandbox/sandbox"
import { FileRoutes } from "../../src/server/routes/file"
import { SessionRoutes } from "../../src/server/routes/session"
import { Server } from "../../src/server/server"
import { Session } from "../../src/session"
import { SessionFilesystem } from "../../src/session/filesystem"
import { Storage } from "../../src/storage/storage"
import { executionSession, tmpdir } from "../fixture/fixture"
import { Truncate } from "../../src/tool/truncation"
import { Global } from "../../src/global"
import { OpenScience } from "../../src/openscience"

async function withSession<T>(directory: string, fn: (session: Session.Info) => Promise<T>) {
  return Instance.provide({
    directory,
    fn: async () => {
      const session = await Session.create({})
      return fn(session).finally(() => Session.remove(session.id))
    },
  })
}

async function wait(sessionID: string, attempt = 0): Promise<PermissionNext.Request | undefined> {
  const request = (await PermissionNext.list()).find((item) => item.sessionID === sessionID)
  if (request || attempt >= 100) return request
  await Bun.sleep(5)
  return wait(sessionID, attempt + 1)
}

describe("session filesystem grants", () => {
  test("only the tool-output broker can mint an exact managed-output grant", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "tool-output.txt"), "evidence"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const output = path.join(external.path, "tool-output.txt")
      const changes: SessionFilesystem.Grant[] = []
      const unsubscribe = Bus.subscribe(SessionFilesystem.Event.Changed, (event) => {
        if (event.properties.sessionID === session.id) changes.push(event.properties.grant)
      })
      await expect(
        SessionFilesystem.grant({
          sessionID: session.id,
          path: output,
          access: "read",
          scope: "session",
          source: "tool",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.InvalidPathError)
      const before = await SessionFilesystem.snapshot(session.id)
      const grant = await SessionFilesystem.grantToolOutput({ sessionID: session.id, path: output })
      const after = await SessionFilesystem.snapshot(session.id)
      await expect(
        SessionFilesystem.authorize({ sessionID: session.id, path: output, access: "read" }),
      ).resolves.toMatchObject({
        grant: expect.objectContaining({ source: "tool", access: "read", scope: "session" }),
      })
      await expect(
        SessionFilesystem.authorize({ sessionID: session.id, path: external.path, access: "read" }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      expect(changes).toEqual([])
      expect(after.revision).toBe(before.revision)
      expect(after.workspace.grantRevision).toBe(before.workspace.grantRevision)
      expect(await SessionFilesystem.processReadRoots(session.id)).not.toContain(output)

      await SessionFilesystem.revoke(session.id, grant.id)
      expect(changes).toEqual([])
      expect((await SessionFilesystem.snapshot(session.id)).revision).toBe(before.revision)
      await expect(
        SessionFilesystem.authorize({ sessionID: session.id, path: output, access: "read" }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      unsubscribe()
    })
  })

  test("normal API and permission approvals cannot grant the managed tool-output broker", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const output = path.join(Truncate.DIR, "tool_00000000000000000000000000")
      await Bun.write(output, "sibling broker secret")
      const physicalBroker = await fs.realpath(Truncate.DIR)
      expect(physicalBroker).not.toBe(Truncate.DIR)

      await expect(
        SessionFilesystem.grant({
          sessionID: session.id,
          path: Truncate.DIR,
          access: "read",
          scope: "session",
          source: "api",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.InvalidPathError)
      await expect(
        SessionFilesystem.grant({
          sessionID: session.id,
          path: physicalBroker,
          access: "read",
          scope: "session",
          source: "api",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.InvalidPathError)
      await expect(
        SessionFilesystem.grant({
          sessionID: session.id,
          path: path.dirname(physicalBroker),
          access: "read",
          scope: "session",
          source: "api",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.InvalidPathError)
      const request = PermissionNext.ask({
        sessionID: session.id,
        permission: "external_directory",
        patterns: [Truncate.DIR],
        always: [Truncate.DIR],
        metadata: { filesystem: { path: Truncate.DIR, access: "read" } },
        ruleset: PermissionNext.fromConfig({ external_directory: "ask" }),
      })
      const prompt = await wait(session.id)
      expect(prompt).toBeDefined()
      const [asked, replied] = await Promise.allSettled([
        request,
        PermissionNext.reply({ requestID: prompt!.id, reply: "session" }),
      ])
      expect(asked.status).toBe("rejected")
      expect(replied.status).toBe("rejected")
      if (asked.status === "rejected") expect(asked.reason).toBeInstanceOf(SessionFilesystem.InvalidPathError)
      if (replied.status === "rejected") expect(replied.reason).toBeInstanceOf(SessionFilesystem.InvalidPathError)
      await expect(
        SessionFilesystem.authorize({ sessionID: session.id, path: output, access: "read" }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      expect(await SessionFilesystem.processReadRoots(session.id)).not.toContain(Truncate.DIR)
      await fs.unlink(output).catch(() => undefined)
    })
  })

  test("the managed broker enclave ignores historical broad grants and accepts only an exact owner capability", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const owner = await Session.create({})
        const sibling = await Session.create({})
        const output = path.join(Truncate.DIR, `tool_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`)
        await Bun.write(output, "owner secret")
        try {
          const injectLegacyParent = (sessionID: string) =>
            Storage.update<SessionFilesystem.State>(["session_filesystem", Instance.project.id, sessionID], (draft) => {
              draft.grants.push({
                id: `fsg_legacy_${sessionID}`,
                path: Global.Path.data,
                access: "write",
                scope: "session",
                source: "api",
                time: { created: 1 },
              })
              draft.revision++
            })
          await Promise.all([injectLegacyParent(owner.id), injectLegacyParent(sibling.id)])
          await SessionFilesystem.grantToolOutput({ sessionID: owner.id, path: output })

          await expect(
            SessionFilesystem.authorize({ sessionID: owner.id, path: output, access: "read" }),
          ).resolves.toMatchObject({ grant: { source: "tool" } })
          await expect(
            SessionFilesystem.authorize({ sessionID: owner.id, path: output, access: "write" }),
          ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
          await expect(
            SessionFilesystem.authorize({ sessionID: sibling.id, path: output, access: "read" }),
          ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
          expect(await SessionFilesystem.allows({ sessionID: sibling.id, path: output, access: "read" })).toBe(false)

          // The broad legacy parent can remain useful for non-enclave files;
          // native processes mask the broker root independently.
          expect(await SessionFilesystem.processReadRoots(sibling.id)).toContain(Global.Path.data)
          expect(OpenScience.kernelSensitivePaths()).toContain(Truncate.DIR)
        } finally {
          await Promise.all([Session.remove(owner.id), Session.remove(sibling.id)])
          await fs.unlink(output).catch(() => undefined)
        }
      },
    })
  })

  test("keeps benign descendants of a broad legacy project usable while carving out the managed broker", async () => {
    await fs.mkdir(Global.Path.data, { recursive: true })
    const root = path.dirname(await fs.realpath(Global.Path.data))
    const source = path.join(root, `CERBench-${crypto.randomUUID()}`)
    const paper = path.join(source, "paper.tex")
    const revision = path.join(source, "revision.tex")
    await fs.mkdir(source)
    await fs.writeFile(paper, "verified source")
    try {
      await Instance.provide({
        directory: root,
        fn: async () => {
          const session = await Session.create({})
          await using cleanup = {
            [Symbol.asyncDispose]: () => Session.remove(session.id),
          }
          const workspace = await SessionFilesystem.workspace(session.id)
          const grants = await SessionFilesystem.list(session.id)

          expect(grants).toContainEqual(
            expect.objectContaining({
              path: workspace,
              access: "write",
              scope: "session",
              source: "workspace",
            }),
          )
          expect(grants).toContainEqual(
            expect.objectContaining({
              path: root,
              access: "write",
              scope: "session",
              source: "project",
            }),
          )
          expect(await SessionFilesystem.processReadRoots(session.id)).toEqual(
            expect.arrayContaining([workspace, root]),
          )
          await expect(
            SessionFilesystem.authorize({ sessionID: session.id, path: paper, access: "read" }),
          ).resolves.toMatchObject({ path: paper, grant: { source: "project" } })
          await expect(
            SessionFilesystem.authorize({ sessionID: session.id, path: revision, access: "write" }),
          ).resolves.toMatchObject({ path: revision, grant: { source: "project" } })
          await expect(
            SessionFilesystem.grant({
              sessionID: session.id,
              path: Global.Path.data,
              access: "read",
              scope: "session",
              source: "api",
            }),
          ).rejects.toBeInstanceOf(SessionFilesystem.InvalidPathError)
        },
      })
    } finally {
      await fs.rm(source, { recursive: true, force: true })
    }
  })

  test("rejects the managed tool-output enclave before persisting a session", async () => {
    await fs.mkdir(Truncate.DIR, { recursive: true })
    await Instance.provide({
      directory: Truncate.DIR,
      fn: async () => {
        const before = await Array.fromAsync(Session.list())

        const error = await Session.create({}).then(
          () => undefined,
          (cause) => cause,
        )
        expect(error).toBeInstanceOf(SessionFilesystem.InvalidPathError)
        if (!SessionFilesystem.InvalidPathError.isInstance(error)) throw new Error("expected invalid path error")
        const serialized = error.toObject()
        expect(serialized).toMatchObject({
          name: "SessionFilesystemInvalidPathError",
          data: {
            message: expect.stringContaining("reserved for OpenScience's managed tool outputs"),
          },
        })
        expect(serialized.data.path).toBe(await fs.realpath(Truncate.DIR))
        expect(await Array.fromAsync(Session.list())).toEqual(before)
      },
    })
  })

  test("does not broadcast a revocation for a new session's initial workspace", async () => {
    await using external = await tmpdir()
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const changes: string[] = []
        const unsubscribe = Bus.subscribe(SessionFilesystem.Event.Changed, (event) => {
          changes.push(event.properties.sessionID)
        })
        const session = await Session.create({})
        await using cleanup = {
          [Symbol.asyncDispose]: () => Session.remove(session.id),
        }
        const workspace = await SessionFilesystem.workspace(session.id)

        expect(changes).toEqual([])
        expect(await SessionFilesystem.list(session.id)).toContainEqual(
          expect.objectContaining({
            path: workspace,
            access: "write",
            scope: "session",
            source: "workspace",
          }),
        )
        expect(await SessionFilesystem.list(session.id)).toContainEqual(
          expect.objectContaining({ path: tmp.path, access: "write", scope: "session", source: "project" }),
        )

        const grant = await SessionFilesystem.grant({
          sessionID: session.id,
          path: external.path,
          access: "read",
          scope: "session",
        })
        expect(changes).toEqual([session.id])
        await SessionFilesystem.revoke(session.id, grant.id)
        expect(changes).toEqual([session.id, session.id])
        unsubscribe()
      },
    })
  })

  test("creates a durable read-write workspace grant with each session", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const workspace = await SessionFilesystem.workspace(session.id)
      const grants = await SessionFilesystem.list(session.id)
      expect(grants).toContainEqual(
        expect.objectContaining({
          path: workspace,
          access: "write",
          scope: "session",
          source: "workspace",
        }),
      )
      expect(grants).toContainEqual(
        expect.objectContaining({ path: tmp.path, access: "write", scope: "session", source: "project" }),
      )
      await expect(
        SessionFilesystem.authorize({
          sessionID: session.id,
          path: path.join(tmp.path, "new.txt"),
          access: "write",
        }),
      ).resolves.toMatchObject({ path: path.join(tmp.path, "new.txt") })
    })
  })

  test("keeps read and write authority directional", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "read",
        scope: "session",
      })
      await expect(
        SessionFilesystem.authorize({
          sessionID: session.id,
          path: path.join(external.path, "data.txt"),
          access: "read",
        }),
      ).resolves.toBeDefined()
      await expect(
        SessionFilesystem.authorize({
          sessionID: session.id,
          path: path.join(external.path, "data.txt"),
          access: "write",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      expect(await SessionFilesystem.processReadRoots(session.id)).toContain(external.path)
      expect(await SessionFilesystem.processWriteRoots(session.id)).not.toContain(external.path)
    })
  })

  test("consumes one-shot access exactly once", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const target = path.join(external.path, "data.txt")
      const grant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "read",
        scope: "once",
      })
      expect(await SessionFilesystem.processReadRoots(session.id)).not.toContain(external.path)
      await expect(
        SessionFilesystem.authorize({
          sessionID: session.id,
          path: target,
          access: "read",
        }),
      ).resolves.toMatchObject({ grant: { id: grant.id } })
      await expect(
        SessionFilesystem.authorize({
          sessionID: session.id,
          path: target,
          access: "read",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      expect(
        (await SessionFilesystem.list(session.id)).find((item) => item.id === grant.id)?.time.consumed,
      ).toBeNumber()
    })
  })

  test("revalidates one-shot authority only for the bound operation and rejects revocation", async () => {
    await using external = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "paper.md"), "# Paper")
        await Bun.write(path.join(dir, "figures", "result.png"), "figure")
      },
    })
    await using outside = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "secret.txt"), "secret"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const grant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "read",
        scope: "once",
      })
      const authorized = await SessionFilesystem.authorize({
        sessionID: session.id,
        path: path.join(external.path, "paper.md"),
        access: "read",
      })
      const binding = await SessionFilesystem.bindAuthorization({
        sessionID: session.id,
        access: "read",
        authorized,
      })

      await expect(SessionFilesystem.revalidateAuthorization(binding)).resolves.toMatchObject({
        path: path.join(external.path, "paper.md"),
      })
      await expect(
        SessionFilesystem.revalidateAuthorization(binding, {
          path: path.join(external.path, "figures", "result.png"),
          access: "read",
        }),
      ).resolves.toMatchObject({ path: path.join(external.path, "figures", "result.png") })
      await expect(
        SessionFilesystem.revalidateAuthorization(binding, {
          path: path.join(outside.path, "secret.txt"),
          access: "read",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      await expect(
        SessionFilesystem.revalidateAuthorization(binding, {
          path: path.join(external.path, "paper.md"),
          access: "write",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      await expect(
        SessionFilesystem.bindAuthorization({
          sessionID: session.id,
          access: "read",
          authorized: structuredClone(authorized),
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)

      await SessionFilesystem.revoke(session.id, grant.id)
      await expect(SessionFilesystem.revalidateAuthorization(binding)).rejects.toBeInstanceOf(
        SessionFilesystem.DeniedError,
      )
    })
  })

  test("keeps an exact-file operation binding exact", async () => {
    await using external = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "paper.md"), "# Paper")
        await Bun.write(path.join(dir, "secret.txt"), "secret")
      },
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionFilesystem.grant({
        sessionID: session.id,
        path: path.join(external.path, "paper.md"),
        access: "read",
        scope: "once",
      })
      const authorized = await SessionFilesystem.authorize({
        sessionID: session.id,
        path: path.join(external.path, "paper.md"),
        access: "read",
      })
      authorized.path = external.path
      authorized.grant.path = external.path
      authorized.grant.access = "write"
      await expect(
        SessionFilesystem.bindAuthorization({
          sessionID: session.id,
          access: "write",
          authorized,
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      const binding = await SessionFilesystem.bindAuthorization({
        sessionID: session.id,
        access: "read",
        authorized,
      })

      expect(binding.path).toBe(path.join(external.path, "paper.md"))
      await expect(
        SessionFilesystem.bindAuthorization({
          sessionID: session.id,
          access: "read",
          authorized,
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)

      await expect(
        SessionFilesystem.revalidateAuthorization(binding, {
          path: path.join(external.path, "secret.txt"),
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)

      SessionFilesystem.releaseAuthorization(binding)
      await expect(SessionFilesystem.revalidateAuthorization(binding)).rejects.toBeInstanceOf(
        SessionFilesystem.DeniedError,
      )
    })
  })

  test("refuses to bind when the durable grant is replaced after authorization", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "paper.md"), "# Paper"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const target = path.join(external.path, "paper.md")
      const grant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: target,
        access: "read",
        scope: "session",
      })
      const authorized = await SessionFilesystem.authorize({ sessionID: session.id, path: target, access: "read" })
      await Storage.update<SessionFilesystem.State>(
        ["session_filesystem", Instance.project.id, session.id],
        (draft) => {
          const current = draft.grants.find((item) => item.id === grant.id)
          if (!current) throw new Error("grant disappeared")
          current.path = external.path
          current.access = "write"
          draft.revision++
        },
      )

      await expect(
        SessionFilesystem.bindAuthorization({ sessionID: session.id, access: "read", authorized }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
    })
  })

  test("revocation immediately removes authority", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const before = await SessionFilesystem.state(session.id)
      const grant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "write",
        scope: "session",
      })
      const granted = await SessionFilesystem.state(session.id)
      expect(granted.revision).toBe(before.revision + 1)
      await SessionFilesystem.revoke(session.id, grant.id)
      expect((await SessionFilesystem.state(session.id)).revision).toBe(granted.revision + 1)
      await expect(
        SessionFilesystem.authorize({
          sessionID: session.id,
          path: path.join(external.path, "data.txt"),
          access: "read",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
    })
  })

  test("keeps process read and write grants directional", async () => {
    await using external = await tmpdir()
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "write",
        scope: "session",
      })
      const roots = await SessionFilesystem.processWriteRoots(session.id)
      expect(roots).toContain(await SessionFilesystem.workspace(session.id))
      expect(roots).toContain(tmp.path)
      expect(roots).toContain(external.path)
      expect(await SessionFilesystem.processReadRoots(session.id)).toContain(external.path)
      expect((await SessionFilesystem.snapshot(session.id)).enforcement).toEqual({
        broker: "enforced",
        processWrite: "grant_only",
        processRead: Sandbox.describe().readIsolation === "grant_only" ? "grant_only" : "policy_only",
      })
    })
  })

  test("blocks traversal and symlink escapes from an otherwise granted root", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "secret.txt"), "secret"),
    })
    await using granted = await tmpdir({
      init: (dir) => fs.symlink(external.path, path.join(dir, "escape")),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionFilesystem.grant({
        sessionID: session.id,
        path: granted.path,
        access: "read",
        scope: "session",
      })
      for (const target of [
        path.join(granted.path, "..", path.basename(external.path), "secret.txt"),
        path.join(granted.path, "escape", "secret.txt"),
      ]) {
        await expect(
          SessionFilesystem.authorize({
            sessionID: session.id,
            path: target,
            access: "read",
          }),
        ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      }
    })
  })

  test("does not share grants across sessions", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const first = await Session.create({})
        const second = await Session.create({})
        await using _ = {
          [Symbol.asyncDispose]: async () => {
            await Promise.all([Session.remove(first.id), Session.remove(second.id)])
          },
        }
        await SessionFilesystem.grant({
          sessionID: first.id,
          path: external.path,
          access: "read",
          scope: "session",
        })
        await expect(
          SessionFilesystem.authorize({
            sessionID: first.id,
            path: path.join(external.path, "data.txt"),
            access: "read",
          }),
        ).resolves.toBeDefined()
        await expect(
          SessionFilesystem.authorize({
            sessionID: second.id,
            path: path.join(external.path, "data.txt"),
            access: "read",
          }),
        ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      },
    })
  })

  test("shares project grants with existing and new project sessions through real file access", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const first = await Session.create({})
        const existing = await Session.create({})
        await using _ = {
          [Symbol.asyncDispose]: async () => {
            await Promise.all([Session.remove(first.id), Session.remove(existing.id)])
          },
        }
        const grant = await SessionFilesystem.grant({
          sessionID: first.id,
          path: external.path,
          access: "read",
          scope: "project",
        })
        const stored = await Storage.read<SessionFilesystem.ProjectState>(["project_filesystem", Instance.project.id])
        expect(stored.grants).toContainEqual(expect.objectContaining({ id: grant.id, scope: "project" }))

        const created = await Session.create({})
        await using cleanup = {
          [Symbol.asyncDispose]: () => Session.remove(created.id),
        }
        const target = path.join(external.path, "data.txt")
        expect((await File.read(target, { sessionID: first.id })).content).toBe("external")
        expect((await File.read(target, { sessionID: existing.id })).content).toBe("external")
        expect((await File.read(target, { sessionID: created.id })).content).toBe("external")
        await expect(File.write(target, "mutated", { sessionID: created.id })).rejects.toBeInstanceOf(
          SessionFilesystem.DeniedError,
        )
        expect(await Bun.file(target).text()).toBe("external")
      },
    })
  })

  test("revokes a project grant from every session and keeps it out of other projects", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using first = await tmpdir()
    await using second = await tmpdir()
    const source = await Instance.provide({
      directory: first.path,
      fn: async () => {
        const owner = await Session.create({})
        const peer = await Session.create({})
        const grant = await SessionFilesystem.grant({
          sessionID: owner.id,
          path: external.path,
          access: "write",
          scope: "project",
        })
        const target = path.join(external.path, "data.txt")
        await File.write(target, "published", { sessionID: peer.id })
        expect(await Bun.file(target).text()).toBe("published")
        await SessionFilesystem.revoke(peer.id, grant.id)
        await expect(File.read(target, { sessionID: owner.id })).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
        await expect(File.write(target, "mutated", { sessionID: peer.id })).rejects.toBeInstanceOf(
          SessionFilesystem.DeniedError,
        )
        await Promise.all([Session.remove(owner.id), Session.remove(peer.id)])
        return { grant, projectID: Instance.project.id }
      },
    })

    await Instance.provide({
      directory: second.path,
      fn: async () => {
        expect(Instance.project.id).not.toBe(source.projectID)
        const session = await Session.create({})
        await using _ = {
          [Symbol.asyncDispose]: () => Session.remove(session.id),
        }
        expect((await SessionFilesystem.list(session.id)).some((grant) => grant.id === source.grant.id)).toBeFalse()
        await expect(File.read(path.join(external.path, "data.txt"), { sessionID: session.id })).rejects.toBeInstanceOf(
          SessionFilesystem.DeniedError,
        )
      },
    })
  })

  test("keeps an Always folder approval inside the project that granted it", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "shared.txt"), "installation"),
    })
    await using first = await tmpdir()
    await using second = await tmpdir()

    await Instance.provide({
      directory: first.path,
      fn: async () => {
        const session = await Session.create({})
        const request = PermissionNext.ask({
          sessionID: session.id,
          permission: "external_directory",
          patterns: [path.join(external.path, "*")],
          always: [path.join(external.path, "*")],
          metadata: {
            filesystem: {
              path: external.path,
              access: "read",
            },
          },
          ruleset: [],
        })
        const prompt = await wait(session.id)
        if (!prompt) throw new Error("folder permission was not requested")
        await PermissionNext.reply({ requestID: prompt.id, reply: "always" })
        await request
        const grants = await SessionFilesystem.list(session.id)
        const grant = grants.find((item) => item.path === external.path)
        // The widest folder scope is the project; nothing is written machine-wide.
        expect(grant).toMatchObject({ scope: "project", source: "permission" })
        expect(grants.some((item) => item.scope === "installation")).toBe(false)
        expect((await File.read(path.join(external.path, "shared.txt"), { sessionID: session.id })).content).toBe(
          "installation",
        )
        await Session.remove(session.id)
      },
    })

    await Instance.provide({
      directory: second.path,
      fn: async () => {
        const session = await Session.create({})
        const target = path.join(external.path, "shared.txt")
        // Another project never inherits that approval.
        expect((await SessionFilesystem.list(session.id)).some((item) => item.path === external.path)).toBe(false)
        await expect(File.read(target, { sessionID: session.id })).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
        await Session.remove(session.id)
      },
    })
  })

  test("ignores legacy installation-wide grants and clamps new ones to the project", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "shared.txt"), "legacy"),
    })
    await using first = await tmpdir()
    await using second = await tmpdir()

    await Instance.provide({
      directory: first.path,
      fn: async () => {
        const session = await Session.create({})
        const grant = await SessionFilesystem.grant({
          sessionID: session.id,
          path: external.path,
          access: "read",
          scope: "installation",
        })
        expect(grant.scope).toBe("project")
        expect((await File.read(path.join(external.path, "shared.txt"), { sessionID: session.id })).content).toBe(
          "legacy",
        )
        await Session.remove(session.id)
      },
    })

    // A record left behind by an older release must not reach another project.
    await Storage.write(["installation_filesystem"], {
      version: 1,
      revision: 2,
      grants: [
        {
          id: `fsg_${crypto.randomUUID()}`,
          path: external.path,
          access: "read",
          scope: "installation",
          source: "permission",
          time: { created: Date.now() },
        },
      ],
    })
    await Instance.provide({
      directory: second.path,
      fn: async () => {
        const session = await Session.create({})
        expect((await SessionFilesystem.list(session.id)).some((item) => item.scope === "installation")).toBe(false)
        await expect(
          File.read(path.join(external.path, "shared.txt"), { sessionID: session.id }),
        ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
        await Session.remove(session.id)
      },
    })
  })

  for (const scope of ["session", "project"] as const)
    test(`${scope} write additions keep working-folder changes conservative`, async () => {
      await using fixture = await tmpdir()
      await using first = await tmpdir()
      await using second = await tmpdir()
      await withSession(fixture.path, async (session) => {
        const changes: Array<boolean | undefined> = []
        const unsubscribe = Bus.subscribe(SessionFilesystem.Event.Changed, (event) => {
          if (event.properties.sessionID === session.id) changes.push(event.properties.narrowing)
        })
        try {
          await SessionFilesystem.grant({ sessionID: session.id, path: first.path, access: "write", scope })
          expect(await SessionFilesystem.toolDirectory(session.id)).toBe(first.path)
          expect(changes.at(-1)).toBe(true)

          await SessionFilesystem.setProjectWorkingRoot("scratch")
          const added = await SessionFilesystem.grant({
            sessionID: session.id,
            path: second.path,
            access: "write",
            scope,
          })
          expect(await SessionFilesystem.toolDirectory(session.id)).toBe(await SessionFilesystem.workspace(session.id))
          // A project addition may also revive another session's explicitly
          // selected folder, so it remains conservative without scanning them.
          expect(changes.at(-1)).toBe(scope === "project")
          await SessionFilesystem.revoke(session.id, added.id)
          expect(changes.at(-1)).toBe(true)
        } finally {
          unsubscribe()
        }
      })
    })

  test("stops live compute only in the project whose folder authority narrows", async () => {
    if (!Sandbox.available()) return
    // An event an earlier test left unfinished makes each new project resync, which stops its jobs.
    await Storage.remove(["authority", "revision"])
    await using external = await tmpdir()
    await using first = await tmpdir()
    await using second = await tmpdir()
    const roots = {
      first: path.join(first.path, ".jobs"),
      second: path.join(second.path, ".jobs"),
    }
    const one = await Instance.provide({
      directory: first.path,
      init: InstanceBootstrap,
      fn: async () => {
        const session = await executionSession()
        const workspace = await SessionFilesystem.workspace(session.id)
        const job = await ComputeJobs.start(
          {
            sessionID: session.id,
            name: "first installation scope",
            command: "sleep 30",
            target: { kind: "local" },
          },
          { root: roots.first, workspace },
        )
        return { session, job, workspace }
      },
    })
    const two = await Instance.provide({
      directory: second.path,
      init: InstanceBootstrap,
      fn: async () => {
        const session = await executionSession()
        const workspace = await SessionFilesystem.workspace(session.id)
        const job = await ComputeJobs.start(
          {
            sessionID: session.id,
            name: "second installation scope",
            command: "sleep 30",
            target: { kind: "local" },
          },
          { root: roots.second, workspace },
        )
        return { session, job, workspace }
      },
    })

    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const unsubscribe = await Instance.provide({
      directory: first.path,
      fn: () =>
        Bus.subscribe(SessionFilesystem.Event.Changed, async (event) => {
          if (event.properties.sessionID !== one.session.id || event.properties.grant.path !== external.path) return
          entered.resolve()
          await release.promise
        }),
    })
    const granting = Instance.provide({
      directory: first.path,
      fn: async () =>
        SessionFilesystem.grant({
          sessionID: one.session.id,
          path: external.path,
          access: "read",
          scope: "installation",
        }),
    })
    void granting.catch(entered.reject)
    try {
      await entered.promise
      // Keep the publisher inside its bus callback until the actual bootstrap
      // watcher observes and settles the pending event. This reproduces the
      // CI race without depending on a poll landing inside a short disk write.
      let settled = false
      for (let attempt = 0; attempt < 250; attempt++) {
        const signal = await Storage.read<{ pending: boolean }>(["authority", "revision"])
        if (!signal.pending) {
          settled = true
          break
        }
        await Bun.sleep(20)
      }
      expect(settled).toBe(true)
    } finally {
      release.resolve()
      unsubscribe()
      await granting
    }
    const grant = await granting
    expect(grant.scope).toBe("project")
    // A grant that arrived widens authority; the job launched under the
    // narrower set is still within bounds and keeps running.
    expect((await ComputeJobs.get(one.job.id, { root: roots.first, workspace: one.workspace }))?.status).toBe("running")
    // Revoking it narrows authority and stops the job, in this project only.
    await Instance.provide({
      directory: first.path,
      fn: () => SessionFilesystem.revoke(one.session.id, grant.id),
    })
    const stopped = await ComputeJobs.wait(one.job.id, { root: roots.first, workspace: one.workspace, timeout: 5_000 })
    expect(stopped.status).toBe("cancelled")
    const untouched = await ComputeJobs.get(two.job.id, { root: roots.second, workspace: two.workspace })
    if (untouched?.status !== "running") {
      // This has failed on CI without a trail. Name every actor that can end
      // a job before the assertion does: the job record itself, and the
      // durable authority and credential revisions other tests may have left.
      const authority = await Storage.read(["authority", "revision"]).catch(() => undefined)
      const credential = await Bun.file(path.join(Global.Path.data, "credential-revision.json"))
        .json()
        .catch(() => undefined)
      console.error("untouched job was not running", JSON.stringify({ untouched, authority, credential }, null, 2))
    }
    expect(untouched?.status).toBe("running")
    await ComputeJobs.cancel(two.job.id, { root: roots.second, workspace: two.workspace })

    await Instance.provide({
      directory: first.path,
      fn: async () => {
        await Session.remove(one.session.id)
        await Instance.dispose()
      },
    })
    await Instance.provide({
      directory: second.path,
      fn: async () => {
        await Session.remove(two.session.id)
        await Instance.dispose()
      },
    })
  })

  test("accepts project scope through the session filesystem routes", async () => {
    await using external = await tmpdir()
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const granted = await SessionRoutes().request(`/${session.id}/filesystem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: external.path,
          access: "read",
          scope: "project",
        }),
      })
      expect(granted.status).toBe(200)
      const grant = SessionFilesystem.Grant.parse(await granted.json())
      expect(grant).toMatchObject({ access: "read", scope: "project" })

      const snapshot = await SessionRoutes().request(`/${session.id}/filesystem`)
      expect(snapshot.status).toBe(200)
      expect(await snapshot.json()).toMatchObject({
        projectID: Instance.project.id,
        grants: expect.arrayContaining([expect.objectContaining({ path: external.path, scope: "project" })]),
      })

      const revoked = await SessionRoutes().request(`/${session.id}/filesystem/${grant.id}`, {
        method: "DELETE",
      })
      expect(revoked.status).toBe(200)
      expect(await revoked.json()).toMatchObject({ id: grant.id, time: { revoked: expect.any(Number) } })
    })
  })

  test("materializes permission replies as enforceable grants", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const pending = PermissionNext.ask({
        sessionID: session.id,
        permission: "external_directory",
        patterns: [path.join(external.path, "*")],
        always: [path.join(external.path, "*")],
        metadata: {
          filesystem: {
            path: external.path,
            access: "read",
          },
        },
        ruleset: [],
      })
      const request = await wait(session.id)
      expect(request).toBeDefined()
      await PermissionNext.reply({ requestID: request!.id, reply: "once" })
      await pending

      const grants = await SessionFilesystem.list(session.id)
      expect(grants).toContainEqual(
        expect.objectContaining({
          path: external.path,
          access: "read",
          scope: "once",
          source: "permission",
        }),
      )
    })
  })

  test("does not let a concurrent request claim another request's one-shot grant", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const glob = path.join(external.path, "*")
      const request = () =>
        PermissionNext.ask({
          sessionID: session.id,
          permission: "external_directory",
          patterns: [glob],
          always: [glob],
          metadata: {
            filesystem: {
              path: external.path,
              access: "read",
            },
          },
          ruleset: [],
        })

      const first = request()
      const prompt = await wait(session.id)
      if (!prompt) throw new Error("external read permission was not requested")
      await PermissionNext.reply({ requestID: prompt.id, reply: "once" })
      await first

      const second = request()
      const pending = await wait(session.id)
      expect(pending).toBeDefined()
      await SessionFilesystem.authorize({
        sessionID: session.id,
        path: path.join(external.path, "data.txt"),
        access: "read",
      })

      await PermissionNext.reply({ requestID: pending!.id, reply: "reject" })
      await expect(second).rejects.toBeInstanceOf(PermissionNext.RejectedError)
    })
  })

  test("does not escalate an always-approved read into external write authority", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const glob = path.join(external.path, "*")
      const request = (access: "read" | "write") =>
        PermissionNext.ask({
          sessionID: session.id,
          permission: "external_directory",
          patterns: [glob],
          always: [glob],
          metadata: {
            filesystem: {
              path: external.path,
              access,
            },
          },
          ruleset: [],
        })

      const read = request("read")
      const prompt = await wait(session.id)
      if (!prompt) throw new Error("external read permission was not requested")
      await PermissionNext.reply({ requestID: prompt.id, reply: "always" })
      await read

      await expect(request("read")).resolves.toBeUndefined()
      await expect(request("write")).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      await expect(
        SessionFilesystem.authorize({
          sessionID: session.id,
          path: path.join(external.path, "data.txt"),
          access: "write",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      expect((await PermissionNext.list()).filter((item) => item.sessionID === session.id)).toEqual([])
    })
  })

  test("keeps an explicit read-only connection read-only under automatic approval", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "read",
        scope: "project",
      })

      const glob = path.join(external.path, "*")
      await expect(
        PermissionNext.ask({
          sessionID: session.id,
          permission: "external_directory",
          patterns: [glob],
          always: [glob],
          metadata: { filesystem: { path: external.path, access: "write" } },
          ruleset: PermissionNext.fromConfig({ external_directory: "allow" }),
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      expect(await SessionFilesystem.allows({ sessionID: session.id, path: external.path, access: "write" })).toBe(
        false,
      )
      expect(await Bun.file(path.join(external.path, "data.txt")).text()).toBe("external")
    })
  })
})

describe("file access uses session grants", () => {
  test("resolves shortened conversation links inside ignored connected folders without confusing duplicates", async () => {
    await using source = await tmpdir({
      git: true,
      init: async (directory) => {
        await Bun.write(path.join(directory, ".gitignore"), "draft/\nsecond/\n")
        await Bun.write(path.join(directory, "draft", "figs", "overview.png"), "image fixture")
        await Bun.write(path.join(directory, "draft", "paper.tex"), "paper fixture")
        await Bun.write(path.join(directory, "draft", "paper[final].tex"), "literal filename fixture")
      },
    })
    await using project = await tmpdir()
    await withSession(project.path, async (session) => {
      const grant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: source.path,
        access: "read",
        scope: "project",
      })
      for (const reference of ["paper.tex", "figs/overview.png", "draft/figs/overview.png"]) {
        const resolved = await File.resolveReference(reference, { sessionID: session.id })
        expect(resolved).toBe(
          path.join(source.path, "draft", reference === "paper.tex" ? reference : "figs/overview.png"),
        )
        expect((await File.read(resolved!, { sessionID: session.id })).writable).toBe(false)
      }
      expect(await File.resolveReference("paper[final].tex", { sessionID: session.id })).toBe(
        path.join(source.path, "draft", "paper[final].tex"),
      )
      await Bun.write(path.join(source.path, "second", "figs", "overview.png"), "second image")
      expect(await File.resolveReference("figs/overview.png", { sessionID: session.id })).toBeUndefined()
      expect(await File.resolveReference("../paper.tex", { sessionID: session.id })).toBeUndefined()
      expect(
        await File.resolveReference(path.join(source.path, "absent", "paper.tex"), { sessionID: session.id }),
      ).toBeUndefined()
      await SessionFilesystem.revoke(session.id, grant.id)
      expect(await File.resolveReference("paper.tex", { sessionID: session.id })).toBeUndefined()
    })
  })

  test("resolves exact canonical output receipts without crossing session authority", async () => {
    await using external = await tmpdir({ init: (directory) => Bun.write(path.join(directory, "secret.json"), "{}") })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const sibling = await Session.create({ parentID: session.id })
      await using cleanup = { [Symbol.asyncDispose]: () => Session.remove(sibling.id) }
      const scratch = await SessionFilesystem.workspace(session.id)
      const siblingScratch = await SessionFilesystem.workspace(sibling.id)
      const projectFile = path.join(tmp.path, "result.json")
      const scratchFile = path.join(scratch, "result.json")
      const siblingFile = path.join(siblingScratch, "private.json")
      const recoveryFile = path.join(tmp.path, ".openscience-trash", "hidden.json")
      await Promise.all([projectFile, scratchFile, siblingFile, recoveryFile].map((target) => Bun.write(target, "{}")))
      await fs.symlink(external.path, path.join(tmp.path, "linked"), process.platform === "win32" ? "junction" : "dir")
      const grants = await SessionFilesystem.list(session.id)
      const resolve = async (target: string, sessionID = session.id) => {
        const response = await FileRoutes().request(`/file/resolve?${new URLSearchParams({ path: target, sessionID })}`)
        expect(response.status).toBe(200)
        return response.json()
      }
      for (const target of [projectFile, scratchFile]) {
        expect(await resolve(target)).toEqual({ path: target, writable: true, scope: "session" })
        const content = await FileRoutes().request(
          `/file/content?${new URLSearchParams({ path: target, sessionID: session.id })}`,
        )
        expect(content.status).toBe(200)
        expect(await content.json()).toMatchObject({ content: "{}" })
      }
      for (const target of [
        "result.json", // Relative basename remains ambiguous across the two authorized roots.
        path.join(scratch, "missing", "result.json"), // An absolute miss must not search for a namesake.
        path.join(external.path, "secret.json"),
        path.join(tmp.path, "linked", "secret.json"),
        siblingFile,
        scratch, // Directories and protected recovery files are not output receipts.
        recoveryFile,
      ]) {
        expect(await resolve(target)).toEqual({ path: null, writable: null, scope: null })
      }
      expect(await resolve(scratchFile, sibling.id)).toEqual({ path: null, writable: null, scope: null })
      await fs.rm(scratchFile)
      expect(await resolve(scratchFile)).toEqual({ path: null, writable: null, scope: null })
      expect(await SessionFilesystem.list(session.id)).toEqual(grants)
    })
  })

  test("resolves session-owned tool output links without granting sibling or process access", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const sibling = await Session.create({})
      await using cleanup = { [Symbol.asyncDispose]: () => Session.remove(sibling.id) }
      const output = await Truncate.output("trajectory evidence\n".repeat(20), {
        maxLines: 2,
        sessionID: session.id,
      })
      if (!output.truncated) throw new Error("expected a managed tool output")
      const target = await fs.realpath(output.outputPath)
      const name = path.basename(target)
      expect(await SessionFilesystem.processReadRoots(session.id)).not.toContain(target)
      expect(await File.resolveReference(name, { sessionID: session.id })).toBe(target)
      expect(await File.resolveReference(target, { sessionID: session.id })).toBe(target)
      expect((await File.read(target, { sessionID: session.id })).content).toContain("trajectory evidence")
      expect(await File.resolveReference(name, { sessionID: sibling.id })).toBeUndefined()
      expect(await File.resolveReference(target, { sessionID: sibling.id })).toBeUndefined()
      await expect(File.read(target, { sessionID: sibling.id })).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      const grant = (await SessionFilesystem.list(session.id)).find(
        (item) => item.path === target && item.source === "tool",
      )
      if (!grant) throw new Error("missing tool output grant")
      await SessionFilesystem.revoke(session.id, grant.id)
      expect(await File.resolveReference(name, { sessionID: session.id })).toBeUndefined()
      expect(await File.resolveReference(target, { sessionID: session.id })).toBeUndefined()
    })
  })

  test("does not resolve a project file after the session's project read grant is revoked", async () => {
    await using tmp = await tmpdir({
      init: (directory) => Bun.write(path.join(directory, "revoked.csv"), "value\nprivate\n"),
    })
    await withSession(tmp.path, async (session) => {
      expect(await File.resolveReference("revoked.csv", { sessionID: session.id })).toBe(
        path.join(tmp.path, "revoked.csv"),
      )
      const grants = (await SessionFilesystem.list(session.id)).filter((grant) => grant.path === tmp.path)
      for (const grant of grants) await SessionFilesystem.revoke(session.id, grant.id)
      expect(await File.resolveReference("revoked.csv", { sessionID: session.id })).toBeUndefined()
    })
  })

  test("resolves chat file references across connected project roots without guessing ambiguous files", async () => {
    await using source = await tmpdir({
      init: async (directory) => {
        await fs.mkdir(path.join(directory, "ioai_final"), { recursive: true })
        await Bun.write(path.join(directory, "ioai_final", "board.py"), "print('connected')\n")
        await fs.mkdir(path.join(directory, "reports"), { recursive: true })
        await Bun.write(path.join(directory, "reports", "unique.csv"), "value\n1\n")
      },
    })
    await using duplicate = await tmpdir({
      init: async (directory) => {
        await fs.mkdir(path.join(directory, "other"), { recursive: true })
        await Bun.write(path.join(directory, "other", "unique.csv"), "value\n2\n")
      },
    })
    await using project = await tmpdir()
    await withSession(project.path, async (session) => {
      const sourceGrant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: source.path,
        access: "read",
        scope: "project",
      })

      const resolve = (reference: string) =>
        FileRoutes().request(
          `/file/resolve?path=${encodeURIComponent(reference)}&sessionID=${encodeURIComponent(session.id)}`,
        )

      const nested = await resolve("ioai_final/board.py")
      expect(nested.status).toBe(200)
      expect(await nested.json()).toEqual({
        path: path.join(source.path, "ioai_final", "board.py"),
        writable: false,
        scope: "session",
      })

      const bare = await resolve("unique.csv")
      expect(bare.status).toBe(200)
      expect(await bare.json()).toEqual({
        path: path.join(source.path, "reports", "unique.csv"),
        writable: false,
        scope: "session",
      })

      await SessionFilesystem.grant({
        sessionID: session.id,
        path: duplicate.path,
        access: "read",
        scope: "project",
      })
      expect(await (await resolve("unique.csv")).json()).toEqual({ path: null, writable: null, scope: null })
      expect(await (await resolve("../board.py")).json()).toEqual({ path: null, writable: null, scope: null })
      expect(await (await resolve(path.join(source.path, "ioai_final", "board.py"))).json()).toEqual({
        path: path.join(source.path, "ioai_final", "board.py"),
        writable: false,
        scope: "session",
      })

      await SessionFilesystem.revoke(session.id, sourceGrant.id)
      expect(await (await resolve("ioai_final/board.py")).json()).toEqual({ path: null, writable: null, scope: null })
      expect(await (await resolve(path.join(source.path, "ioai_final", "board.py"))).json()).toEqual({
        path: null,
        writable: null,
        scope: null,
      })
      await expect(
        File.read(path.join(source.path, "ioai_final", "board.py"), { sessionID: session.id }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
    })
  })

  test("File authority scopes release every retained read and write binding", async () => {
    await using external = await tmpdir({
      init: async (directory) => {
        await Bun.write(path.join(directory, "paper.md"), "# Paper\n")
        await Bun.write(path.join(directory, "figure.txt"), "figure\n")
      },
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "write",
        scope: "session",
      })
      const source = path.join(external.path, "paper.md")
      const output = path.join(external.path, "export.html")
      const scope = await File.authority(source, { sessionID: session.id })

      await expect(scope.read(path.join(external.path, "figure.txt"))).resolves.toBe(
        path.join(external.path, "figure.txt"),
      )
      await expect(scope.write(output)).resolves.toBe(output)
      scope[Symbol.dispose]()

      await expect(scope.read(source)).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      await expect(scope.write(output)).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
    })
  })

  test("File and File HTTP reads accept an explicit read grant but writes do not", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const target = path.join(external.path, "data.txt")
      await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "read",
        scope: "session",
      })
      expect((await File.read(target, { sessionID: session.id })).content).toBe("external")
      await expect(File.write(target, "mutated", { sessionID: session.id })).rejects.toBeInstanceOf(
        SessionFilesystem.DeniedError,
      )
      expect(await Bun.file(target).text()).toBe("external")

      const response = await FileRoutes().request(
        `/file/content?path=${encodeURIComponent(target)}&sessionID=${encodeURIComponent(session.id)}`,
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ content: "external" })
    })
  })

  test("lets revocation win before a brokered file read", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const target = path.join(external.path, "data.txt")
      const grant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "read",
        scope: "session",
      })
      using _ = File.testing({
        afterReadAuthorization: () => SessionFilesystem.revoke(session.id, grant.id).then(() => undefined),
      })

      await expect(File.read(target, { sessionID: session.id })).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      expect(await Bun.file(target).text()).toBe("external")
    })
  })

  test("stops an open brokered raw stream after its grant is revoked", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.bin"), Buffer.alloc(256 * 1024, 7)),
    })
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const target = path.join(external.path, "data.bin")
      const grant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: external.path,
        access: "read",
        scope: "session",
      })
      const source = await File.rawSource(target, { sessionID: session.id })

      await SessionFilesystem.revoke(session.id, grant.id)

      await expect(new Response(source.stream()).arrayBuffer()).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      await source.close()
    })
  })

  test("HTTP writes cannot use another session’s private grant, including without a session", async () => {
    await using external = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "data.txt"), "external"),
    })
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const owner = await Session.create({})
        const other = await Session.create({})
        await using _ = {
          [Symbol.asyncDispose]: async () => {
            await Promise.all([Session.remove(owner.id), Session.remove(other.id)])
          },
        }
        await SessionFilesystem.grant({
          sessionID: owner.id,
          path: external.path,
          access: "write",
          scope: "session",
        })

        const fetch = Server.internalFetch()
        const target = path.join(external.path, "data.txt")
        const url = (route: string) =>
          `http://openscience.internal${route}?directory=${encodeURIComponent(tmp.path)}&path=${encodeURIComponent(target)}`
        const write = (sessionID?: string) =>
          fetch(url("/file/content"), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              path: target,
              content: "mutated",
              ...(sessionID && { sessionID }),
            }),
          })

        expect((await write()).status).toBe(403)
        expect((await write(other.id)).status).toBe(403)
        expect((await fetch(`${url("/file/content")}&sessionID=${encodeURIComponent(other.id)}`)).status).toBe(403)
        expect((await write(owner.id)).status).toBe(200)
        expect(await Bun.file(target).text()).toBe("mutated")
      },
    })
  })
})
