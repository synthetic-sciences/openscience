import z from "zod"
import { Tool } from "./tool"
import { WorkerStatus } from "@/session/worker-status"
import DESCRIPTION from "./worker-status.txt"

/** Read-only readout for the main agent. The figures ride in the result, never
 * in the description, so the tool contract stays byte-stable across sessions. */
export const WorkerStatusTool = Tool.define("worker_status", {
  description: DESCRIPTION.trim(),
  parameters: z.object({}),
  async execute(_params, ctx) {
    const info = await WorkerStatus.read({ sessionID: ctx.sessionID })
    return { title: "Worker status", output: WorkerStatus.render(info), metadata: {} }
  },
})
