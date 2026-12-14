import { expect, test } from "bun:test"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { savedPages, saveable } from "../../../../frontend/desktop/src/visual/saved-pages.mjs"
import { browserProfiles } from "../../../../frontend/desktop/src/visual/web-profiles.mjs"
import { prepareWebProfile } from "../../../../frontend/desktop/src/visual/web-policy.mjs"
import { tmpdir } from "../fixture/fixture"

const paper = "https://arxiv.org/abs/2401.00001"
const key = randomBytes(32)
const encryption = {
  encryptString(value: string) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    return Buffer.concat([nonce, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()])
  },
  decryptString(value: Buffer) {
    const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12))
    cipher.setAuthTag(value.subarray(-16))
    return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()]).toString("utf8")
  },
}

test("saved pages persist only as encrypted links scoped to one conversation", async () => {
  await using dir = await tmpdir()
  const session = "ses_article"
  const pages = savedPages(dir.path, encryption)
  pages.change(session, paper, true)
  pages.change(session, paper, true)
  const file = fs.readdirSync(dir.path).find((name) => name.startsWith("saved-pages-"))!
  expect(file).not.toContain(session)
  const data = fs.readFileSync(path.join(dir.path, file))
  expect(data.includes(paper)).toBe(false)
  expect(data.includes(session)).toBe(false)
  const restored = savedPages(dir.path, encryption)
  expect(restored.list(session)).toEqual([paper])
  expect(restored.list("other")).toEqual([])
  restored.forget(session)
  expect(savedPages(dir.path, encryption).list(session)).toEqual([])
})

test("no keyring means memory only, with bounded links and no implicit eviction", async () => {
  await using dir = await tmpdir()
  const pages = savedPages(dir.path, undefined)
  for (let i = 0; i < 20; i++) pages.change("a", paper + i, true)
  expect(pages.list("a")).toHaveLength(20)
  expect(() => pages.change("a", paper, true)).toThrow("Remove")
  pages.change("a", paper + 5, false)
  pages.change("a", paper, true)
  expect(pages.list("a")[0]).toBe(paper)
  expect(fs.readdirSync(dir.path).filter((name) => name.startsWith("saved-pages-"))).toEqual([])
  expect(savedPages(dir.path, undefined).list("a")).toEqual([])
  pages.clear()
  expect(pages.list("a")).toEqual([])
})

test("local addresses, sign-in links, codes and sensitive parameters cannot enter saved pages", () => {
  expect(saveable(paper)).toBe(true)
  expect(saveable("https://doi.org/10.1016/j.cell.2023.01.001")).toBe(true)
  for (const url of [
    "file:///paper",
    "http://journal.example/",
    "https://user:pass@paper.example/",
    "https://127.0.0.1/",
    "https://localhost/",
    "https://auth.example/code",
    "https://accounts.example/login",
    "https://paper.example/oauth2/callback",
    paper + "?token=value",
    paper + "#access_token=value",
    paper + "/%74oken",
    paper + "/" + "a".repeat(41),
  ])
    expect(saveable(url)).toBe(false)
})

test("an unreadable file cannot be overwritten and sign-out clears only saved-page files", async () => {
  await using dir = await tmpdir()
  const pages = savedPages(dir.path, encryption)
  pages.change("a", paper, true)
  const file = fs.readdirSync(dir.path).find((name) => name.startsWith("saved-pages-"))!
  const address = path.join(dir.path, file)
  fs.writeFileSync(address, "unreadable")
  const restored = savedPages(dir.path, encryption)
  expect(restored.list("a")).toEqual([])
  expect(restored.locked("a")).toBe(true)
  expect(() => restored.change("a", paper, true)).toThrow("keyring")
  expect(fs.readFileSync(address, "utf8")).toBe("unreadable")
  const other = path.join(dir.path, "other")
  fs.writeFileSync(other, "preserved")
  restored.clear()
  expect(fs.existsSync(address)).toBe(false)
  expect(fs.readFileSync(other, "utf8")).toBe("preserved")
})

