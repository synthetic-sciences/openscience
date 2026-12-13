import { expect, test } from "bun:test"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { savedPages, saveable } from "../../../../frontend/desktop/src/visual/saved-pages.mjs"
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
