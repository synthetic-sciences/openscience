import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { ComputeJobs } from "../../src/compute/jobs"
import { ModalAdapter } from "../../src/compute/modal/adapter"
import { SshAdapter } from "../../src/compute/ssh/adapter"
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
async function left(directory: string, capability: "local_job" | "remote_job") {
  await trustProject()
  RunPaths.set({ hide: [path.join(directory, "private")] })
  const session = await Session.create({ workspace: "project" })
  RunPaths.reset()
  Session.releaseRunPaths()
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

test.skipIf(process.platform === "win32")(
  "a local job left by a run with sandbox paths keeps its exit, not its files, in a process without flags",
  async () => {
    await using tmp = await project()
    await using state = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const base = await left(tmp.path, "local_job")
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
          JSON.stringify([
            job("live", { pid: child.pid, process_identity: identity }),
            job("ended", {}),
            job("quiet", { artifact_patterns: undefined }),
          ]),
        )
        const options = { root: state.path, workspace: tmp.path }
        await fs.mkdir(path.join(state.path, "jobs"), { recursive: true })
        await Bun.write(path.join(state.path, "jobs", "ended.exit"), "0")
        await Bun.write(path.join(state.path, "jobs", "quiet.exit"), "0")
        try {
          await ComputeJobs.list(options)
          await Bun.write(path.join(state.path, "jobs", "live.exit"), "0")
          for (const id of ["live", "ended"]) {
            const finished = await ComputeJobs.wait(id, { ...options, timeout: 5_000 })
            expect(finished).toMatchObject({ id, status: "succeeded", exit_code: 0 })
            expect(finished.artifacts ?? []).toEqual([])
            expect(finished.capture_error).toContain("--sandbox-hide")
          }
          // Nothing was refused to a job that promised no files.
          const quiet = await ComputeJobs.wait("quiet", { ...options, timeout: 5_000 })
          expect(quiet).toMatchObject({ status: "succeeded", exit_code: 0 })
          expect(quiet.capture_error).toBeUndefined()
        } finally {
          child.kill()
          await child.exited
        }
      },
    })
  },
)

test("a remote job left by a run with sandbox paths delivers nothing in a process without flags", async () => {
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
        ...(await left(tmp.path, "remote_job")),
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

const modal = { app: "a", image: "python:3.12-slim", network: "none" as const, timeoutMinutes: 10, concurrency: 1 }
const host = ComputeJobs.Host.parse({
  id: "lab",
  label: "Lab",
  host: "hpc.example.org",
  user: "researcher",
  port: 22,
  scheduler: "slurm",
  workdir: "/scratch/lab",
  concurrency: 1,
  fingerprint: "SHA256:Qhi22lbcPTt1frRtqU56iDRQ6YjdwJU8EDmi0QCdnbc",
  host_key: "hpc.example.org ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAUsmADCYwCBoe8869NDLxsh3Vvnsd3raFGoMF1h8fXB",
})

/** Remote jobs that a normal session left running, with a read-write folder `data`. */
async function remote(directory: string, state: string, data: string) {
  await trustProject()
  const session = await Session.create({ workspace: "project" })
  const grant = await SessionFilesystem.grant({ sessionID: session.id, path: data, access: "write", scope: "session" })
  const authority = await ExecutionAuthority.require({ sessionID: session.id, capability: "remote_job" })
  expect(authority.writable).toContain(data)
  const job = (id: string, extra: object) =>
    ComputeJobs.Job.parse({
      id,
      name: id,
      authority,
      cwd: directory,
      command: "true",
      scheduler: "none",
      status: "running",
      lifecycle: { execution: "running", delivery: "none", resource: "active", recoverable: false },
      created_at: new Date(Date.now() - 10_000).toISOString(),
      started_at: new Date(Date.now() - 9_000).toISOString(),
      target_label: id,
      ...extra,
    })
  const jobs = [
    job("modal", {
      target: { kind: "modal" },
      artifact_patterns: ["score.txt"],
      remote_id: "sandbox-modal",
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
        volume: "test-modal",
      },
    }),
    job("ssh", {
      target: { kind: "ssh", host_id: host.id },
      scheduler: "slurm",
      remote_id: "slurm:1",
      ssh: {
        protocol: 1,
        host,
        root: "/scratch/lab/ssh",
        cwd: "/scratch/lab/ssh/workspace",
        fingerprint: host.fingerprint,
        uploads: [],
        upload_bytes: 0,
        approval: "a".repeat(64),
      },
    }),
  ]
  const file = path.join(state, "jobs.json")
  await Bun.write(file, JSON.stringify(jobs))

  const staging = path.join(state, "staging", "score.txt")
  await fs.mkdir(path.dirname(staging))
  await Bun.write(staging, "result")
  const calls = [] as string[]
  const provider: ComputeJobs.ModalProvider = {
    volume: (_project, id) => `test-${id}`,
    run: async () => ({ code: 0, outputs: [] }),
    recover: async () => {
      calls.push("recover")
      return { code: 0, outputs: [{ path: "score.txt", staging, size: 6 }] }
    },
    find: async () => undefined,
    close: async () => void calls.push("close"),
    release: async () => void calls.push("release"),
  }
  const log = path.join(state, "ssh-calls")
  const ssh = path.join(state, "ssh")
  await fs.writeFile(
    ssh,
    `#!/bin/sh\necho call >> ${JSON.stringify(log)}\necho '{"exists":true,"cancelled":true,"state":"running"}'\n`,
    { mode: 0o700 },
  )
  const native = SshAdapter.executable
  const executable = spyOn(SshAdapter, "executable").mockImplementation((name) =>
    name === "ssh" ? Promise.resolve(ssh) : native(name),
  )
  const options = {
    root: state,
    workspace: directory,
    hosts: [host],
    provider,
    credentials: { ...modal, tokenId: "ak-test", tokenSecret: "as-test" },
  }
  return {
    session,
    grant,
    options,
    calls,
    stored: () => Bun.file(file).text(),
    reached: () => Bun.file(log).exists(),
    until: async (id: string, ready: (job: ComputeJobs.Job) => boolean | Promise<boolean>) => {
      for (let attempt = 0; attempt < 250; attempt++) {
        const current = await ComputeJobs.get(id, options)
        if (current && (await ready(current))) return current
        await Bun.sleep(20)
      }
      throw new Error(`${id} did not settle: ${JSON.stringify(await ComputeJobs.get(id, options))}`)
    },
    [Symbol.dispose]: () => executable.mockRestore(),
  }
}

test.skipIf(process.platform === "win32")(
  "a read rule on a folder the session could write does not cancel its running remote jobs",
  async () => {
    await using tmp = await project()
    await using state = await tmpdir()
    await using data = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        using t = await remote(tmp.path, state.path, data.path)
        RunPaths.set({ read: [data.path] })
        await Session.claimRunPaths(t.session.id)
        await ComputeJobs.list(t.options)
        const delivered = await t.until("modal", (job) => job.lifecycle?.resource === "closed")
        expect(delivered).toMatchObject({ status: "succeeded", exit_code: 0 })
        expect(await Bun.file(path.join(tmp.path, "score.txt")).text()).toBe("result")
        expect((await t.until("ssh", t.reached)).status).toBe("running")
      },
    })
  },
)

