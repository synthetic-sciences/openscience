import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "../../src/global"
import { launchMode, launchOptions } from "../../src/process/launch-mode"
import { Instance } from "../../src/project/instance"
import { Pty } from "../../src/pty"
import { claudeExecutable, profileDirectory, profileFolder } from "../../src/pty/claude-profile"
import { localProfileRequest, PtyRoutes } from "../../src/server/routes/pty"
import { Session } from "../../src/session"
import { SessionFilesystem } from "../../src/session/filesystem"
import { SignInStorage } from "../../src/sign-in-storage"
import { tmpdir } from "../fixture/fixture"

test("a profile is required only for the distinct named launcher and can never supply a command", () => {
  const base = { sessionID: "ses_profiles", program: "claude-profile" } as const
  for (const profile of [undefined, "", " ", "-p", "a".repeat(33), "a/b", "..", "a\\b", "Lab\n", "$(echo x)", "a; b"]) {
    expect(Pty.CreateInput.safeParse({ ...base, profile }).success).toBe(false)
  }
  for (const program of [undefined, "claude", "other"]) {
    expect(Pty.CreateInput.safeParse({ ...base, program, profile: "Lab" }).success).toBe(false)
  }
  const input = { ...base, profile: "My lab_2-A" }
  expect(Pty.CreateInput.parse({ ...input, command: "ignored", args: ["--help"], env: {} })).toEqual(input)
})

test("named terminals require both a local endpoint and a local browser", async () => {
  const endpoint = "http://localhost:4096/"
  const origin = "http://127.0.0.1:3000"
  const post = (headers: Record<string, string>, url = endpoint) =>
    new Request(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ sessionID: "ses_profiles", program: "claude-profile", profile: "Lab" }),
    })
  expect(localProfileRequest(post({ origin }))).toBe(true)
  expect(localProfileRequest(post({ origin }, "https://remote.invalid/"))).toBe(false)
  expect(localProfileRequest(new Request(endpoint, { headers: { "sec-fetch-site": "same-origin" } }))).toBe(true)
  expect(localProfileRequest(new Request(endpoint, { headers: { upgrade: "websocket" } }))).toBe(false)
  const invalid: Record<string, string>[] = [
    {},
    { origin: "null" },
    { origin: "https://localhost.invalid" },
    { origin, forwarded: "for=remote" },
  ]
  for (const headers of invalid) {
    const response = await PtyRoutes().request(post(headers))
    expect(response.status).toBe(403)
  }
})

test("profile storage is opaque, stable across case changes, distinct and private", async () => {
  await using root = await tmpdir()
  const first = await profileDirectory(root.path, "Lab One")
  expect(await profileDirectory(root.path, "LAB ONE")).toBe(first)
  expect(await profileDirectory(root.path, "Lab Two")).not.toBe(first)
  expect(path.basename(first)).toMatch(/^[0-9a-f]{64}$/)
  expect(await fs.readdir(first)).toEqual([])
  await expect(profileDirectory(root.path, "../outside")).rejects.toThrow("profile name")
  if (process.platform === "win32") return
  expect((await fs.stat(first)).mode & 0o777).toBe(0o700)
  await fs.chmod(first, 0o755)
  await expect(profileDirectory(root.path, "Lab One")).rejects.toThrow("private")
  await fs.rmdir(first)
  await fs.symlink(root.path, first)
  await expect(profileDirectory(root.path, "Lab One")).rejects.toThrow("private")
})

test("a broad file grant cannot expose CLI profiles or their contents in a search", async () => {
  const root = await fs.realpath(Global.Path.state)
  const target = path.join(profileFolder, "fixture", "private")
  expect(await SignInStorage.contains(path.join(root, target))).toBe(true)
  const exclusions = await SignInStorage.exclusions(root)
  expect(exclusions.hides(target)).toBe(true)
  expect(exclusions.hides(profileFolder + "-other")).toBe(false)
})

test("the final isolated spawn never inherits a provider, login override or shell startup hook", () => {
  const base = { HOME: Global.Path.state, CLAUDE_CONFIG_DIR: path.join(Global.Path.state, "profile"), TERM: "xterm" }
  const source = {
    ...base,
    ANTHROPIC_API_KEY: "fixture",
    ANTHROPIC_AUTH_TOKEN: "fixture",
    ANTHROPIC_BASE_URL: "https://invalid.example",
    CLAUDE_CODE_OAUTH_TOKEN: "fixture",
    CLAUDE_CODE_USE_BEDROCK: "1",
    AWS_ACCESS_KEY_ID: "fixture",
    NODE_OPTIONS: "fixture",
    BASH_ENV: "fixture",
    OPENSCIENCE_SERVER_TOKEN: "fixture",
  }
  const mode = launchMode({ isolatedPty: true, shell: true })
  expect(launchOptions(mode, source)).toEqual({ env: base, shell: false })
  expect(() => launchOptions(mode, { CLAUDE_CONFIG_DIR: "relative" })).toThrow("directory")
  expect(launchOptions(launchMode({ shell: true }), source)).toEqual({ env: source, shell: true })
})

