import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { SignInStorage } from "../../src/sign-in-storage"
import { BrowserProfile } from "../../src/browser/profile"
import { tmpdir } from "../fixture/fixture"

const saved = {
  partitions: process.env.OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS,
  config: process.env.XDG_CONFIG_HOME,
}

afterEach(() => {
  for (const [key, value] of [
    ["OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS", saved.partitions],
    ["XDG_CONFIG_HOME", saved.config],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe("BrowserProfile.paths", () => {
  test("names the shell's partitions folder and its sign-in and download siblings", () => {
    const paths = BrowserProfile.paths(
      { OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS: "/data/shell/Partitions", XDG_CONFIG_HOME: "/cfg" },
      "darwin",
    )
    expect(paths.filter((entry) => entry.startsWith("/data/shell/")).sort()).toEqual(
      [
        "/data/shell/Partitions",
        "/data/shell/web-state",
        "/data/shell/web-signins.json",
        "/data/shell/web-downloads",
        "/data/shell/web-uploads",
      ].sort(),
    )
  })

  test("on Linux also names the shell's default user-data folders, under XDG_CONFIG_HOME", () => {
    const paths = BrowserProfile.paths({ XDG_CONFIG_HOME: "/cfg" }, "linux")
    // Electron derives userData from the desktop package's name (@synsci/desktop);
    // OpenScience is its product name, kept in case the package gains a productName.
    for (const base of ["/cfg/@synsci/desktop", "/cfg/OpenScience"]) {
      expect(paths).toContain(path.join(base, "Partitions"))
      expect(paths).toContain(path.join(base, "web-state"))
      expect(paths).toContain(path.join(base, "web-signins.json"))
      expect(paths).toContain(path.join(base, "web-downloads"))
      expect(paths).toContain(path.join(base, "web-uploads"))
    }
  })

  test.skipIf(process.platform === "win32")(
    "ignores a relative partitions folder and falls back to $HOME/.config without XDG_CONFIG_HOME",
    () => {
      const paths = BrowserProfile.paths(
        { OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS: "Partitions", XDG_CONFIG_HOME: "relative", HOME: "/h" },
        "linux",
      )
      expect(paths).not.toContain(path.resolve("Partitions"))
      expect(paths).toContain("/h/.config/@synsci/desktop/Partitions")
      expect(paths).toContain("/h/.config/@synsci/desktop/web-downloads")
      expect(paths).toContain("/h/.config/@synsci/desktop/web-uploads")
      expect(paths.every((value) => value.startsWith("/h/.config/"))).toBe(true)
    },
  )
})

describe("SignInStorage.contains", () => {
  test.skipIf(process.platform !== "linux")("is true inside a profile path, false beside it", async () => {
    await using tmp = await tmpdir()
    process.env.XDG_CONFIG_HOME = path.join(tmp.path, "cfg")
    const user = path.join(tmp.path, "cfg", "@synsci", "desktop")
    await fs.mkdir(path.join(user, "Partitions", "openscience-web"), { recursive: true })
    await fs.mkdir(path.join(user, "Partitions-old"), { recursive: true })
    expect(await SignInStorage.contains(path.join(user, "Partitions", "openscience-web", "Cookies"))).toBe(true)
    expect(await SignInStorage.contains(path.join(user, "web-state", "signins.json"))).toBe(true)
    expect(await SignInStorage.contains(path.join(user, "web-signins.json"))).toBe(true)
    expect(await SignInStorage.contains(path.join(user, "Partitions-old", "Cookies"))).toBe(false)
    expect(await SignInStorage.contains(user)).toBe(false)
  })

  test.skipIf(process.platform === "win32")("follows symbolic links before deciding", async () => {
    await using tmp = await tmpdir()
    process.env.OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS = path.join(tmp.path, "shell", "Partitions")
    await fs.mkdir(path.join(tmp.path, "shell", "Partitions", "openscience-web"), { recursive: true })
    await Bun.write(path.join(tmp.path, "shell", "Partitions", "openscience-web", "Cookies"), "secret")
    await fs.symlink(path.join(tmp.path, "shell", "Partitions", "openscience-web"), path.join(tmp.path, "innocent"))
    expect(await SignInStorage.contains(path.join(tmp.path, "innocent", "Cookies"))).toBe(true)
  })

  test.skipIf(process.platform !== "linux")("follows a symbolic link in the profile path itself", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "dotfiles", "config"), { recursive: true })
    await fs.symlink(path.join(tmp.path, "dotfiles", "config"), path.join(tmp.path, "cfg"))
    process.env.XDG_CONFIG_HOME = path.join(tmp.path, "cfg")
    await fs.mkdir(path.join(tmp.path, "dotfiles", "config", "@synsci", "desktop", "Partitions"), { recursive: true })
    expect(
      await SignInStorage.contains(path.join(tmp.path, "dotfiles", "config", "@synsci", "desktop", "Partitions", "x")),
    ).toBe(true)
  })
})

test("default Mac and Windows browser profiles stay protected when a standalone CLI has no desktop channel", () => {
  const mac = BrowserProfile.paths({ HOME: "/Users/test", XDG_CONFIG_HOME: "/other" }, "darwin")
  expect(mac).toContain("/Users/test/Library/Application Support/@synsci/desktop/Partitions")
  expect(mac).toContain("/Users/test/Library/Application Support/OpenScience/web-state")
  const win = BrowserProfile.paths(
    { APPDATA: "D:\\Profiles\\Roaming", OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS: "C:\\Custom\\Partitions" },
    "win32",
  )
  expect(win).toContain("D:\\Profiles\\Roaming\\@synsci\\desktop\\Partitions")
  expect(win).toContain("D:\\Profiles\\Roaming\\OpenScience\\web-state")
  expect(win).toContain("C:\\Custom\\web-uploads")
  expect(BrowserProfile.paths({ USERPROFILE: "C:\\Users\\Example" }, "win32")).toContain(
    "C:\\Users\\Example\\AppData\\Roaming\\OpenScience\\Partitions",
  )
})
