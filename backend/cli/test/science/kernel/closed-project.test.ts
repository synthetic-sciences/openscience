import { expect, test } from "bun:test"
import { AuthoritySignal } from "../../../src/project/authority-signal"
import { Instance } from "../../../src/project/instance"
import { KernelRuntime, KernelStartupCancelled } from "../../../src/science/kernel/registry"
import type { Kernel } from "../../../src/science/kernel/types"
import { executionSession, fullAccessExecution, tmpdir } from "../../fixture/fixture"

test("a cell that still waits when its project closes starts no process", async () => {
  await using _access = await fullAccessExecution()
  await using tmp = await tmpdir({ git: true })
  const state = { starts: 0 }
  const kernel: Kernel = {
    id: "closed-project",
    language: "closed-project-test",
    ready: true,
    async start() {},
    async execute() {
      return { ok: true, outputs: [], stdout: "", stderr: "" }
    },
    async shutdown() {},
  }
  KernelRuntime.register({
    language: "closed-project-test",
    async get() {
      state.starts++
      return kernel
    },
    async release() {},
    async shutdownAll() {},
  })

  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const held = Promise.withResolvers<void>()
      const holding = Promise.withResolvers<void>()
      const lease = AuthoritySignal.exclusive(async () => {
        holding.resolve()
        await held.promise
      })
      await holding.promise

      // The cell waits for the lease, so the close below cannot find it yet.
      const cell = KernelRuntime.execute(
        {
          projectID: Instance.project.id,
          sessionID: session.id,
          name: "agent",
          language: "closed-project-test",
        },
        "1",
      ).then(
        () => undefined,
        (error) => error,
      )
      await Instance.dispose()
      held.resolve()
      await lease

      expect(await cell).toBeInstanceOf(KernelStartupCancelled)
      expect(state.starts).toBe(0)
    },
  })
})
