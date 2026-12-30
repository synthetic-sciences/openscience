import { expect, test } from "bun:test"
import { GitLabDirectAccessClient } from "@gitlab/gitlab-ai-provider"

// GitLab still declares Zod 3. Exercise its actual token parser against the workspace override.
test("GitLab direct access validates header values and tokens before caching", async () => {
  const valid = { headers: { "X-Gitlab-Instance": "local" }, token: "fixture" }
  const replies = [{ ...valid, headers: { invalid: 123 } }, { ...valid, token: false }, valid]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json(replies.shift()),
  })
  try {
    const client = new GitLabDirectAccessClient({ instanceUrl: server.url.origin, getHeaders: () => ({}) })
    await expect(client.getDirectAccessToken()).rejects.toThrow("Failed to get direct access token")
    await expect(client.getDirectAccessToken()).rejects.toThrow("Failed to get direct access token")
    expect(await client.getDirectAccessToken()).toEqual(valid)
    expect(await client.getDirectAccessToken()).toEqual(valid)
  } finally {
    server.stop(true)
  }
})