test.skipIf(process.platform === "win32")(
  "a folder that was really taken away still cancels them, also in a run with flags",
  async () => {
    await using tmp = await project()
    await using state = await tmpdir()
    await using data = await tmpdir()
    await using other = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        using t = await remote(tmp.path, state.path, data.path)
        await SessionFilesystem.revoke(t.session.id, t.grant.id)
        RunPaths.set({ read: [other.path] })
        await Session.claimRunPaths(t.session.id)
        await ComputeJobs.list(t.options)
        for (const id of ["modal", "ssh"]) await t.until(id, (job) => job.status === "cancelled")
        expect(t.calls).toContain("close")
      },
    })
  },
)

test.skipIf(process.platform === "win32")("a run with flags leaves the jobs of every other session alone", async () => {
  await using tmp = await project()
  await using state = await tmpdir()
  await using data = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      using t = await remote(tmp.path, state.path, data.path)
      // Beside them: an ended local job, one of a marked session, one without an
      // owner, and a remote result that waits for a retry.
      const [first, second] = JSON.parse(await t.stored()) as ComputeJobs.Job[]
      const local = { ...first!, target: { kind: "local" }, modal: undefined, remote_id: undefined }
      const marked = await left(tmp.path, "local_job")
      const waiting = {
        status: "succeeded",
        exit_code: 0,
        completed_at: new Date().toISOString(),
        lifecycle: { execution: "succeeded", delivery: "failed", resource: "unknown", recoverable: true },
      }
      const jobs = [
        first,
        second,
        { ...local, id: "local" },
        { ...local, id: "marked", authority: marked.authority },
        { ...second!, id: "ownerless", authority: undefined },
        { ...first!, id: "waiting-modal", ...waiting },
        { ...second!, id: "waiting-ssh", artifact_patterns: ["score.txt"], ...waiting },
      ].map((job) => ComputeJobs.Job.parse(job))
      await Bun.write(path.join(state.path, "jobs.json"), JSON.stringify(jobs))
      await fs.mkdir(path.join(state.path, "jobs"), { recursive: true })
      for (const id of ["local", "marked"]) await Bun.write(path.join(state.path, "jobs", `${id}.exit`), "0")
      const before = await t.stored()

      RunPaths.set({ read: [data.path] })
      await Session.create({ workspace: "project" })
      expect(await ComputeJobs.list(t.options)).toHaveLength(jobs.length)
      for (const id of ["waiting-modal", "waiting-ssh"])
        await expect(ComputeJobs.retry(id, t.options)).rejects.toThrow("not part of this run")
      await Bun.sleep(500)
      expect(await t.stored()).toBe(before)
      expect(t.calls).toEqual([])
      expect(await t.reached()).toBe(false)
    },
  })
})
