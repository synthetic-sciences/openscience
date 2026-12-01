import { sign, createHash } from "node:crypto"
import z from "zod"
import { Network } from "@/settings/network"
import { resolveCredentialFields } from "@/server/routes/settings/credentials"

export namespace GitHubApp {
  export class Unavailable extends Error {}
  export const headers = {
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "OpenScience",
    "X-GitHub-Api-Version": "2026-03-10",
  }
  async function api<T extends z.ZodType>(
    endpoint: string,
    bearer: string,
    schema: T,
    signal: AbortSignal,
    body?: unknown,
  ) {
    const response = await Network.fetch(
      "https://api.github.com" + endpoint,
      {
        headers: { ...headers, Authorization: "Bearer " + bearer },
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
        signal,
      },
      { maxRedirects: 0, maxResponseBytes: 512 * 1024 },
    ).catch(() => {
      signal.throwIfAborted()
      throw new Unavailable("Could not reach GitHub to verify the App connection.")
    })
    if (
      response.status >= 500 ||
      response.status === 429 ||
      (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")
    )
      throw new Unavailable("GitHub is unavailable or rate-limited. Try the App connection again later.")
    if (!response.ok)
      throw new Error(
        "GitHub declined the App request (HTTP " +
          response.status +
          "). Check the installation and repository permissions.",
      )
    const parsed = schema.safeParse(await response.json())
    if (!parsed.success) throw new Error("GitHub returned incomplete App or repository information.")
    return parsed.data as z.output<T>
  }

  async function credential() {
    const fields = await resolveCredentialFields("github-app", {
      required: ["app_id", "installation_id", "private_key"],
    })
    if (!fields) throw new Error("Connect a GitHub App in Customize → Credentials to use the selected repository.")
    return fields
  }
  function keyRevision(fields: Record<string, string>) {
    return createHash("sha256")
      .update(JSON.stringify([fields.app_id, fields.installation_id, fields.private_key]))
      .digest("hex")
  }
  export async function credentialRevision() {
    return keyRevision(await credential())
  }
  export async function installation(repository: string, permission: "read" | "write", signal: AbortSignal) {
    const fields = await credential()
    const { app_id, installation_id, private_key } = fields
    const revision = keyRevision(fields)
    if (![app_id, installation_id].every((id) => /^[1-9]\d{0,15}$/.test(id)))
      throw new Error("Check the saved GitHub App and installation IDs.")
    const part = (object: object) => Buffer.from(JSON.stringify(object)).toString("base64url")
    const now = Math.floor(Date.now() / 1000)
    const signed = part({ alg: "RS256", typ: "JWT" }) + "." + part({ iat: now - 60, exp: now + 540, iss: app_id })
    let signature: Buffer
    try {
      signature = sign("RSA-SHA256", Buffer.from(signed), private_key)
    } catch {
      throw new Error("The saved GitHub App private key could not sign an installation request.")
    }
    const jwt = signed + "." + signature.toString("base64url")
    const app = await api(
      "/app",
      jwt,
      z.object({ id: z.number().int(), slug: z.string().regex(/^[a-z0-9-]+$/i) }),
      signal,
    )
    if (String(app.id) !== app_id) throw new Error("GitHub returned a different App identity.")
    const [owner, name] = repository.split("/")
    const selected = await api(
      "/app/installations/" + installation_id,
      jwt,
      z.object({
        app_id: z.number().int(),
        account: z.object({ login: z.string() }),
        suspended_at: z.string().nullable(),
      }),
      signal,
    )
    if (
      selected.suspended_at ||
      selected.app_id !== app.id ||
      selected.account.login.toLowerCase() !== owner.toLowerCase()
    )
      throw new Error("This GitHub installation cannot publish to the selected repository.")
    const token = await api(
      "/app/installations/" + installation_id + "/access_tokens",
      jwt,
      z.object({ token: z.string().min(1), permissions: z.object({ contents: z.enum(["read", "write"]) }) }),
      signal,
      { repositories: [name], permissions: { contents: permission } },
    )
    if (token.permissions.contents !== permission)
      throw new Error("GitHub returned unexpected installation permissions.")
    const repo = await api(
      "/repos/" + repository,
      token.token,
      z.object({ id: z.number().int().positive(), full_name: z.string() }),
      signal,
    )
    if (repo.full_name.toLowerCase() !== repository.toLowerCase())
      throw new Error("GitHub returned a different repository.")
    return {
      revision,
      identity: { appID: app_id, installationID: installation_id, bot: app.slug + "[bot]", repositoryID: repo.id },
      token: token.token,
    }
  }
}
