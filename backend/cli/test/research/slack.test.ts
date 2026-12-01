import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { tmpdir } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { ArtifactStore } from "../../src/artifact/store"
import { ResearchLedger as Ledger } from "../../src/research/ledger"
import { ResearchWorker } from "../../src/research/worker"
import { SlackResearch } from "../../src/research/slack"

test("a signed Slack shortcut needs the original user's decision, runs a bounded task once, and delivers to the same thread", async () => {
  await using directory = await tmpdir({ git: true })
  const env = [
    "OPENSCIENCE_RESEARCH_WORKER",
    "OPENSCIENCE_SLACK_BOT_TOKEN",
    "OPENSCIENCE_SLACK_SIGNING_SECRET",
    "OPENSCIENCE_SLACK_RESEARCH_CONFIG",
  ]
  const saved = Object.fromEntries(env.map((k) => [k, process.env[k]]))
  try {
    await Instance.provide({
      directory: directory.path,
      fn: async () => {
        const project = Instance.project.id
        const artifact = await ArtifactStore.save({
          projectID: project,
          sessionID: "local",
          sourcePath: "samples.txt",
          filename: "samples.txt",
          kind: "data",
          content: new Blob(["1\n3"]),
          mimeType: "text/plain",
          captureQuality: "exact",
        })
        const plan: Ledger.Plan = {
          requestID: crypto.randomUUID(),
          instruction: "Calculate the mean of the two reviewed readings.",
          sources: [{ artifactID: artifact.id, versionID: artifact.current.id, sha256: artifact.current.sha256 }],
          route: { kind: "measurements" },
          runtimeSeconds: 5,
          allowanceMicrousd: 0,
        }
        const config = {
          app: "A123",
          team: "T123",
          channel: "C123",
          users: ["U123", "U567"],
          project,
          directory: directory.path,
          plan,
        }
        process.env.OPENSCIENCE_RESEARCH_WORKER = "1"
        process.env.OPENSCIENCE_SLACK_BOT_TOKEN = "fixture"
        process.env.OPENSCIENCE_SLACK_SIGNING_SECRET = "local-fixture"
        process.env.OPENSCIENCE_SLACK_RESEARCH_CONFIG = JSON.stringify(config)
        const now = Date.now()
        const incoming = async (payload: unknown, age = 0, secret = "local-fixture") => {
          const time = String(Math.floor((now - age) / 1000)),
            body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
          const signature =
            "v0=" +
            createHmac("sha256", secret)
              .update("v0:" + time + ":" + body)
              .digest("hex")
          return SlackResearch.receive(
            new Request("http://localhost/integrations/slack/research", {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                "x-slack-signature": signature,
                "x-slack-request-timestamp": time,
              },
              body,
            }),
            now,
          )
        }
        const base = { team: { id: "T123" }, channel: { id: "C123" }, user: { id: "U123" }, api_app_id: "A123" }
        const request = {
          ...base,
          type: "message_action",
          callback_id: "openscience_research",
          trigger_id: "trigger-42",
          message: { ts: "100.003", thread_ts: "100.001", text: "Unselected private Slack message." },
          response_url: "https://example.invalid/unused",
        }
        process.env.OPENSCIENCE_SLACK_RESEARCH_CONFIG = JSON.stringify({
          ...config,
          plan: { ...plan, instruction: "Open /Users/example/private/readings.csv" },
        })
        expect((await incoming(request)).status).toBe(404)
        process.env.OPENSCIENCE_SLACK_RESEARCH_CONFIG = JSON.stringify(config)
        expect((await incoming(request, 0, "wrong")).status).toBe(401)
        expect((await incoming(request, 301000)).status).toBe(401)
        expect((await incoming({ ...request, channel: { id: "C999" } })).status).toBe(403)
        expect((await incoming(request)).status).toBe(200)
        expect((await incoming(request)).status).toBe(200)
        const rows = SlackResearch.list(project)
        expect(rows).toHaveLength(1)
        expect(Ledger.list(project)).toHaveLength(0)
        const bodies: { channel: string; thread_ts: string; blocks: unknown[] }[] = []
        const send = Object.assign(
          async (url: RequestInfo | URL, init?: RequestInit) => {
            expect(String(url)).toBe("https://slack.com/api/chat.postMessage")
            bodies.push(JSON.parse(String(init?.body)))
            return Response.json({ ok: true, ts: "100.005" })
          },
          { preconnect: fetch.preconnect },
        )
        await SlackResearch.tick(send, now)
        expect(bodies).toHaveLength(1)
        expect(JSON.stringify(bodies)).not.toContain("Unselected private Slack message")
        const approve = {
          ...base,
          type: "block_actions",
          message: { ts: "100.005", thread_ts: "100.001" },
          actions: [{ action_id: "openscience_research_approve", value: rows[0].id }],
        }
        expect((await incoming({ ...approve, user: { id: "U567" } })).status).toBe(403)
        expect((await incoming({ ...approve, message: { ts: "101.005", thread_ts: "101.001" } })).status).toBe(403)
        expect((await incoming(approve)).status).toBe(200)
        expect((await incoming(approve)).status).toBe(200)
        await SlackResearch.tick(send, now)
        await ResearchWorker.tick()
        await SlackResearch.tick(send, now)
        await SlackResearch.tick(send, now)
        expect(bodies).toHaveLength(2)
        expect(bodies.every((p) => p.channel === "C123" && p.thread_ts === "100.001")).toBe(true)
        expect(JSON.stringify(bodies[1])).toContain("mean")
        expect(Ledger.list(project)).toHaveLength(1)
        expect(SlackResearch.list(project)[0]).toMatchObject({ state: "finished", delivery: "sent" })
        expect(SlackResearch.retry(project, rows[0].id)).toBe(false)
        expect(SlackResearch.list("other-project")).toEqual([])
        const another = { ...request, trigger_id: "trigger-rate-limit" }
        expect((await incoming(another)).status).toBe(200)
        const limited = Object.assign(async () => new Response("", { status: 429, headers: { "retry-after": "2" } }), {
          preconnect: fetch.preconnect,
        })
        await SlackResearch.tick(limited, now)
        await SlackResearch.tick(send, now + 1000)
        expect(bodies).toHaveLength(2)
        await SlackResearch.tick(send, now + 2100)
        expect(bodies).toHaveLength(3)
        const declined = SlackResearch.list(project).find((r) => r.id !== rows[0].id)!
        const decision = { ...approve, actions: [{ action_id: "openscience_research_decline", value: declined.id }] }
        expect((await incoming(decision)).status).toBe(200)
        expect(
          (
            await incoming({
              ...decision,
              actions: [{ action_id: "openscience_research_approve", value: declined.id }],
            })
          ).status,
        ).toBe(200)
        const uncertain = Object.assign(async () => new Response("", { status: 503 }), { preconnect: fetch.preconnect })
        await SlackResearch.tick(uncertain, now + 2200)
        await SlackResearch.tick(send, now + 3000)
        expect(bodies).toHaveLength(3)
        expect(SlackResearch.list(project).find((r) => r.id === declined.id)).toMatchObject({
          state: "declined",
          delivery: "uncertain",
          task: null,
        })
        expect(SlackResearch.retry("other-project", declined.id)).toBe(false)
        expect(SlackResearch.retry(project, declined.id)).toBe(true)
        await SlackResearch.tick(send, now + 4000)
        expect(bodies).toHaveLength(4)
        expect(Ledger.list(project)).toHaveLength(1)
      },
    })
  } finally {
    for (const k of env)
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
  }
})
