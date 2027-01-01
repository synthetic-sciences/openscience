import { Instance } from "@/project/instance"
import { Plugin } from "../plugin"
import { map, filter, pipe, fromEntries, mapValues } from "remeda"
import z from "zod"
import { fn } from "@synsci/util/fn"
import type { AuthOuathResult } from "@synsci/plugin"
import { NamedError } from "@synsci/util/error"
import { Auth } from "@/auth"
import { State } from "@/project/state"

export namespace ProviderAuth {
  const compute = async () => {
    const methods = pipe(
      await Plugin.list(),
      filter((x) => x.auth?.provider !== undefined),
      map((x) => [x.auth!.provider, x.auth!] as const),
      fromEntries(),
    )
    return { methods }
  }

  type Pending = { directory: string; method: number; label?: string; result: AuthOuathResult; expires: number }
  /** Started sign-ins of every project. A saved credential closes the project
   * instances, and must not lose a sign-in that waits for its result. */
  const pending = new Map<string, Pending>()
  const flow = (providerID: string, flowID?: string) => JSON.stringify([Instance.directory, providerID, flowID])

  const state = Instance.state(compute)

  export function invalidate() {
    State.clear(Instance.directory, compute)
    // Their callbacks can belong to project code that is no longer trusted.
    for (const [key, entry] of pending) if (entry.directory === Instance.directory) pending.delete(key)
  }

  export const Method = z
    .object({
      type: z.union([z.literal("oauth"), z.literal("api")]),
      label: z.string(),
    })
    .meta({
      ref: "ProviderAuthMethod",
    })
  export type Method = z.infer<typeof Method>

  export async function methods() {
    const s = await state().then((x) => x.methods)
    return mapValues(s, (x) =>
      x.methods.map((y): Method => ({
        type: y.type,
        label: y.label,
      })),
    )
  }

  export const Authorization = z
    .object({
      url: z.string(),
      method: z.union([z.literal("auto"), z.literal("code")]),
      instructions: z.string(),
      flowID: z.uuid().optional(),
    })
    .meta({
      ref: "ProviderAuthAuthorization",
    })
  export type Authorization = z.infer<typeof Authorization>

  export const authorize = fn(
    z.object({
      providerID: z.string(),
      method: z.number(),
      label: Auth.ProfileLabel.optional(),
    }),
    async (input): Promise<Authorization | undefined> => {
      const s = await state()
      const method = s.methods[input.providerID]?.methods[input.method]
      if (input.label) {
        if (input.providerID !== "openai-codex") throw new Auth.ProfileError("Named sign-in requires ChatGPT.")
        if (
          (await Auth.profiles(input.providerID)).some((row) => row.label.toLowerCase() === input.label?.toLowerCase())
        )
          throw new Auth.ProfileError("A profile with this name already exists.")
      }
      if (method?.type === "oauth") {
        const result = await method.authorize()
        const flowID = input.label ? crypto.randomUUID() : undefined
        for (const [key, entry] of pending) if (entry.expires < Date.now()) pending.delete(key)
        pending.set(flow(input.providerID, flowID), {
          directory: Instance.directory,
          method: input.method,
          label: input.label,
          result,
          expires: Date.now() + 15 * 60_000,
        })
        return {
          ...(flowID ? { flowID } : {}),
          url: result.url,
          method: result.method,
          instructions: result.instructions,
        }
      }
    },
  )

  export const callback = fn(
    z.object({
      providerID: z.string(),
      method: z.number(),
      code: z.string().optional(),
      flowID: z.uuid().optional(),
    }),
    async (input) => {
      const key = flow(input.providerID, input.flowID)
      const started = pending.get(key)
      if (!started || started.method !== input.method || started.expires < Date.now())
        throw new OauthMissing({ providerID: input.providerID })
      const match = started.result
      let result

      if (match.method === "code") {
        if (!input.code) throw new OauthCodeMissing({ providerID: input.providerID })
        if (started.label) pending.delete(key)
        result = await match.callback(input.code)
      }

      if (match.method === "auto") {
        if (started.label) pending.delete(key)
        result = await match.callback()
      }

      if (result?.type === "success") {
        if (started.label && !("refresh" in result)) throw new OauthCallbackFailed({})
        if ("key" in result) {
          await Auth.set(input.providerID, {
            type: "api",
            key: result.key,
          })
        }
        if ("refresh" in result) {
          const info: Auth.Info = {
            type: "oauth",
            access: result.access,
            refresh: result.refresh,
            expires: result.expires,
          }
          if (result.accountId) {
            info.accountId = result.accountId
          }
          if (started.label && input.providerID === "openai-codex") {
            await Auth.changeProfile(input.providerID, { kind: "add", label: started.label, credential: info })
          } else {
            await Auth.set(input.providerID, info)
          }
        }
        return
      }

      throw new OauthCallbackFailed({})
    },
  )

  export const api = fn(
    z.object({
      providerID: z.string(),
      key: z.string(),
    }),
    async (input) => {
      await Auth.set(input.providerID, {
        type: "api",
        key: input.key,
      })
    },
  )

  export const OauthMissing = NamedError.create(
    "ProviderAuthOauthMissing",
    z.object({
      providerID: z.string(),
    }),
  )
  export const OauthCodeMissing = NamedError.create(
    "ProviderAuthOauthCodeMissing",
    z.object({
      providerID: z.string(),
    }),
  )

  export const OauthCallbackFailed = NamedError.create("ProviderAuthOauthCallbackFailed", z.object({}))
}
