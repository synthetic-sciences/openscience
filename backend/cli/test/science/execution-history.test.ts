import { expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { ExecutionHistory } from "../../src/science/execution/history"
import { ProvenanceEnvelope } from "../../src/science/provenance/envelope"
import { Provenance } from "../../src/science/provenance/store"
import { tmpdir } from "../fixture/fixture"
import { KernelRuntime } from "../../src/science/kernel/registry"
import { AtlasEnvironment } from "../../src/science/kernel/types"
import "../../src/tool/notebook"

test("execution history projects ordered, restart-aware runs and their saved results", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      const record = async (id: string, at: number, incarnation: number, stdout: string, executionSequence?: number) =>
        Provenance.recordOwned(scope, {
          id,
          kind: "run",
          label: "Python execution",
          tool: "python",
          sessionID: "ses_history",
          inputs: { language: "python", code: stdout },
          status: "ok",
          provenance: ProvenanceEnvelope.create({
            kind: "kernel",
            projectID: Instance.project.id,
            sessionID: "ses_history",
            runID: id,
            code: stdout,
            kernel: {
              id: "kernel-history",
              language: "python",
              environmentName: "analysis",
              interpreter: { name: "Python", binary: "/usr/bin/python3", version: "3.12" },
              incarnation,
            },
            status: "succeeded",
            outputs: [
              ProvenanceEnvelope.output({
                kind: "artifact",
                label: "result.csv",
                path: "result.csv",
                content: stdout,
                createdAt: at + 25,
              }),
            ],
            createdAt: at,
            startedAt: at,
            completedAt: at + 25,
          }),
          meta: {
            stdout,
            stderr: "",
            result: stdout,
            resources: { memory_bytes: 4096 },
            ...(executionSequence !== undefined ? { executionSequence } : {}),
          },
        } as Parameters<typeof Provenance.record>[0])

      const first = await record("run_history_1", 1_000, 1, "first")
      const second = await record("run_history_2", 2_000, 2, "second")
      const artifact = await Provenance.recordOwned(scope, {
        id: "artifact-version:result",
        kind: "artifact",
        label: "Result · version 1",
        artifactType: "dataset",
        contentHash: "a".repeat(64),
        size: 12,
        meta: { artifactID: "art_result", versionID: "ver_result" },
      } as Parameters<typeof Provenance.record>[0])
      await Provenance.linkOwned(scope, { from: second.id, to: artifact.id, relation: "produced" })

      const history = await ExecutionHistory.list(scope, "ses_history")
      expect(history).toHaveLength(2)
      expect(history[0]).toMatchObject({
        id: "run_history_1",
        sequence: 1,
        language: "python",
        environment: { restart_boundary: false, incarnation: { status: "available", value: 1 } },
        timing: { duration_ms: { status: "available", value: 25 } },
        resources: { status: "available", value: { memory_bytes: 4096 } },
      })
      expect(history[1]).toMatchObject({
        id: "run_history_2",
        sequence: 2,
        environment: { restart_boundary: true, incarnation: { status: "available", value: 2 } },
        artifacts: [{ id: artifact.id, artifact_id: "art_result", version_id: "ver_result" }],
      })
      expect(history[1]!.files).toEqual([
        { path: "result.csv", sha256: expect.stringMatching(/^[a-f0-9]{64}$/), size: 6 },
      ])
      expect(first.id).toBe("run_history_1")
    },
  })
})

test("execution history keeps a persisted cross-language order when timestamps tie", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      const tied = 1_000
      for (const [id, tool, sequence] of [
        ["run_z_first", "python", 1],
        ["run_a_second", "r", 2],
      ] as const) {
        await Provenance.recordOwned(scope, {
          id,
          kind: "run",
          label: `${tool} execution`,
          tool,
          sessionID: "ses_tied",
          inputs: { language: tool, code: id },
          status: "ok",
          provenance: ProvenanceEnvelope.create({
            kind: "kernel",
            projectID: Instance.project.id,
            sessionID: "ses_tied",
            runID: id,
            code: id,
            kernel: { id: `kernel-${tool}`, language: tool, incarnation: 1 },
            status: "succeeded",
            outputs: [],
            createdAt: tied,
            startedAt: tied,
            completedAt: tied,
          }),
          meta: { executionSequence: sequence },
        } as Parameters<typeof Provenance.record>[0])
      }

      const history = await ExecutionHistory.list(scope, "ses_tied")
      expect(history.map((item) => [item.id, item.sequence])).toEqual([
        ["run_z_first", 1],
        ["run_a_second", 2],
      ])
    },
  })
})

