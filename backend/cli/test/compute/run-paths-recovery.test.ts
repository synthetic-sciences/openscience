import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "../../src/config/config"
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

/** What another process sees once a run with a hide rule continued the session. */
async function mark(directory: string, sessionID: string) {
  RunPaths.set({ hide: [path.join(directory, "private")] })
  await Session.claimRunPaths(sessionID)
  RunPaths.reset()
  Session.releaseRunPaths()
}

/** What a job of a new session has in common with the others. */
async function owned(directory: string, capability: "local_job" | "remote_job") {
  await trustProject()
  const session = await Session.create({ workspace: "project" })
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
  "a local job keeps its exit, not its files, when its session gets sandbox paths while it runs",
  async () => {
    await using tmp = await project()
    await using state = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const base = await owned(tmp.path, "local_job")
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
            job("quiet", { pid: child.pid, process_identity: identity, artifact_patterns: undefined }),
          ]),
        )
        const options = { root: state.path, workspace: tmp.path }
        await fs.mkdir(path.join(state.path, "jobs"), { recursive: true })
        try {
          await ComputeJobs.list(options)
          await mark(tmp.path, base.authority.sessionID)
          for (const id of ["live", "quiet"]) await Bun.write(path.join(state.path, "jobs", `${id}.exit`), "0")
          const finished = await ComputeJobs.wait("live", { ...options, timeout: 5_000 })
          expect(finished).toMatchObject({ status: "succeeded", exit_code: 0 })
          expect(finished.artifacts ?? []).toEqual([])
          expect(finished.capture_error).toContain("--sandbox-hide")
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

test("a remote job delivers nothing when its session gets sandbox paths while it runs", async () => {
  await using tmp = await project()
  await using state = await tmpdir()
  const target = path.join(tmp.path, "private", "score.txt")
  const staging = path.join(state.path, "staging", "score.txt")
  await fs.mkdir(path.dirname(staging))
  await Bun.write(staging, "result")
  const owner = { id: "" }
  const provider: ComputeJobs.ModalProvider = {
    volume: (_project, id) => `test-${id}`,
    run: async () => ({ code: 0, outputs: [] }),
    recover: async () => {
      await mark(tmp.path, owner.id)
      return { code: 0, outputs: [{ path: "private/score.txt", staging, size: 6 }] }
    },
    find: async () => undefined,
    close: async () => undefined,
    release: async () => undefined,
  }
  const modal = { app: "a", image: "python:3.12-slim", network: "none" as const, timeoutMinutes: 10, concurrency: 1 }
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const base = await owned(tmp.path, "remote_job")
      owner.id = base.authority.sessionID
      const job = ComputeJobs.Job.parse({
        ...base,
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
  const replaced = path.join(state.path, "staging", "config.yaml")
  await Bun.write(replaced, "remote")
  await Bun.write(path.join(tmp.path, "config.yaml"), "local")
  const modal = { app: "a", image: "python:3.12-slim", network: "none" as const, timeoutMinutes: 10, concurrency: 1 }
  const calls = { close: 0, release: 0 }
  const provider: ComputeJobs.ModalProvider = {
    volume: (_project, id) => `test-${id}`,
    run: async (_context, spec, hooks) => {
      await hooks.created(`sandbox-${spec.id}`)
      throw new ModalAdapter.HarvestError(0, new Error("connection lost"))
    },
    recover: async () => ({
      code: 0,
      outputs: [
        { path: "score.txt", staging, size: 6 },
        { path: "config.yaml", staging: replaced, size: 6 },
      ],
    }),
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
      const request = {
        name: "score",
        command: "true",
        target: { kind: "modal" as const },
        gpu: "none",
        artifacts: ["score.txt", "config.yaml"],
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
      const before = await Bun.file(path.join(state.path, "jobs.json")).text()
      await expect(ComputeJobs.retry(job.id, options)).rejects.toThrow("retry_delivery")
      expect(await Bun.file(path.join(state.path, "jobs.json")).text()).toBe(before)
      expect(await Bun.file(path.join(tmp.path, "score.txt")).exists()).toBe(false)
      expect(calls).toEqual({ close: 0, release: 0 })

      // Its rules hold for each file, also one that the earlier run allowed.
      RunPaths.set({ hide: [path.join(tmp.path, "private")], read: [path.join(tmp.path, "config.yaml")] })
      await Session.claimRunPaths(session.id)
      await ComputeJobs.retry(job.id, options)
      const delivered = await until((current) => current.lifecycle?.resource === "closed")
      expect(delivered.capture_error).toContain("config.yaml is read-only in this run")
      expect(await Bun.file(path.join(tmp.path, "config.yaml")).text()).toBe("local")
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

/** The authority that a real launch writes to `jobs.json`. */
async function stored(directory: string, root: string, sessionID: string) {
  const provider: ComputeJobs.ModalProvider = {
    volume: (_project, id) => `test-${id}`,
    run: async (_context, spec, hooks) => {
      await hooks.created(`sandbox-${spec.id}`)
      throw new ModalAdapter.HarvestError(0, new Error("connection lost"))
    },
    recover: async () => ({ code: 0, outputs: [] }),
    find: async () => undefined,
    close: async () => undefined,
    release: async () => undefined,
  }
  const credentials = { ...modal, tokenId: "ak-test", tokenSecret: "as-test" }
  const options = { root, workspace: directory, modal, provider, credentials }
  const request = {
    name: "launch",
    command: "true",
    target: { kind: "modal" as const },
    gpu: "none",
    artifacts: ["score.txt"],
    sessionID,
  }
  const plan = await ComputeJobs.plan(request, options)
  const job = await ComputeJobs.start({ ...request, approval: plan.digest }, options)
  for (let attempt = 0; attempt < 250; attempt++) {
    const current = await ComputeJobs.get(job.id, options)
    if (current?.lifecycle?.recoverable) return current.authority!
    await Bun.sleep(20)
  }
  throw new Error("the launch did not settle")
}

type Flags = Parameters<typeof RunPaths.set>[0]

/** Remote jobs left running by a session with a read-write folder `data`, which
 * is also its working folder. With `launch`, a run with those flags started them. */
async function remote(directory: string, state: string, data: string, launch?: Flags) {
  await trustProject()
  const session = await Session.create({ workspace: "project" })
  const approve = () =>
    SessionFilesystem.grant({ sessionID: session.id, path: data, access: "write", scope: "session" })
  // A run that does not name the folder uses it only when it was approved during the run.
  const during = launch && !Object.values(launch).flat().includes(data)
  const before = during ? undefined : await approve()
  if (launch) {
    RunPaths.set(launch)
    await Session.claimRunPaths(session.id)
  }
  const grant = before ?? (await approve())
  const authority = await stored(directory, path.join(state, "launch"), session.id)
  RunPaths.reset()
  Session.releaseRunPaths()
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
    authority,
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

for (const [launch, next] of [
  [undefined, "read"],
  [undefined, "hide"],
  ["read", undefined],
  ["hide", undefined],
  ["read", "hide"],
] as const) {
  const named = (rule?: "read" | "hide") => (rule ? `--sandbox-${rule} on it` : "no rule on it")
  test.skipIf(process.platform === "win32")(
    `remote jobs of a session with a working folder, started with ${named(launch)}, go on in a run by name with ${named(next)}`,
    async () => {
      await using tmp = await project()
      await using state = await tmpdir()
      await using data = await tmpdir()
      await using other = await tmpdir()
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          using t = await remote(tmp.path, state.path, data.path, launch && { [launch]: [data.path] })
          expect(t.authority.workspace === data.path).toBe(!launch)
          if (launch) {
            // A process that may not deliver these jobs does not change them.
            const before = await t.stored()
            expect((await ComputeJobs.list(t.options)).map((job) => job.status)).toEqual(["running", "running"])
            await Bun.sleep(300)
            expect(await t.stored()).toBe(before)
            expect(t.calls).toEqual([])
            expect(await t.reached()).toBe(false)
          }

          RunPaths.set(next ? { [next]: [data.path] } : { read: [other.path] })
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
}

for (const limits of [{ hosts: [] }, { deny: ["modal"] }]) {
  test.skipIf(process.platform === "win32")(
    `remote jobs of a session with an approved folder go on in a run with ${Object.keys(limits)[0]}`,
    async () => {
      await using tmp = await project()
      await using state = await tmpdir()
      await using data = await tmpdir()
      const before = await Config.trustedSandbox()
      await Config.setSandbox({ network: "allow" })
      try {
        await Instance.provide({
          directory: tmp.path,
          fn: async () => {
            using t = await remote(tmp.path, state.path, data.path)
            RunPaths.set(limits)
            await Session.claimRunPaths(t.session.id)
            await ComputeJobs.list(t.options)
            const delivered = await t.until("modal", (job) => job.lifecycle?.resource === "closed")
            expect(delivered).toMatchObject({ status: "succeeded", exit_code: 0 })
            expect((await t.until("ssh", t.reached)).status).toBe("running")
          },
        })
      } finally {
        await Config.setSandbox({ network: before.network })
      }
    },
  )
}

test.skipIf(process.platform === "win32")(
  "a network that the user closed still cancels the remote jobs in a run that does not limit the network",
  async () => {
    await using tmp = await project()
    await using state = await tmpdir()
    await using data = await tmpdir()
    const before = await Config.trustedSandbox()
    await Config.setSandbox({ network: "allow" })
    try {
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          using t = await remote(tmp.path, state.path, data.path)
          await Config.setSandbox({ network: "deny" })
          RunPaths.set({ deny: ["modal"] })
          await Session.claimRunPaths(t.session.id)
          await ComputeJobs.list(t.options)
          for (const id of ["modal", "ssh"]) await t.until(id, (job) => job.status === "cancelled")
        },
      })
    } finally {
      await Config.setSandbox({ network: before.network })
    }
  },
)

for (const launch of [undefined, "other", "read"] as const) {
  const how = { other: "with flags on another folder", read: "with --sandbox-read on it" }
  test.skipIf(process.platform === "win32")(
    `a folder that was really taken away still cancels the remote jobs started ${launch ? how[launch] : "without flags"}`,
    async () => {
      await using tmp = await project()
      await using state = await tmpdir()
      await using data = await tmpdir()
      await using other = await tmpdir()
      const flags = { other: { read: [other.path] }, read: { read: [data.path] } }
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          using t = await remote(tmp.path, state.path, data.path, launch && flags[launch])
          await SessionFilesystem.revoke(t.session.id, t.grant.id)
          RunPaths.set({ hide: [path.join(tmp.path, "private")] })
          await Session.claimRunPaths(t.session.id)
          await ComputeJobs.list(t.options)
          for (const id of ["modal", "ssh"]) await t.until(id, (job) => job.status === "cancelled")
          expect(t.calls).toContain("close")
        },
      })
    },
  )
}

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
      const marked = await owned(tmp.path, "local_job")
      await mark(tmp.path, marked.authority.sessionID)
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
