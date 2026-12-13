import { expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { PermissionNext } from "../../src/permission/next"
import { Server } from "../../src/server/server"
import { Session } from "../../src/session"
import { tmpdir } from "../fixture/fixture"

test("both reply routes accept patterns and the new reply values", async () => {
  await using workspace = await tmpdir({ git: true })
  const fetch = Server.internalFetch()
  await Instance.provide({
    directory: workspace.path,
    fn: async () => {
      const session = await Session.create({ title: "browser replies" })
      const headers = { "content-type": "application/json", "x-openscience-project": Instance.project.id }
      const query = `?directory=${encodeURIComponent(workspace.path)}`
      const ask = (id: string, turn: string) =>
        PermissionNext.ask({
          id,
          sessionID: session.id,
          permission: "browser_site",
          patterns: ["https://www-x.ezproxy.uni.edu"],
          always: ["https://www-x.ezproxy.uni.edu", "*.ezproxy.uni.edu"],
          metadata: {
            browser: {
              url: "https://www-x.ezproxy.uni.edu/a",
              origin: "https://www-x.ezproxy.uni.edu",
              host: "www-x.ezproxy.uni.edu",
              turn,
              subdomains: "ezproxy.uni.edu",
            },
          },
          ruleset: [],
          mode: "full",
        })

      const first = ask("permission_route_reply", "msg_1")
      const reply = await fetch(`http://openscience.internal/permission/permission_route_reply/reply${query}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reply: "turn", patterns: ["*.ezproxy.uni.edu"] }),
      })
      expect(reply.status).toBe(200)
      await first
      expect(await PermissionNext.grants(session.id, "browser_site", "msg_1")).toEqual([
        "https://*.ezproxy.uni.edu",
        "https://ezproxy.uni.edu",
      ])

      const second = ask("permission_route_respond", "msg_2")
      const invalid = await fetch(
        `http://openscience.internal/session/${session.id}/permissions/permission_route_respond${query}`,
        { method: "POST", headers, body: JSON.stringify({ response: "session", patterns: ["*.uni.edu"] }) },
      )
      expect(invalid.status).toBe(400)
      const respond = await fetch(
        `http://openscience.internal/session/${session.id}/permissions/permission_route_respond${query}`,
        { method: "POST", headers, body: JSON.stringify({ response: "session", patterns: ["*.ezproxy.uni.edu"] }) },
      )
      expect(respond.status).toBe(200)
      await second
      expect(await PermissionNext.grants(session.id, "browser_site")).toEqual([
        "https://*.ezproxy.uni.edu",
        "https://ezproxy.uni.edu",
      ])

      const fetchAsk = PermissionNext.ask({
        id: "permission_route_block",
        sessionID: session.id,
        permission: "webfetch",
        patterns: ["https://example.com/a"],
        always: ["https://example.com/*"],
        metadata: {},
        ruleset: [],
      })
      const block = await fetch(`http://openscience.internal/permission/permission_route_block/reply${query}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reply: "block" }),
      })
      expect(block.status).toBe(400)
      // The person's note is capped.
      const long = await fetch(`http://openscience.internal/permission/permission_route_block/reply${query}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reply: "reject", message: "x".repeat(2001) }),
      })
      expect(long.status).toBe(400)
      expect((await PermissionNext.list()).map((request) => request.id)).toEqual(["permission_route_block"])
      expect(() =>
        PermissionNext.reply({ requestID: "permission_route_block", reply: "reject", message: "x".repeat(2001) }),
      ).toThrow("2000")
      await PermissionNext.reply({ requestID: "permission_route_block", reply: "reject" })
      await expect(fetchAsk).rejects.toBeInstanceOf(PermissionNext.RejectedError)
    },
  })
})

test("an answer to a request that is no longer waiting says so on both routes (false), and answers nothing else", async () => {
  await using workspace = await tmpdir({ git: true })
  const fetch = Server.internalFetch()
  await Instance.provide({
    directory: workspace.path,
    fn: async () => {
      const session = await Session.create({ title: "stale answers" })
      const headers = { "content-type": "application/json", "x-openscience-project": Instance.project.id }
      const query = `?directory=${encodeURIComponent(workspace.path)}`
      const reply = await fetch(`http://openscience.internal/permission/permission_expired_one/reply${query}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reply: "turn" }),
      })
      expect(reply.status).toBe(200)
      expect(await reply.json()).toBe(false)
      const respond = await fetch(
        `http://openscience.internal/session/${session.id}/permissions/permission_expired_two${query}`,
        { method: "POST", headers, body: JSON.stringify({ response: "turn" }) },
      )
      expect(respond.status).toBe(200)
      expect(await respond.json()).toBe(false)
      await Instance.dispose()
    },
  })
})

test("a question reply or reject for a question no longer waiting answers false, as a permission reply does", async () => {
  await using workspace = await tmpdir({ git: true })
  const fetch = Server.internalFetch()
  await Instance.provide({
    directory: workspace.path,
    fn: async () => {
      const headers = { "content-type": "application/json", "x-openscience-project": Instance.project.id }
      const query = `?directory=${encodeURIComponent(workspace.path)}`
      const reply = await fetch(`http://openscience.internal/question/que_gone/reply${query}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ answers: [["yes"]] }),
      })
      expect(reply.status).toBe(200)
      expect(await reply.json()).toBe(false)
      const reject = await fetch(`http://openscience.internal/question/que_gone/reject${query}`, {
        method: "POST",
        headers,
      })
      expect(reject.status).toBe(200)
      expect(await reject.json()).toBe(false)
    },
  })
})
