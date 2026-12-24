import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { ComputeJobs } from "../../src/compute/jobs"
import { ModalAdapter } from "../../src/compute/modal/adapter"
import { CredentialProcessLedger } from "../../src/credentials/process-ledger"
import { ExecutionAuthority } from "../../src/project/execution"
import { Instance } from "../../src/project/instance"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Session } from "../../src/session"
import { SessionFilesystem } from "../../src/session/filesystem"
import { tmpdir, trustProject } from "../fixture/fixture"

afterEach(() => {
  RunPaths.reset()
  Session.releaseRunPaths()
})

/** A job of a session that ran with extra sandbox paths, as the ended run left it. */
async function left(directory: string, capability: "local_job" | "remote_job", flags: boolean) {
  await trustProject()
  RunPaths.set({ hide: [path.join(directory, "private")] })
  const session = await Session.create({ workspace: "project" })
  RunPaths.reset()
  Session.releaseRunPaths()
  if (flags) RunPaths.set({ read: [path.join(directory, "private")] })
  return {
    authority: await ExecutionAuthority.require({ sessionID: session.id, capability }),
    cwd: directory,
    command: "true",
    scheduler: "none",
    created_at: new Date(Date.now() - 10_000).toISOString(),
    started_at: new Date(Date.now() - 9_000).toISOString(),
    artifact_patterns: ["private/*"],
  }
}

async function project() {
  const tmp = await tmpdir()
  await fs.mkdir(path.join(tmp.path, "private"))
  await Bun.write(path.join(tmp.path, "private", "score.txt"), "hidden")
  return tmp
}

for (const flags of [false, true]) {
  const where = flags ? "in a run with other flags" : "in a process without flags"
  test.skipIf(process.platform === "win32")(
    `a local job left by a run with sandbox paths keeps its exit, not its files, ${where}`,
    async () => {
      await using tmp = await project()
      await using state = await tmpdir()
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const base = await left(tmp.path, "local_job", flags)
          // One job is still running when the next process finds it, one has ended.
          const child = Bun.spawn(["sleep", "30"])
          const identity = await CredentialProcessLedger.identity(child.pid)
          const job = (id: string, extra: object) =>
            ComputeJobs.Job.parse({
              ...base,
              id,
              name: id,
              target: { kind: "local" },
              target_label: "Local",
              status: "running",
              lifecycle: { execution: "running", delivery: "none", resource: "active", recoverable: false },
              ...extra,
            })
          await Bun.write(
            path.join(state.path, "jobs.json"),
            JSON.stringify([job("live", { pid: child.pid, process_identity: identity }), job("ended", {})]),
          )
          const options = { root: state.path, workspace: tmp.path }
          await fs.mkdir(path.join(state.path, "jobs"), { recursive: true })
          await Bun.write(path.join(state.path, "jobs", "ended.exit"), "0")
          try {
            await ComputeJobs.list(options)
            await Bun.write(path.join(state.path, "jobs", "live.exit"), "0")
            for (const id of ["live", "ended"]) {
              const finished = await ComputeJobs.wait(id, { ...options, timeout: 5_000 })
              expect(finished).toMatchObject({ id, status: "succeeded", exit_code: 0 })
              expect(finished.artifacts ?? []).toEqual([])
              expect(finished.capture_error).toContain("--sandbox-hide")
            }
          } finally {
            child.kill()
            await child.exited
          }
        },
      })
    },
  )

  test(`a remote job left by a run with sandbox paths delivers nothing ${where}`, async () => {
    await using tmp = await project()
    await using state = await tmpdir()
    const target = path.join(tmp.path, "private", "score.txt")
    const staging = path.join(state.path, "staging", "score.txt")
    await fs.mkdir(path.dirname(staging))
    await Bun.write(staging, "result")
    const provider: ComputeJobs.ModalProvider = {
      volume: (_project, id) => `test-${id}`,
      run: async () => ({ code: 0, outputs: [] }),
      recover: async () => ({ code: 0, outputs: [{ path: "private/score.txt", staging, size: 6 }] }),
      find: async () => undefined,
      close: async () => undefined,
      release: async () => undefined,
    }
    const modal = { app: "a", image: "python:3.12-slim", network: "none" as const, timeoutMinutes: 10, concurrency: 1 }
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const job = ComputeJobs.Job.parse({
          ...(await left(tmp.path, "remote_job", flags)),
          id: "remote",
          name: "remote",
          target: { kind: "modal" },
          target_label: "Modal",
          status: "running",
          lifecycle: { execution: "running", delivery: "none", resource: "active", recoverable: false },
          remote_id: "sandbox-remote",
          modal: {
            app: modal.app,
            image: modal.image,
            packages: [],
            gpu: "none",
            network: modal.network,
            timeout_minutes: modal.timeoutMinutes,
            uploads: [],
            upload_bytes: 0,
            approval: "a".repeat(64),
            sdk: ModalAdapter.VERSION,
            volume: "test-remote",
          },
        })
        await Bun.write(path.join(state.path, "jobs.json"), JSON.stringify([job]))
        const options = {
          root: state.path,
          workspace: tmp.path,
          provider,
          credentials: { ...modal, tokenId: "ak-test", tokenSecret: "as-test" },
        }
        const finished = await ComputeJobs.wait("remote", { ...options, timeout: 5_000 })
        expect(finished).toMatchObject({ status: "succeeded", exit_code: 0 })
        const settled = await (async () => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const current = await ComputeJobs.get("remote", options)
            if (current?.capture_error) return current
            await Bun.sleep(20)
          }
        })()
        expect(settled?.capture_error).toContain("--sandbox-hide")
        expect(settled?.lifecycle?.recoverable).toBe(true)
        expect(await Bun.file(target).text()).toBe("hidden")
      },
    })
  })
}

