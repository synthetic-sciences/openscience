import z from "zod"
import { Instance } from "@/project/instance"
import { Storage } from "@/storage/storage"
import { WorkerSettings } from "@/config/worker-settings"
import { SubagentBudget } from "./subagent-budget"

/** What a list-started worker ran on: one stretch per model, kept for every such
 * worker whether bounded runs are on or not. Workers started with both lists
 * empty have no record. */
export namespace WorkerRecord {
  /** A limit stop may move a worker to another entry at most this many times. */
  export const MAX_RESUMES = 2
  const Role = z.enum(["deep", "fast"])
  const Entry = WorkerSettings.Entry.extend({ route: WorkerSettings.Route })
  export const Stretch = z.object({
    entry: Entry,
    startedAt: z.number(),
    reason: z.string(),
    unit: SubagentBudget.Unit.optional(),
    grant: z.number().optional(),
    stopReason: z.string().optional(),
  })
  export type Stretch = z.infer<typeof Stretch>
  export const Info = z.object({
    sessionID: z.string(),
    rootSessionID: z.string(),
    role: Role,
    listRole: Role,
    reason: z.string().optional(),
    stretches: z.array(Stretch).min(1),
    skipped: z.array(z.object({ entry: WorkerSettings.Entry, reason: z.string() })),
    resumes: z.number().int().nonnegative(),
  })
  export type Info = z.infer<typeof Info>

  export class ResumeLimitError extends Error {
    constructor() {
      super(`This worker was already resumed ${MAX_RESUMES} times; finish the work yourself.`)
      this.name = "WorkerResumeLimitError"
    }
  }

  const key = (sessionID: string) => ["worker_record", Instance.project.id, sessionID]

  export async function read(sessionID: string): Promise<Info | undefined> {
    const value = await Storage.read<unknown>(key(sessionID)).catch((error) => {
      if (Storage.NotFoundError.isInstance(error)) return undefined
      throw error
    })
    return value === undefined ? undefined : Info.parse(value)
  }

  export async function start(info: Omit<Info, "resumes" | "stretches"> & { stretch: Stretch }): Promise<Info> {
    const { stretch, ...rest } = info
    const value = Info.parse({ ...rest, stretches: [stretch], resumes: 0 })
    await Storage.write(key(info.sessionID), value)
    return value
  }

  /** A new stretch on another entry after a limit stop. */
  export async function resume(sessionID: string, stretch: Stretch): Promise<Info> {
    return Storage.upsert<Info>(key(sessionID), (current) => {
      if (!current) throw new Error(`No worker record for ${sessionID}`)
      const info = Info.parse(current)
      if (info.resumes >= MAX_RESUMES) throw new ResumeLimitError()
      return { ...info, stretches: [...info.stretches, Stretch.parse(stretch)], resumes: info.resumes + 1 }
    })
  }

  /** Mark why the current stretch ended; a later stretch starts without one. */
  export async function stop(sessionID: string, reason: SubagentBudget.Reason): Promise<void> {
    await Storage.upsert<Info>(key(sessionID), (current) => {
      if (!current) throw new Error(`No worker record for ${sessionID}`)
      const info = Info.parse(current)
      const last = info.stretches.length - 1
      return { ...info, stretches: info.stretches.map((s, i) => (i === last ? { ...s, stopReason: reason } : s)) }
    })
  }

  export function current(info: Info): Stretch {
    return info.stretches[info.stretches.length - 1]!
  }
}
