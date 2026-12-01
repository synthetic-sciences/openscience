import { sign, createHash } from "node:crypto"
import { devNull } from "node:os"
import path from "node:path"
import { Sandbox } from "@/sandbox/sandbox"
import { Config } from "@/config/config"
import { OpenScience } from "@/openscience"
import z from "zod"
import { Network } from "@/settings/network"
import { resolveCredentialFields } from "@/server/routes/settings/credentials"
import { ProcessOutput } from "@/util/process-output"
import { SessionFilesystem } from "@/session/filesystem"

export namespace GitHubPublish {
  const sha = z.string().regex(/^[0-9a-f]{40}$/)
  const zero = "0".repeat(40)
  const packLimit = 32 * 1024 * 1024
  const gitEnvironment = () => ({
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_GRAFT_FILE: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
  })

  async function git(sessionID: string, cwd: string, args: string[], signal: AbortSignal, input?: string) {
    signal.throwIfAborted()
    const wrapped = Sandbox.wrapArgv({
      file: "git",
      args: ["-c", "core.hooksPath=" + devNull, "-c", "core.fsmonitor=false", ...args],
      workspace: [],
      readable: await SessionFilesystem.processReadRoots(sessionID),
      unreadable: OpenScience.kernelSensitivePaths(),
      options: { ...(await Config.trustedSandbox()), network: "deny" },
    })
    using cleanup = { [Symbol.dispose]: () => Sandbox.cleanup(wrapped) }
    const pack = args.includes("pack-objects")
    const proc = Bun.spawn([wrapped.file, ...wrapped.args], {
      cwd,
      env: gitEnvironment(),
      stdin: input === undefined ? "ignore" : Buffer.from(input),
      stdout: "pipe",
      stderr: "ignore",
    })
    const result = await ProcessOutput.collect(proc, {
      maxBytes: pack ? packLimit : 16 * 1024,
      timeoutMs: pack ? 30_000 : 5_000,
      signal,
    })
    if (result.truncated && pack) throw new Error("This push exceeds the 32 MiB pack limit.")
    if (result.timedOut || result.truncated || result.code !== 0)
      throw new Error("Git could not read the selected commit or repository.")
    return result.bytes
  }

