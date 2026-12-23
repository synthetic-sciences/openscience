import { $ } from "bun"
import { expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { File } from "../../src/file"
import { ArtifactFile } from "../../src/file/artifacts"
import { Instance } from "../../src/project/instance"
import { ProvenanceEnvelope } from "../../src/science/provenance/envelope"
import { Snapshot } from "../../src/snapshot"
import { tmpdir } from "../fixture/fixture"

// A sandboxed command can create a repository in the project and add it to the
// index. Git then runs `git status` inside it, which starts what its config
// names. The project's own protected config does not prevent that.
test.skipIf(process.platform === "win32")("the app's git reads start nothing from a nested repository", async () => {
  await using tmp = await tmpdir({ git: true })
  const mark = path.join(tmp.path, "..", `${path.basename(tmp.path)}-mark`)
  const nested = path.join(tmp.path, "nested")
  const author = ["-c", "user.name=a", "-c", "user.email=a@a"]
  fs.mkdirSync(nested)
  await $`git init -q`.cwd(nested)
  fs.writeFileSync(path.join(nested, ".gitattributes"), "* filter=e\n")
  fs.writeFileSync(path.join(nested, "file"), "one\n")
  await $`git add . && git ${author} commit -q -m nested`.cwd(nested)
  await $`git config filter.e.clean ${`touch '${mark}'; cat`}`.cwd(nested)
  await $`git config core.fsmonitor ${`touch '${mark}'; false`}`.cwd(nested)
  fs.writeFileSync(path.join(tmp.path, ".gitmodules"), '[submodule "n"]\n\tpath = nested\n\turl = x\n\tignore = none\n')
  await $`git add .gitmodules nested && git ${author} commit -q -m link`.cwd(tmp.path).quiet()
  fs.writeFileSync(path.join(tmp.path, "plain.txt"), "x\n")
  const reads: Record<string, () => Promise<unknown>> = {
    status: () => File.status(),
    artifact: () => ArtifactFile.provenance(tmp.path, "plain.txt").then(() => ArtifactFile.audit(tmp.path)),
    provenance: async () => ProvenanceEnvelope.code(tmp.path),
    snapshot: async () => {
      await Snapshot.track()
      fs.writeFileSync(path.join(nested, "file"), "three\n")
      return Snapshot.track()
    },
  }
  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        for (const [name, read] of Object.entries(reads)) {
          fs.rmSync(mark, { force: true })
          fs.writeFileSync(path.join(nested, "file"), `two ${name}\n`)
          await read()
          expect(`${name}: ${fs.existsSync(mark)}`).toBe(`${name}: false`)
        }
        expect((await File.status()).map((item) => item.path)).toContain("plain.txt")
      },
    })
  } finally {
    fs.rmSync(mark, { force: true })
  }
})

// A name that is not valid UTF-8 does not survive being read as text.
test.skipIf(process.platform !== "linux")("an undo snapshot skips a nested repository of any name", async () => {
  await using tmp = await tmpdir({ git: true })
  const mark = path.join(tmp.path, "..", `${path.basename(tmp.path)}-mark`)
  const script = `
    d=$(printf 'n\\377'); mkdir "$d"; cd "$d"; git init -q; echo '* filter=e' > .gitattributes; echo one > file
    git add .; git -c user.name=a -c user.email=a@a commit -q -m n
    git config filter.e.clean "touch '${mark}'; cat"`
  expect((await $`sh -ec ${script}`.cwd(tmp.path).quiet()).exitCode).toBe(0)
  const change = (text: string) => $`sh -c ${`echo ${text} > "$(printf 'n\\377')/file"`}`.cwd(tmp.path)
  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        for (const text of ["two", "three"]) {
          await change(text)
          const hash = await Snapshot.track()
          expect(hash).toBeString()
          await change(`${text} again`)
          await Snapshot.patch(hash!)
          expect(`${text} patch: ${fs.existsSync(mark)}`).toBe(`${text} patch: false`)
          await Snapshot.diff(hash!)
          expect(`${text} diff: ${fs.existsSync(mark)}`).toBe(`${text} diff: false`)
        }
        // Subagents of one project take snapshots at the same time.
        for (const round of [1, 2, 3, 4, 5]) {
          await change(`round ${round}`)
          expect(await Promise.all(Array.from({ length: 6 }, () => Snapshot.track()))).not.toContain(undefined)
          expect(`round ${round}: ${fs.existsSync(mark)}`).toBe(`round ${round}: false`)
        }
      },
    })
    expect(fs.existsSync(mark)).toBe(false)
  } finally {
    fs.rmSync(mark, { force: true })
  }
})