test("restore converts a dead backend's running execution into a durable interrupted record", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const sessionID = "ses_execution_crash_recovery"
      const queued = await ExecutionHistory.submit({
        sessionID,
        language: "python",
        environmentName: "analysis",
        kernelName: "python",
        code: "important_value = expensive_step()",
        messageID: "message_crash",
        callID: "call_crash",
      })
      await ExecutionHistory.start(queued, {
        startedAt: 1_000,
        kernelID: "kernel-crash-history",
        incarnation: 3,
        environment: {
          cwd: tmp.path,
          interpreter: { name: "analysis", binary: "/usr/bin/python3", version: "Python 3.12" },
          atlas: AtlasEnvironment,
          sandbox: {
            requested: true,
            enforced: false,
            backend: "none",
            network: "deny",
            platform: process.platform,
            available: false,
          },
        },
      })

      const running = await ExecutionHistory.list(
        { projectID: Instance.project.id, directory: Instance.directory },
        sessionID,
      )
      expect(running).toMatchObject([
        {
          id: queued.id,
          sequence: 1,
          status: "running",
          code: { status: "available", value: "important_value = expensive_step()" },
          environment: {
            name: { status: "available", value: "analysis" },
            kernel_id: { status: "available", value: "kernel-crash-history" },
            incarnation: { status: "available", value: 3 },
            interpreter: {
              status: "available",
              value: { name: "analysis", binary: "/usr/bin/python3" },
            },
          },
          provenance_id: null,
          message_id: "message_crash",
          call_id: "call_crash",
        },
      ])

      await ExecutionHistory.orphanForTests(sessionID, queued.sequence)
      await KernelRuntime.restoreSession(Instance.project.id, sessionID)
      const recovered = await ExecutionHistory.list(
        { projectID: Instance.project.id, directory: Instance.directory },
        sessionID,
      )
      expect(recovered).toHaveLength(1)
      expect(recovered[0]).toMatchObject({
        id: queued.id,
        sequence: 1,
        status: "interrupted",
        result: {
          summary: "Execution interrupted during backend recovery",
          error: expect.stringContaining("stopped before this execution recorded a terminal result"),
        },
        timing: {
          started_at: { status: "available", value: new Date(1_000).toISOString() },
          completed_at: { status: "available", value: expect.any(String) },
          duration_ms: { status: "available", value: expect.any(Number) },
        },
        provenance_id: null,
      })
    },
  })
})

test("a run recorded without a sequence does not take a kernel execution's number", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      const kernel = (id: string, at: number, executionSequence: number) =>
        Provenance.recordOwned(scope, {
          id,
          kind: "run",
          label: "Python execution",
          tool: "python",
          sessionID: "ses_sequence",
          inputs: { language: "python", code: "print(1)" },
          status: "ok",
          provenance: ProvenanceEnvelope.create({
            kind: "kernel",
            projectID: Instance.project.id,
            sessionID: "ses_sequence",
            runID: id,
            code: "print(1)",
            kernel: {
              id: "kernel-sequence",
              language: "python",
              environmentName: "analysis",
              interpreter: { name: "Python", binary: "/usr/bin/python3", version: "3.12" },
              incarnation: 1,
            },
            status: "succeeded",
            outputs: [],
            createdAt: at,
            startedAt: at,
            completedAt: at,
          }),
          meta: { executionSequence },
        } as Parameters<typeof Provenance.record>[0])

      // Exactly what tool/bash.ts records: a local_compute envelope with no
      // executionSequence, which is why it takes the synthetic branch.
      const shell = () =>
        Provenance.recordOwned(scope, {
          id: "run_shell",
          kind: "run",
          label: "ls",
          tool: "bash",
          sessionID: "ses_sequence",
          inputs: { command: "ls" },
          status: "ok",
          provenance: ProvenanceEnvelope.create({
            kind: "local_compute",
            projectID: Instance.project.id,
            sessionID: "ses_sequence",
            runID: "run_shell",
            code: "ls",
            host: { platform: "linux", arch: "x64" },
            status: "succeeded",
            outputs: [],
            createdAt: 2_000,
            startedAt: 2_000,
            completedAt: 2_000,
          }),
          meta: { exit: 0 },
        } as Parameters<typeof Provenance.record>[0])

      await kernel("run_kernel_1", 1_000, 1)
      await shell()
      await kernel("run_kernel_2", 3_000, 2)

      const history = await ExecutionHistory.list(scope, "ses_sequence")
      // The agent reads sequence as "execution N of this session", so two
      // records claiming the same number contradicts the durable journal.
      const numbers = history.map((record) => record.sequence)
      expect(new Set(numbers).size).toBe(numbers.length)
      expect(history.find((record) => record.id === "run_kernel_1")?.sequence).toBe(1)
      expect(history.find((record) => record.id === "run_kernel_2")?.sequence).toBe(2)
    },
  })
}, 30_000)