test("a remote result left undelivered is delivered to the run that continues its session, under its rules", async () => {
  await using tmp = await project()
  await using state = await tmpdir()
  await using data = await tmpdir()
  const staging = path.join(state.path, "staging", "score.txt")
  await fs.mkdir(path.dirname(staging))
  await Bun.write(staging, "result")
  const modal = { app: "a", image: "python:3.12-slim", network: "none" as const, timeoutMinutes: 10, concurrency: 1 }
  const calls = { close: 0, release: 0 }
  const provider: ComputeJobs.ModalProvider = {
    volume: (_project, id) => `test-${id}`,
    run: async (_context, spec, hooks) => {
      await hooks.created(`sandbox-${spec.id}`)
      throw new ModalAdapter.HarvestError(0, new Error("connection lost"))
    },
    recover: async () => ({ code: 0, outputs: [{ path: "score.txt", staging, size: 6 }] }),
    find: async () => undefined,
    close: async () => void calls.close++,
    release: async () => void calls.release++,
  }
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await trustProject()
      RunPaths.set({ read: [data.path], hide: [path.join(tmp.path, "private")] })
      const session = await Session.create({ workspace: "project" })
      // Stands for the grant a run flag gives: it ends with the run.
      const grant = await SessionFilesystem.grant({
        sessionID: session.id,
        path: data.path,
        access: "read",
        scope: "session",
      })
      const request = {
        name: "score",
        command: "true",
        target: { kind: "modal" as const },
        gpu: "none",
        artifacts: ["score.txt"],
        sessionID: session.id,
      }
      const options = {
        root: state.path,
        workspace: tmp.path,
        modal,
        provider,
        credentials: { ...modal, tokenId: "ak-test", tokenSecret: "as-test" },
      }
      const plan = await ComputeJobs.plan(request, options)
      const job = await ComputeJobs.start({ ...request, approval: plan.digest }, options)
      const until = async (ready: (job: ComputeJobs.Job) => boolean) => {
        for (let attempt = 0; attempt < 200; attempt++) {
          const current = await ComputeJobs.get(job.id, options)
          if (current && ready(current)) return current
          await Bun.sleep(20)
        }
        throw new Error("the job did not settle")
      }
      await until((current) => current.lifecycle?.recoverable === true)
      expect(await Bun.file(path.join(state.path, "jobs.json")).text()).not.toContain(data.path)

      // The run ends. A process that does not continue the session gets nothing.
      RunPaths.reset()
      Session.releaseRunPaths()
      await SessionFilesystem.revoke(session.id, grant.id)
      await ComputeJobs.retry(job.id, options)
      const refused = await until((current) => !!current.capture_error)
      expect(refused.capture_error).toContain("retry_delivery")
      expect(refused.lifecycle).toMatchObject({ delivery: "failed", recoverable: true })
      expect(await Bun.file(path.join(tmp.path, "score.txt")).exists()).toBe(false)
      expect(calls).toEqual({ close: 0, release: 0 })

      RunPaths.set({ hide: [path.join(tmp.path, "private")] })
      await Session.claimRunPaths(session.id)
      await ComputeJobs.retry(job.id, options)
      const delivered = await until((current) => current.lifecycle?.resource === "closed")
      expect(delivered.capture_error).toBeUndefined()
      expect(delivered.artifacts?.map((item) => item.path)).toEqual(["score.txt"])
      expect(await Bun.file(path.join(tmp.path, "score.txt")).text()).toBe("result")
    },
  })
})
