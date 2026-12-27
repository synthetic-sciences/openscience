import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test("sandbox enable takes the list of hosts as the network", async () => {
  await using home = await tmpdir()
  await using project = await tmpdir({ git: true })
  const child = Bun.spawn(
    [
      process.execPath,
      path.resolve(import.meta.dir, "../../src/index.ts"),
      "sandbox",
      "enable",
      "--network",
      "allowlist",
    ],
    {
      cwd: project.path,
      env: {
        ...process.env,
        HOME: home.path,
        OPENSCIENCE_TEST_HOME: home.path,
        OPENSCIENCE_CONFIG_DIR: path.join(home.path, "config"),
        OPENSCIENCE_DATA_DIR: path.join(home.path, "data"),
        XDG_CONFIG_HOME: path.join(home.path, "xdg"),
        XDG_CACHE_HOME: path.join(home.path, "cache"),
        XDG_STATE_HOME: path.join(home.path, "state"),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const text = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join("")
  expect(await child.exited, text).toBe(0)
  expect(text).toContain("network   only the hosts in Settings → Network")
}, 40_000)
