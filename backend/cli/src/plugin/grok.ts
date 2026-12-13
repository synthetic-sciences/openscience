import type { Hooks } from "@synsci/plugin"
import z from "zod"
import { Auth, OAUTH_DUMMY_KEY } from "../auth"

export const GROK_PROVIDER = "xai-subscription"
export const GROK_ENDPOINT = "https://cli-chat-proxy.grok.com/v1"
const issuer = "https://auth.x.ai/oauth2"
const device = z.object({
  device_code: z.string().min(1),
  user_code: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
  verification_uri: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().positive().default(5),
})
const token = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
})

export function grokClientID() {
  return process.env.OPENSCIENCE_XAI_OAUTH_CLIENT_ID?.trim()
}

async function exchange(path: string, client: string, fields: Record<string, string>, timeout = 15_000) {
  return fetch(issuer + path, {
    method: "POST",
    body: new URLSearchParams({ client_id: client, ...fields }),
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  })
}

async function credentials(response: Response, previous?: Auth.Oauth): Promise<Auth.Oauth> {
  const parsed = token.safeParse(await response.json())
  if (!parsed.success) throw new Error("xAI returned an incomplete sign-in response.")
  const refresh = parsed.data.refresh_token ?? previous?.refresh
  if (!refresh) throw new Error("Sign in again to allow continued Grok access.")
  return {
    type: "oauth",
    access: parsed.data.access_token,
    refresh,
    expires: Date.now() + parsed.data.expires_in * 1000,
  }
}

const renewing = new Map<string, Promise<Auth.Oauth>>()

async function renew(client: string, previous: Auth.Oauth) {
  const pending = renewing.get(previous.refresh)
  if (pending) return pending
  const task = (async () => {
    const response = await exchange("/token", client, { grant_type: "refresh_token", refresh_token: previous.refresh })
    if (!response.ok) throw new Error("Could not renew Grok access. Sign in again in Models.")
    const next = await credentials(response, previous)
    if (!(await Auth.renew(GROK_PROVIDER, previous, next)))
      throw new Error("Grok connection changed. Retry the request.")
    return next
  })().finally(() => renewing.delete(previous.refresh))
  renewing.set(previous.refresh, task)
  return task
}

export async function GrokAuthPlugin(): Promise<Hooks> {
  // Only a deployment with its own registered public client can offer device sign-in.
  const client = grokClientID()
  if (!client) return {}
  let currentAttempt = 0
  return {
    auth: {
      provider: GROK_PROVIDER,
      methods: [
        {
          type: "oauth",
          label: "Sign in with Grok (device code)",
          async authorize() {
            const attempt = ++currentAttempt
            const checkAttempt = () => {
              if (attempt !== currentAttempt) throw new Error("A newer Grok sign-in has started.")
            }
            const response = await exchange("/device/code", client, { scope: "openid offline_access grok-cli:access" })
            if (!response.ok) throw new Error("xAI could not start device sign-in. Check the configured public client.")
            const parsed = device.safeParse(await response.json())
            if (!parsed.success) throw new Error("xAI returned an incomplete device code.")
            checkAttempt()
            const code = parsed.data
            const url = new URL(code.verification_uri)
            if (
              url.username ||
              url.password ||
              !["https://auth.x.ai", "https://accounts.x.ai", "https://grok.com", "https://x.ai"].includes(url.origin)
            )
              throw new Error("Unexpected Grok sign-in address.")
            const deadline = Date.now() + Math.min(code.expires_in, 900) * 1000
            let started = false
            return {
              method: "auto",
              url: url.href,
              instructions: "Enter code " + code.user_code + " on the Grok sign-in page.",
              async callback() {
                if (started) throw new Error("This sign-in has already been used.")
                checkAttempt()
                started = true
                let interval = Math.max(code.interval, 1) * 1000
                while (Date.now() + interval < deadline) {
                  await Bun.sleep(interval)
                  checkAttempt()
                  const remaining = deadline - Date.now()
                  if (remaining <= 0) break
                  const result = await exchange(
                    "/token",
                    client,
                    {
                      device_code: code.device_code,
                      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                    },
                    Math.min(15_000, remaining),
                  )
                  if (result.ok) {
                    const info = await credentials(result)
                    checkAttempt()
                    return { ...info, type: "success" }
                  }
                  const error = z.object({ error: z.string() }).safeParse(await result.json().catch(() => undefined))
                  if (!error.success) throw new Error("Grok sign-in failed. Try again.")
                  if (error.data.error === "slow_down") interval += 5_000
                  else if (error.data.error === "expired_token") break
                  else if (error.data.error !== "authorization_pending")
                    throw new Error("Grok sign-in was declined. Try again.")
                }
                throw new Error("The Grok sign-in code expired. Start again for a new code.")
              },
            }
          },
        },
      ],
      async loader() {
        return {
          apiKey: OAUTH_DUMMY_KEY,
          baseURL: GROK_ENDPOINT,
          async fetch(input: RequestInfo | URL, init?: RequestInit) {
            const url = new URL(input instanceof Request ? input.url : input.toString())
            if (
              url.username ||
              url.password ||
              url.origin !== new URL(GROK_ENDPOINT).origin ||
              !["/v1/responses", "/v1/chat/completions"].includes(url.pathname)
            )
              throw new Error("Grok sign-in only authorizes requests to the Grok subscription service.")
            const current = await Auth.get(GROK_PROVIDER)
            if (current?.type !== "oauth") throw new Error("Grok disconnected. Sign in again in Models.")
            const info = current.expires <= Date.now() + 60_000 ? await renew(client, current) : current
            const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
            headers.set("authorization", "Bearer " + info.access)
            return fetch(input, { ...init, headers, redirect: "error" })
          },
        }
      },
    },
  }
}
