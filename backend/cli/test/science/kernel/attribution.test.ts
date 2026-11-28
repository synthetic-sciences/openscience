import { expect, test } from "bun:test"
import { Instance } from "../../../src/project/instance"
import { ExecutionHistory } from "../../../src/science/execution/history"
import { KernelRuntime, type KernelIdentity } from "../../../src/science/kernel/registry"
import { codeHash } from "../../../src/science/notebook/cells"
import { PythonTool } from "../../../src/tool/notebook"
import { executionSession, tmpdir } from "../../fixture/fixture"

test("a python tool run is recorded as the agent, with a code hash and summary line", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const identity: KernelIdentity = {
        projectID: Instance.project.id,
        sessionID: session.id,
        name: "python",
        language: "python",
      }
      const tool = await PythonTool.init()
      try {
        await tool.execute(
          { code: "6 * 7", timeout: 30_000 },
          {
            sessionID: session.id,
            messageID: "message_attr",
            callID: "call_attr",
            agent: "research",
            abort: new AbortController().signal,
            messages: [],
            metadata() {},
            async ask() {},
          },
        )
        const scope = { projectID: Instance.project.id, directory: Instance.directory }
        const runs = await ExecutionHistory.list(scope, session.id)
        expect(runs).toHaveLength(1)
        expect(runs[0]).toMatchObject({ actor: "agent", codeHash: codeHash("6 * 7") })
        expect(runs[0].summaryLine).toContain("42")
        expect(runs[0].kernelName).toBe("python")
        await tool.execute(
          { code: "1 / 0", timeout: 30_000 },
          {
            sessionID: session.id,
            messageID: "message_attr",
            callID: "call_attr_err",
            agent: "research",
            abort: new AbortController().signal,
            messages: [],
            metadata() {},
            async ask() {},
          },
        )
        const after = await ExecutionHistory.list(scope, session.id)
        const failed = after[after.length - 1]
        expect(failed.status).toBe("failed")
        expect(failed.summaryLine).toContain("ZeroDivisionError")
        expect(failed.errorLines?.length).toBeGreaterThan(0)
        expect(failed.errorLines!.length).toBeLessThanOrEqual(5)
      } finally {
        await KernelRuntime.release(identity)
      }
    },
  })
}, 60_000)
