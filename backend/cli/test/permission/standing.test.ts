import { afterEach, expect, test } from "bun:test"
import { PermissionNext } from "../../src/permission/next"
import { Instance } from "../../src/project/instance"
import { Storage } from "../../src/storage/storage"
import { tmpdir } from "../fixture/fixture"

const within = <T>(directory: string, fn: () => Promise<T>) => Instance.provide({ directory, fn })

const ask = (id: string, permission: string) =>
  PermissionNext.ask({
    id,
    sessionID: "session_test",
    permission,
    patterns: ["notes.md"],
    metadata: {},
    always: ["*"],
    ruleset: [],
  })

/** Whether an edit in the open project gets a question. The question is refused. */
async function asks(id: string) {
  const turn = { allowed: false }
  const answer = ask(id, "edit").then(
    () => (turn.allowed = true),
    () => undefined,
  )
  while (!turn.allowed && !(await PermissionNext.list()).length) await Bun.sleep(5)
  if (!turn.allowed) await PermissionNext.reply({ requestID: id, reply: "reject" })
  await answer
  return !turn.allowed
}

async function allow(id: string, reply: "always" | "project", permission = "edit") {
  const answer = ask(id, permission)
  while (!(await PermissionNext.list()).length) await Bun.sleep(5)
  await PermissionNext.reply({ requestID: id, reply })
  await answer
}

const revoke = async () => {
  for (const entry of await PermissionNext.standing()) await PermissionNext.revoke({ id: entry.id })
}

afterEach(() => Instance.disposeAll())

test("an always approval and its removal reach a project that is already open", async () => {
  await using a = await tmpdir({ git: true })
  await using c = await tmpdir({ git: true })
  expect(await within(c.path, () => asks("permission_c1"))).toBe(true)

  await within(a.path, () => allow("permission_a1", "always"))
  expect(await within(c.path, () => asks("permission_c2"))).toBe(false)

  await within(a.path, revoke)
  expect(await within(c.path, PermissionNext.standing)).toEqual([])
  expect(await within(c.path, () => asks("permission_c3"))).toBe(true)
})

test("a later approval in another project does not bring a removed one back", async () => {
  await using a = await tmpdir({ git: true })
  await using c = await tmpdir({ git: true })
  await within(a.path, () => allow("permission_a2", "always"))
  await within(c.path, PermissionNext.standing)
  await within(a.path, revoke)

  await within(c.path, () => allow("permission_c4", "project", "bash"))
  await Instance.disposeAll()
  expect(await within(a.path, PermissionNext.standing)).toEqual([])
  expect(await within(a.path, () => asks("permission_a3"))).toBe(true)
  expect((await within(c.path, PermissionNext.standing)).map((entry) => entry.scope)).toEqual(["project"])
  await within(c.path, revoke)
})

test("a removal by another running OpenScience applies here too", async () => {
  await using a = await tmpdir({ git: true })
  await within(a.path, async () => {
    await allow("permission_a4", "always")
    expect(await asks("permission_a5")).toBe(false)
    // The other program shares only the stored list.
    await Storage.write(["permission-standing", "global"], [])
    expect(await asks("permission_a6")).toBe(true)
    expect(await PermissionNext.standing()).toEqual([])
  })
})