test("a queued kernel execution keeps its number from a finished shell run", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      // A kernel run that has not finished has no provenance node yet, so it is
      // only visible in the journal. Reserving ordinals from the graph alone
      // would hand its number to the next run that has no ordinal of its own.
      const queued = await ExecutionHistory.submit({
        sessionID: "ses_queued",
        language: "python",
        environmentName: "analysis",
        kernelName: "python3",
        code: "print(1)",
      })

      // Exactly what tool/bash.ts records: a local_compute envelope with no
      // executionSequence, which is why it takes the synthetic branch.
      await Provenance.recordOwned(scope, {
        id: "run_shell_queued",
        kind: "run",
        label: "ls",
        tool: "bash",
        sessionID: "ses_queued",
        inputs: { command: "ls" },
        status: "ok",
        provenance: ProvenanceEnvelope.create({
          kind: "local_compute",
          projectID: Instance.project.id,
          sessionID: "ses_queued",
          runID: "run_shell_queued",
          code: "ls",
          host: { platform: "linux", arch: "x64" },
          status: "succeeded",
          outputs: [],
          createdAt: 2_000,
          startedAt: 2_000,
          completedAt: 2_000,
        }),
        meta: { exit: 0 },
      } as Parameters<typeof Provenance.record>[0])

      const history = await ExecutionHistory.list(scope, "ses_queued")
      expect(history.find((record) => record.id === queued.id)?.sequence).toBe(1)
      expect(history.find((record) => record.id === "run_shell_queued")?.sequence).toBe(2)
    },
  })
}, 30_000)

test("journal records written before the attribution fields still list", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const { Storage } = await import("../../src/storage/storage")
      const sessionID = "ses_legacy_journal"
      await Storage.write(["execution_history", Instance.project.id, sessionID, "000000000001"], {
        version: 1,
        id: "execution-legacy",
        project_id: Instance.project.id,
        session_id: sessionID,
        sequence: 1,
        status: "queued",
        language: "python",
        code: "x = 1",
        environment_name: "analysis",
        kernel_name: "python",
        created_at: new Date().toISOString(),
        files: [],
        owner: { pid: process.pid, boot: "legacy-boot" },
      })
      const listed = await ExecutionHistory.list(
        { projectID: Instance.project.id, directory: Instance.directory },
        sessionID,
      )
      expect(listed).toHaveLength(1)
      expect(listed[0]!.id).toBe("execution-legacy")
      expect(listed[0]!.actor).toBeUndefined()
      expect(listed[0]!.notebook).toBeUndefined()
    },
  })
})

test("attribution, cell and summary fields round-trip through list", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const sessionID = "ses_attribution"
      const queued = await ExecutionHistory.submit({
        sessionID,
        language: "python",
        environmentName: "analysis",
        kernelName: "python",
        code: "x = 1",
        actor: "person",
        notebook: "a.ipynb",
        cellKey: "id:abc",
        cellPosition: 3,
      })
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      let [record] = await ExecutionHistory.list(scope, sessionID)
      expect(record).toMatchObject({ actor: "person", notebook: "a.ipynb", cellKey: "id:abc", cellPosition: 3 })
      await ExecutionHistory.complete(queued, {
        status: "succeeded",
        completedAt: Date.now(),
        summaryLine: "ok",
        variables: [{ name: "x", descriptor: "int 1", previous: "int 0" }],
        codeHash: "h1",
      })
      ;[record] = await ExecutionHistory.list(scope, sessionID)
      expect(record).toMatchObject({
        actor: "person",
        cellKey: "id:abc",
        summaryLine: "ok",
        codeHash: "h1",
        variables: [{ name: "x", descriptor: "int 1", previous: "int 0" }],
      })
    },
  })
})

test("summaryLine is stored secret-redacted", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const sessionID = "ses_summary_redact"
      const value = ["sk", "live", "abcdef1234567890"].join("-")
      const queued = await ExecutionHistory.submit({
        sessionID,
        language: "python",
        environmentName: "analysis",
        kernelName: "python",
        code: "x = 1",
      })
      await ExecutionHistory.complete(queued, {
        status: "succeeded",
        completedAt: Date.now(),
        summaryLine: `printed api_key = "${value}"`,
      })
      const [record] = await ExecutionHistory.list(
        { projectID: Instance.project.id, directory: Instance.directory },
        sessionID,
      )
      expect(record!.summaryLine).not.toContain(value)
      expect(record!.summaryLine).toContain("[REDACTED]")
    },
  })
})
