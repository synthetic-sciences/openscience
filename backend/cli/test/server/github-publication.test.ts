import { expect, spyOn, test } from "bun:test"
import { $ } from "bun"
import { generateKeyPairSync, verify } from "node:crypto"
import { Hono } from "hono"
import { OpenScience } from "../../src/openscience"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { GitHubPublication } from "../../src/session/github-publication"
import { GitHubPublicationRoutes } from "../../src/server/routes/github-publication"
import { CredentialsRoutes, saveCredential } from "../../src/server/routes/settings/credentials"
import { Network } from "../../src/settings/network"
import { tmpdir, trustProject } from "../fixture/fixture"

async function fixture(
  run: (input: {
    sessionID: string
    other: string
    directory: string
    bare: string
    requests: string[]
    fault: { value: string }
    route: (id: string, action?: string, body?: unknown) => Promise<Response>
  }) => Promise<void>,
) {
  await using repo = await tmpdir({ git: true })
  await using bare = await tmpdir()
  await $`git init --bare ${bare.path}`.quiet()
  await $`git remote add origin git@github.com:fixture-lab/experiment.git`.cwd(repo.path).quiet()
  await $`git checkout -B study/analysis`.cwd(repo.path).quiet()
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const app = {
    app_id: "510712",
    installation_id: "720913",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  }
  await saveCredential("github-app", app)
  const fault = { value: "" }
  const requests: string[] = []
  const ref = "refs/heads/study/analysis"
  const token = (permission: string) => "offline-installation-" + permission
  const mock = spyOn(Network, "fetch").mockImplementation(async (raw, init = {}, policy = {}) => {
    const url = new URL(raw)
    expect(policy.maxRedirects).toBe(0)
    const auth = new Headers(init.headers).get("authorization")
    if (url.host === "api.github.com") {
      if (url.pathname === "/app" || url.pathname.startsWith("/app/installations/")) {
        const [head, data, sig] = String(auth)
          .replace(/^Bearer /, "")
          .split(".")
        expect(verify("RSA-SHA256", Buffer.from(head + "." + data), publicKey, Buffer.from(sig, "base64url"))).toBe(
          true,
        )
        expect(JSON.parse(Buffer.from(data, "base64url").toString()).iss).toBe("510712")
      }
      if (url.pathname === "/app")
        return Response.json({ id: 510712, slug: fault.value === "identity" ? "other-lab" : "science-publisher" })
      if (url.pathname === "/app/installations/720913")
        return Response.json({ app_id: 510712, suspended_at: null, account: { login: "fixture-lab" } })
      if (url.pathname === "/app/installations/720913/access_tokens") {
        const body = JSON.parse(String(init.body))
        expect(body.repositories).toEqual(["experiment"])
        expect(Object.keys(body.permissions)).toEqual(["contents"])
        const permission = body.permissions.contents
        requests.push(permission)
        return Response.json({ permissions: { contents: permission }, token: token(permission) })
      }
      expect([token("read"), token("write")]).toContain(String(auth).replace(/^Bearer /, ""))
      if (url.pathname === "/repos/fixture-lab/experiment")
        return Response.json({ id: 900, full_name: "fixture-lab/experiment" })
      if (url.pathname === "/repos/fixture-lab/experiment/git/ref/heads/study/analysis") {
        const local = await $`git --git-dir=${bare.path} rev-parse --verify ${ref}`.nothrow().quiet()
        if (!local.exitCode)
          return Response.json({
            ref,
            object: { type: "commit", sha: fault.value === "verify" ? "0".repeat(40) : local.text().trim() },
          })
        return new Response(null, { status: 404 })
      }
    }
    if (url.host === "github.com") {
      expect(auth).toBe("Basic " + Buffer.from("x-access-token:" + token("write")).toString("base64"))
      if (url.pathname === "/fixture-lab/experiment.git/info/refs") {
        const out = await $`git receive-pack --stateless-rpc --advertise-refs ${bare.path}`.quiet()
        return new Response(Buffer.concat([Buffer.from("001f# service=git-receive-pack\n0000"), out.stdout]), {
          headers: { "content-type": "application/x-git-receive-pack-advertisement" },
        })
      }
      if (url.pathname === "/fixture-lab/experiment.git/git-receive-pack") {
        requests.push("transfer")
        if (fault.value === "denied") return new Response(null, { status: 403 })
        const result =
          await $`git receive-pack --stateless-rpc ${bare.path} < ${Buffer.from(await new Response(init.body).arrayBuffer())}`.quiet()
        return new Response(Uint8Array.from(result.stdout), {
          headers: { "content-type": "application/x-git-receive-pack-result" },
        })
      }
    }
    throw new Error("Unexpected fixture endpoint " + url.pathname)
  })
  try {
    await Instance.provide({
      directory: repo.path,
      fn: async () => {
        await trustProject()
        const session = await Session.create({ workspace: "project" })
        const other = await Session.create({ workspace: "project" })
        const http = new Hono().route("/session/:sessionID/github", GitHubPublicationRoutes())
        const route = async (id: string, action = "", body?: unknown) =>
          http.request("/session/" + id + "/github" + action, {
            method: action ? "POST" : "GET",
            headers: { "content-type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
          })
        await run({
          sessionID: session.id,
          other: other.id,
          directory: repo.path,
          bare: bare.path,
          fault,
          requests,
          route,
        })
      },
    })
  } finally {
    mock.mockRestore()
    await CredentialsRoutes().request("/github-app", { method: "DELETE" })
  }
}

test("publishes an authorized commit to a real local Git receiver once and persists verified task and bot provenance", async () => {
  await fixture(async ({ sessionID, other, directory, bare, requests, route }) => {
    const reviewed = await route(sessionID, "/review")
    if (!reviewed.ok) throw new Error(await reviewed.text())
    const review = GitHubPublication.Review.parse(await reviewed.json())
    expect(review).toMatchObject({
      before: null,
      branch: "study/analysis",
      bot: "science-publisher[bot]",
      author: "OpenScience <test@openscience.local>",
      sessionID,
    })
    expect(requests).toEqual(["read"])
    expect(OpenScience.redactSecrets("App 510712, installation 720913")).toBe("App 510712, installation 720913")
    const approval = { id: review.id, commit: review.commit }
    expect((await route(other, "/publish", approval)).status).toBe(409)
    expect((await route(sessionID, "/publish", { ...approval, commit: "1".repeat(40) })).status).toBe(409)
    const responses = await Promise.all([
      route(sessionID, "/publish", approval),
      route(sessionID, "/publish", approval),
    ])
    for (const response of responses) if (!response.ok) throw new Error(await response.text())
    const [first, duplicate] = await Promise.all(responses.map((r) => r.json()))
    expect(first).toEqual(duplicate)
    expect(requests).toEqual(["read", "write", "transfer"])
    expect(first).toMatchObject({
      id: review.id,
      commit: review.commit,
      author: review.author,
      installationID: "720913",
      repositoryID: 900,
      bot: review.bot,
      url: "https://github.com/fixture-lab/experiment/commit/" + review.commit,
    })
    expect((await $`git --git-dir=${bare} rev-parse refs/heads/study/analysis`.text()).trim()).toBe(review.commit)
    expect((await (await route(sessionID)).json()).receipts).toEqual([first])
    expect((await (await route(other)).json()).receipts).toEqual([])
    expect((await route(sessionID, "/review")).status).toBe(409)
    await $`git commit --allow-empty -m "Next revision"`.cwd(directory).quiet()
    const next = GitHubPublication.Review.parse(await (await route(sessionID, "/review")).json())
    expect(next.before).toBe(review.commit)
    expect((await route(sessionID, "/publish", { id: next.id, commit: next.commit })).status).toBe(200)
    expect((await (await route(sessionID)).json()).receipts.length).toBe(2)
  })
})
test("a changed local revision, changed bot or declined push cannot create attribution", async () => {
  await fixture(async ({ sessionID, directory, fault, requests, route }) => {
    const review = async () => GitHubPublication.Review.parse(await (await route(sessionID, "/review")).json())
    const send = async (v: Awaited<ReturnType<typeof review>>) =>
      route(sessionID, "/publish", { id: v.id, commit: v.commit })
    const stale = await review()
    await $`git commit --allow-empty -m "Moved after review"`.cwd(directory).quiet()
    expect((await send(stale)).status).toBe(409)
    const identity = await review()
    fault.value = "identity"
    expect((await send(identity)).status).toBe(409)
    expect(requests).not.toContain("transfer")
    fault.value = "denied"
    expect((await send(await review())).status).toBe(409)
    expect((await (await route(sessionID)).json()).receipts).toEqual([])
  })
})
test("an accepted pack requires independent GitHub branch verification before a publication receipt exists", async () => {
  await fixture(async ({ sessionID, fault, requests, route }) => {
    const r = GitHubPublication.Review.parse(await (await route(sessionID, "/review")).json())
    fault.value = "verify"
    const response = await route(sessionID, "/publish", { id: r.id, commit: r.commit })
    expect(response.status).toBe(409)
    const history = await (await route(sessionID)).json()
    expect(history.receipts).toEqual([])
    expect(history.awaiting).toMatchObject([{ id: r.id, commit: r.commit }])
    fault.value = ""
    expect((await route(sessionID, "/publish", { id: r.id, commit: r.commit })).status).toBe(200)
    expect((await (await route(sessionID)).json()).awaiting).toEqual([])
    expect(requests.filter((v) => v === "transfer")).toHaveLength(1)
  })
})

test("remote movement and a revoked publishing credential both invalidate a previously reviewed push", async () => {
  await fixture(async ({ sessionID, directory, bare, requests, route }) => {
    const getReview = async () => GitHubPublication.Review.parse(await (await route(sessionID, "/review")).json())
    const send = async (review: Awaited<ReturnType<typeof getReview>>) =>
      route(sessionID, "/publish", { id: review.id, commit: review.commit })
    const first = await getReview()
    expect((await send(first)).status).toBe(200)
    await $`git commit --allow-empty -m "Working branch"`.cwd(directory).quiet()
    const second = await getReview()
    // A second actor removes the destination between read-only review and confirmation.
    await $`git --git-dir=${bare} update-ref -d refs/heads/study/analysis`.quiet()
    expect((await send(second)).status).toBe(409)
    const third = await getReview()
    expect((await CredentialsRoutes().request("/github-app", { method: "DELETE" })).ok).toBe(true)
    expect((await send(third)).status).toBe(409)
    expect(requests.filter((v) => v === "transfer")).toHaveLength(1)
    expect((await (await route(sessionID)).json()).receipts).toHaveLength(1)
  })
})