test.skipIf(process.platform === "win32")(
  "the CLI and its interpreter cannot resolve through project shims",
  async () => {
    await using project = await tmpdir()
    await using install = await tmpdir()
    const shim = path.join(project.path, "claude")
    const link = path.join(install.path, "claude")
    await Bun.write(shim, "#!/bin/sh\nexit 1\n")
    await fs.chmod(shim, 0o755)
    await fs.symlink(shim, link)
    const search = [".", project.path, install.path].join(path.delimiter)
    await expect(claudeExecutable(search, [project.path])).rejects.toThrow("Install")
    await fs.unlink(link)
    await Bun.write(link, "#!/bin/sh\nexit 0\n")
    await fs.chmod(link, 0o755)
    expect(await claudeExecutable(search, [project.path])).toEqual({ file: link, path: install.path })
  },
)

test.skipIf(!["darwin", "linux"].includes(process.platform))(
  "a named PTY uses the fixture directly, without input, arguments or inherited credentials",
  async () => {
    await using project = await tmpdir({ git: true })
    await using workspace = await tmpdir()
    await using fixture = await tmpdir()
    const bin = path.join(fixture.path, "test bin")
    const file = path.join(bin, "claude")
    await Bun.write(
      file,
      [
        "#!/bin/sh",
        'printf "%s\\n" "$PWD" "$CLAUDE_CONFIG_DIR" "$#" "${ANTHROPIC_API_KEY+present}" "${CLAUDE_CODE_OAUTH_TOKEN+present}" > .launch.tmp',
        "mv .launch.tmp .launch",
        "read -r first && touch .unexpected-input",
      ].join("\n"),
    )
    await fs.chmod(file, 0o755)
    const settings = {
      HOME: fixture.path,
      PATH: bin + ":/usr/bin:/bin",
      CLAUDE_CONFIG_DIR: path.join(fixture.path, "default-account"),
      ANTHROPIC_API_KEY: "fixture",
      CLAUDE_CODE_OAUTH_TOKEN: "fixture",
    }
    const previous = Object.keys(settings).map((key) => [key, process.env[key]] as const)
    Object.assign(process.env, settings)
    try {
      await Instance.provide({
        directory: project.path,
        fn: async () => {
          const session = await Session.create({})
          await SessionFilesystem.grant({
            sessionID: session.id,
            path: workspace.path,
            access: "write",
            scope: "session",
            source: "api",
          })
          expect((await claudeExecutable(bin, [project.path, workspace.path])).file).toBe(file)
          const title = "Lab One"
          const tab = await Pty.create({ sessionID: session.id, program: "claude-profile", profile: title })
          try {
            expect(tab.command).toBe(file)
            expect(tab.args).toEqual([])
            expect(tab.profile).toBe(title)
            expect(tab.cwd).toBe(workspace.path)
            const marker = path.join(workspace.path, ".launch")
            for (let attempt = 0; attempt < 100 && !(await Bun.file(marker).exists()); attempt++) await Bun.sleep(50)
            expect((await Bun.file(marker).text()).split("\n")).toEqual([
              workspace.path,
              await profileDirectory(Global.Path.state, title),
              "0",
              "",
              "",
              "",
            ])
            expect(await Bun.file(path.join(workspace.path, ".unexpected-input")).exists()).toBe(false)
            expect(Pty.get(tab.id)?.status).toBe("running")
            const remote = { headers: { origin: "https://remote.invalid" } }
            expect(await (await PtyRoutes().request("/", remote)).json()).toEqual([])
            expect((await PtyRoutes().request("/" + tab.id, remote)).status).toBe(403)
            expect((await PtyRoutes().request("/" + tab.id + "/connect", remote)).status).toBe(403)
            expect((await PtyRoutes().request("/" + tab.id, { ...remote, method: "DELETE" })).status).toBe(403)
            expect((await PtyRoutes().request("/" + tab.id, { headers: { origin: "http://localhost" } })).status).toBe(
              200,
            )
          } finally {
            await Pty.remove(tab.id)
            await Session.remove(session.id)
          }
        },
      })
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  },
)