  export async function local(sessionID: string, signal: AbortSignal) {
    const cwd = await SessionFilesystem.toolDirectory(sessionID)
    const authorize = (file: string) => SessionFilesystem.authorize({ sessionID, path: file, access: "read" })
    const grant = await authorize(cwd)
    const read = async (...args: string[]) => (await git(sessionID, grant.path, args, signal)).toString().trim()
    const gitdir = await read("rev-parse", "--absolute-git-dir")
    const common = await read("rev-parse", "--path-format=absolute", "--git-common-dir")
    await Promise.all([authorize(gitdir), authorize(common), authorize(path.join(common, "objects"))])
    const [url, branch, commit, author] = await Promise.all([
      read("config", "--local", "--no-includes", "--get", "remote.origin.url"),
      read("symbolic-ref", "--quiet", "--short", "HEAD"),
      read("rev-parse", "--verify", "HEAD^{commit}"),
      read("show", "--no-patch", "--no-show-signature", "--format=%an <%ae>", "HEAD"),
    ])
    const match =
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
        url,
      )
    if (!match || /^\.{1,2}$/.test(match[2]))
      throw new Error("Connect a GitHub repository as this working folder’s origin.")
    await read("check-ref-format", "refs/heads/" + branch)
    if (!branch || branch.length > 240 || !sha.safeParse(commit).success)
      throw new Error("Check out a named branch with a committed revision first.")
    return {
      directory: grant.path,
      grantID: grant.grant.id,
      repository: match[1] + "/" + match[2],
      branch,
      commit,
      author,
    }
  }

  const jsonHeaders = {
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
        headers: { ...jsonHeaders, Authorization: "Bearer " + bearer },
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
        signal,
      },
      { maxRedirects: 0, maxResponseBytes: 512 * 1024 },
    )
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
    if (!fields) throw new Error("Connect a GitHub App in Customize → Credentials to publish task commits.")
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

  export async function remote(repository: string, branch: string, token: string, signal: AbortSignal) {
    const ref = "heads/" + branch.split("/").map(encodeURIComponent).join("/")
    const response = await Network.fetch(
      "https://api.github.com/repos/" + repository + "/git/ref/" + ref,
      {
        headers: { ...jsonHeaders, Authorization: "Bearer " + token },
        signal,
      },
      { maxRedirects: 0, maxResponseBytes: 128 * 1024 },
    )
    if (response.status === 404) return null
    if (
      response.status === 409 &&
      (await response.json().catch(() => undefined))?.message === "Git Repository is empty."
    )
      return null
    if (!response.ok) throw new Error("GitHub could not confirm the destination branch (HTTP " + response.status + ").")
    const result = z
      .object({ ref: z.literal("refs/heads/" + branch), object: z.object({ type: z.literal("commit"), sha }) })
      .safeParse(await response.json())
    if (!result.success) throw new Error("GitHub reported an unexpected destination revision.")
    return result.data.object.sha
  }

  export async function fastForward(
    sessionID: string,
    directory: string,
    before: string | null,
    commit: string,
    signal: AbortSignal,
  ) {
    if (before === commit) throw new Error("This commit is already at the destination. There is nothing to publish.")
    if (before)
      await git(sessionID, directory, ["merge-base", "--is-ancestor", before, commit], signal).catch(() => {
        throw new Error("Fetch the destination branch and integrate its latest commits before publishing.")
      })
  }

  // Git smart HTTP returns length-prefixed records with a four-byte hex header and 0000 flush markers.
  function packets(bytes: Buffer) {
    const result: string[] = []
    let offset = 0
    while (offset < bytes.length) {
      const header = bytes.toString("ascii", offset, offset + 4)
      if (!/^[0-9a-f]{4}$/i.test(header)) throw new Error("GitHub returned an invalid Git response.")
      offset += 4
      const n = parseInt(header, 16)
      if (n === 0) continue
      if (n < 4 || offset + n - 4 > bytes.length) throw new Error("GitHub returned an incomplete Git packet.")
      result.push(bytes.toString("utf8", offset, offset + n - 4).replace(/\n$/, ""))
      offset += n - 4
    }
    return result
  }

  export async function send(
    input: {
      sessionID: string
      directory: string
      repository: string
      branch: string
      before: string | null
      commit: string
    },
    token: string,
    signal: AbortSignal,
    dispatch: (operation: () => Promise<Response>) => Promise<Response>,
  ) {
    const base = "https://github.com/" + input.repository + ".git"
    const ref = "refs/heads/" + input.branch
    const auth = {
      Authorization: "Basic " + Buffer.from("x-access-token:" + token).toString("base64"),
      "User-Agent": "OpenScience",
    }
    const ad = await Network.fetch(
      base + "/info/refs?service=git-receive-pack",
      { headers: auth, signal },
      { maxRedirects: 0, maxResponseBytes: 4 * 1024 * 1024 },
    )
    if (!ad.ok || ad.headers.get("content-type")?.split(";")[0] !== "application/x-git-receive-pack-advertisement")
      throw new Error("GitHub declined Git push discovery.")
    const [service, first, ...rest] = packets(Buffer.from(await ad.arrayBuffer()))
    const [head, capabilities] = first?.split("\0") ?? []
    if (service !== "# service=git-receive-pack" || !head || !capabilities?.split(" ").includes("report-status"))
      throw new Error("GitHub could not confirm support for the requested Git push.")
    const refs = [head, ...rest]
    const advertised = refs.find((line) => line.slice(41) === ref)
    if ((advertised?.slice(0, 40) ?? null) !== input.before)
      throw new Error("The destination changed. Review the new revision before publishing.")
    // Omit locally available remote history when creating a new branch on an existing repository.
    const tips = [
      ...new Set(refs.filter((line) => /^[a-f0-9]{40} refs\/heads\//.test(line)).map((line) => line.slice(0, 40))),
    ].slice(0, 128)
    const available = tips.length
      ? (
          await git(
            input.sessionID,
            input.directory,
            ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
            signal,
            tips.join("\n") + "\n",
          )
        )
          .toString()
          .split("\n")
          .filter((line) => /^[a-f0-9]{40} commit$/.test(line))
          .map((line) => line.slice(0, 40))
      : []
    const exclude = new Set(input.before ? [input.before, ...available] : available)
    const pack = await git(
      input.sessionID,
      input.directory,
      ["-c", "pack.threads=1", "-c", "pack.windowMemory=16m", "pack-objects", "--stdout", "--revs"],
      signal,
      [input.commit, ...[...exclude].map((id) => "^" + id)].join("\n") + "\n",
    )
    const cmd = Buffer.from((input.before ?? zero) + " " + input.commit + " " + ref + "\0report-status\n")
    const body = Buffer.concat([
      Buffer.from((cmd.length + 4).toString(16).padStart(4, "0")),
      cmd,
      Buffer.from("0000"),
      pack,
    ])
    const published = await dispatch(() =>
      Network.fetch(
        base + "/git-receive-pack",
        {
          method: "POST",
          headers: {
            ...auth,
            "Content-Type": "application/x-git-receive-pack-request",
            Accept: "application/x-git-receive-pack-result",
          },
          body,
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        },
        { maxRedirects: 0, maxResponseBytes: 512 * 1024 },
      ),
    )
    if (
      !published.ok ||
      published.headers.get("content-type")?.split(";")[0] !== "application/x-git-receive-pack-result"
    )
      throw new Error("GitHub did not confirm the push.")
    const report = packets(Buffer.from(await published.arrayBuffer()))
    if (report.length !== 2 || report[0] !== "unpack ok" || report[1] !== "ok " + ref)
      throw new Error(
        "GitHub did not accept the approved revision. Check branch protections and the current destination.",
      )
  }
}
