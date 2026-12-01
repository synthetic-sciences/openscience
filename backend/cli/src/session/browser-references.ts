import { publicReference } from "@synsci/util/public-reference"
import z from "zod"
import { HTTPException } from "hono/http-exception"
import { Storage } from "../storage/storage"
import { Session } from "."
import { Instance } from "../project/instance"

export namespace BrowserReferences {
  const Source = z.object({ url: z.string(), publisher: z.enum(["arXiv", "PubMed", "PMC"]) })
  export const State = z.object({
    revision: z.number().int().nonnegative(),
    active: Source.extend({ phase: z.enum(["reading", "paused"]), started: z.number() }).optional(),
    evidence: z.array(Source.extend({ id: z.string(), excerpt: z.string(), captured: z.number() })),
  })
  type State = z.infer<typeof State>
  const Input = z.discriminatedUnion("action", [
    z.object({ action: z.literal("start"), url: z.string().max(2048) }),
    z.object({ action: z.literal("pause") }),
    z.object({ action: z.literal("resume") }),
    z.object({ action: z.literal("discard") }),
    z.object({ action: z.literal("save"), excerpt: z.string().trim().min(1).max(2000) }),
    z.object({ action: z.literal("remove"), id: z.string().uuid() }),
  ])
  export const Change = z.object({ revision: z.number().int().nonnegative(), change: Input })
  const key = (sessionID: string) => ["browser_reference", Instance.project.id, sessionID]
  const empty = (): State => ({ revision: 0, evidence: [] })

  export async function read(sessionID: string): Promise<State> {
    await Session.get(sessionID)
    return Storage.read<State>(key(sessionID)).catch((error) => {
      if (Storage.NotFoundError.isInstance(error)) return empty()
      throw error
    })
  }

  export async function change(sessionID: string, input: z.infer<typeof Change>): Promise<State> {
    // Serialize with session removal, so a concurrent capture cannot recreate
    // excerpts after the session's deletion has completed.
    return Session.whilePresent(sessionID, () =>
      Storage.upsert<State>(key(sessionID), (record) => {
        const state = record ?? empty()
        if (state.revision !== input.revision)
          throw new HTTPException(409, {
            message: "This reference changed in another window. Review its current state and try again.",
          })
        const active = state.active
        const change = input.change
        switch (change.action) {
          case "start": {
            if (active) throw new HTTPException(409, { message: "Finish or discard the current reference first." })
            const reference = publicReference(change.url)
            if (!reference)
              throw new HTTPException(400, { message: "Choose a public arXiv, PubMed or PMC article URL." })
            state.active = { ...reference, phase: "reading", started: Date.now() }
            break
          }
          case "pause":
          case "resume": {
            if (!active || active.phase !== (change.action === "pause" ? "reading" : "paused"))
              throw new HTTPException(409, { message: "The reference is no longer in that reading state." })
            active.phase = change.action === "pause" ? "paused" : "reading"
            break
          }
          case "save": {
            if (active?.phase !== "reading")
              throw new HTTPException(409, { message: "Resume reading before saving an excerpt." })
            const excerpt = change.excerpt
              .normalize("NFC")
              .replace(/[\p{Cf}\p{Cc}\s]+/gu, " ")
              .trim()
            if (!excerpt) throw new HTTPException(400, { message: "Select a passage with readable text." })
            if (state.evidence.length >= 100)
              throw new HTTPException(400, {
                message: "This conversation holds 100 excerpts. Remove one to save another.",
              })
            state.evidence.unshift({
              url: active.url,
              publisher: active.publisher,
              id: crypto.randomUUID(),
              captured: Date.now(),
              excerpt,
            })
            delete state.active
            break
          }
          case "discard":
            delete state.active
            break
          case "remove":
            state.evidence = state.evidence.filter((item) => item.id !== change.id)
            break
        }
        state.revision++
        return state
      }),
    )
  }
}