test("project collections and tab sets survive a restart only in their encrypted scopes", async () => {
  await using dir = await tmpdir()
  const library = savedPages(dir.path, encryption)
  const id = "same-identifier"
  const entry = { url: paper, group: "Draft sources", excerpt: "The first ten samples had complete records." }
  library.project.write(id, [entry])
  library.tabs.write(id, [paper])
  library.change(id, paper, true)
  const files = fs.readdirSync(dir.path).filter((name) => name.startsWith("saved-pages-"))
  expect(files).toHaveLength(3)
  for (const file of files) {
    const data = fs.readFileSync(path.join(dir.path, file))
    expect(data.includes(entry.group)).toBe(false)
    expect(data.includes(entry.excerpt)).toBe(false)
    expect(data.includes(entry.url)).toBe(false)
    expect(data.includes(id)).toBe(false)
  }
  const restored = savedPages(dir.path, encryption)
  expect(restored.project.list(id)).toEqual([entry])
  expect(restored.project.list("other")).toEqual([])
  expect(restored.tabs.list(id)).toEqual([paper])
  expect(restored.tabs.list("other")).toEqual([])
  restored.forget(id)
  const later = savedPages(dir.path, encryption)
  expect(later.list(id)).toEqual([])
  expect(later.tabs.list(id)).toEqual([])
  expect(later.project.list(id)).toEqual([entry])
  later.clear()
  expect(later.project.list(id)).toEqual([])
  expect(savedPages(dir.path, encryption).project.list(id)).toEqual([])
})

test("the tab and project stores refuse sensitive links, wrong scopes, and extra page metadata", async () => {
  await using dir = await tmpdir()
  const store = savedPages(dir.path, encryption)
  const invalid = paper + "?token=abc"
  expect(() => store.tabs.write("a", [invalid])).toThrow()
  expect(() => store.project.write("a", [{ url: invalid, group: "Docs" }])).toThrow()
  expect(() => store.project.write("a", [{ url: paper, group: "A".repeat(37) }])).toThrow()
  expect(() => store.project.write("a", [{ url: paper, group: "Docs", title: "Page" }])).toThrow()
  expect(() => store.project.write("a", [{ url: paper, group: "", excerpt: "a".repeat(401) }])).toThrow()
  expect(() => store.project.write("a", [{ url: paper, group: "", excerpt: "label\u202E" }])).toThrow()
  store.tabs.write("a", [paper])
  store.project.write("a", [{ url: paper, group: "Docs" }])
  const files = fs.readdirSync(dir.path)
  const source = path.join(
    dir.path,
    files.find((name) => name.startsWith("saved-pages-project-"))!,
  )
  const target = path.join(
    dir.path,
    files.find((name) => name.startsWith("saved-pages-tabs-"))!,
  )
  fs.copyFileSync(source, target)
  const restored = savedPages(dir.path, encryption)
  expect(() => restored.tabs.write("a", [paper])).toThrow("keyring")
  expect(restored.tabs.locked("a")).toBe(true)
  expect(restored.tabs.list("a")).toEqual([])
})

test("identical conversation IDs keep separate encrypted pages and sign out affects only the active profile", async () => {
  await using dir = await tmpdir()
  prepareWebProfile(dir.path)
  const primary = browserProfiles(dir.path)
  const pages = (profile: typeof primary) => savedPages(path.dirname(profile.signIns), encryption)
  pages(primary).change("chat", paper, true)
  primary.select("institution")
  const institution = browserProfiles(dir.path)
  expect(pages(institution).list("chat")).toEqual([])
  pages(institution).change("chat", paper + "1", true)
  expect(pages(primary).list("chat")).toEqual([paper])
  pages(institution).clear()
  expect(pages(institution).list("chat")).toEqual([])
  expect(pages(primary).list("chat")).toEqual([paper])
  for (const directory of institution.otherDirectories()) savedPages(directory, undefined).forget("chat")
  expect(pages(primary).list("chat")).toEqual([])
})
