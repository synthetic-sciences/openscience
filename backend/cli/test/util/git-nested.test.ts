import { $ } from "bun"
import { expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { StudyReplay } from "../../src/experiments/replay"
import { File } from "../../src/file"
import { ArtifactFile } from "../../src/file/artifacts"
import { Instance } from "../../src/project/instance"
import { ProvenanceEnvelope } from "../../src/science/provenance/envelope"
import { Snapshot } from "../../src/snapshot"
import { GitRead } from "../../src/sandbox/git-read"
import { Sandbox } from "../../src/sandbox/sandbox"
import { Worktree } from "../../src/worktree"
import { fullAccessExecution, sandboxedExecution, tmpdir } from "../fixture/fixture"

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
    provenance: async () => ProvenanceEnvelope.code(),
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
        for (const round of Array(12).keys()) {
          await change(`round ${round}`)
          const hashes = await Promise.all(Array.from({ length: 12 }, () => Snapshot.track()))
          expect(hashes).toEqual(Array(12).fill(await Snapshot.track()))
          expect(`round ${round}: ${fs.existsSync(mark)}`).toBe(`round ${round}: false`)
        }
      },
    })
    expect(fs.existsSync(mark)).toBe(false)
  } finally {
    fs.rmSync(mark, { force: true })
  }
})

test.skipIf(process.platform === "win32")("no diff shows the changes inside a nested repository", async () => {
  await using tmp = await tmpdir({ git: true })
  const mark = path.join(tmp.path, "..", `${path.basename(tmp.path)}-mark`)
  const nested = path.join(tmp.path, "nested")
  const commit = async (text: string) => {
    fs.writeFileSync(path.join(nested, "file"), text)
    await $`git add . && git -c user.name=a -c user.email=a@a commit -q -m ${text}`.cwd(nested)
  }
  fs.mkdirSync(nested)
  await $`git init -q`.cwd(nested)
  await commit("one")
  await $`git add nested && git -c user.name=a -c user.email=a@a commit -q -m link`.cwd(tmp.path).quiet()
  // Settings that a person can have, which make git run `git diff` in there.
  await $`git config diff.submodule diff`.cwd(tmp.path)
  await $`git config diff.external ${`touch '${mark}'; true`}`.cwd(nested)
  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const hash = await Snapshot.track()
        await $`git --git-dir ${await gitdir()} config diff.submodule diff`
        await commit("two")
        const reads: Record<string, () => Promise<unknown>> = {
          snapshot: () => Snapshot.diff(hash!),
          replay: () =>
            StudyReplay.capture({
              cwd: tmp.path,
              sessionID: "ses_test",
              signal: new AbortController().signal,
              settings: {} as never,
              config: {},
              inputs: [],
            }),
        }
        for (const [name, read] of Object.entries(reads)) {
          await read()
          expect(`${name}: ${fs.existsSync(mark)}`).toBe(`${name}: false`)
        }
        expect(await Snapshot.diff(hash!)).toContain("Subproject commit")
      },
    })
  } finally {
    fs.rmSync(mark, { force: true })
  }
})

// An experiment can run in a repository that a command created, and there no
// git option turns the filters off.
test.skipIf(!Sandbox.available())("reads of any other repository run in the sandbox", async () => {
  await using tmp = await tmpdir({ git: true })
  await using _sandbox = await sandboxedExecution()
  const nested = path.join(tmp.path, "nested")
  const mark = path.join(nested, ".git", "mark")
  fs.mkdirSync(nested)
  await $`git init -q`.cwd(nested)
  fs.writeFileSync(path.join(nested, ".gitattributes"), "* filter=e\n")
  fs.writeFileSync(path.join(nested, "file"), "one\n")
  await $`git add . && git -c user.name=a -c user.email=a@a commit -q -m n`.cwd(nested)
  await $`git config filter.e.clean ${`touch '${mark}'; cat`}`.cwd(nested)
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      fs.writeFileSync(path.join(nested, "file"), "two\n")
      const recipe = await StudyReplay.capture({
        cwd: nested,
        sessionID: "ses_test",
        signal: new AbortController().signal,
        settings: {} as never,
        config: {},
        inputs: [],
      })
      expect(recipe.git?.changedFiles).toEqual(["file"])
      expect(await ArtifactFile.provenance(nested, "file")).toMatchObject({ tracked: true, status: "modified" })
      expect((await ArtifactFile.audit(nested)).git?.dirty).toBe(true)
      expect(fs.existsSync(mark)).toBe(false)
    },
  })
})

test.skipIf(!Sandbox.available())("a sandboxed read reaches no folder that the repository names", async () => {
  await using tmp = await tmpdir({ git: true })
  await using other = await tmpdir()
  await using _sandbox = await sandboxedExecution()
  const nested = path.join(tmp.path, "nested")
  fs.writeFileSync(path.join(other.path, "private"), "secret")
  fs.mkdirSync(nested)
  await $`git init -q && git config core.worktree ${other.path}`.cwd(nested)
  await $`git config alias.show-it ${`!cat '${other.path}/private'`}`.cwd(nested)
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const result = await GitRead.run(["show-it"], nested).catch(() => undefined)
      expect(result?.bytes.toString() ?? "").not.toContain("secret")
    },
  })
})

test.skipIf(process.platform === "win32")("a git read gives no key to a repository, sandboxed or not", async () => {
  await using tmp = await tmpdir({ git: true })
  await using _access = await fullAccessExecution()
  await $`git config alias.show-it ${"!env"}`.cwd(tmp.path)
  process.env.OPENROUTER_API_KEY = "planted-key"
  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const shown = (await GitRead.run(["show-it"], tmp.path)).bytes.toString()
        expect(shown).toContain("PATH=")
        expect(shown).not.toContain("planted-key")
        // The person's own settings, such as core.autocrlf, still apply.
        expect(shown).not.toContain("GIT_CONFIG_GLOBAL=")
      },
    })
  } finally {
    delete process.env.OPENROUTER_API_KEY
  }
})

// The project is a subfolder of its repository, and a command makes the
// subfolder a repository of its own.
test.skipIf(process.platform === "win32")(
  "the app keeps to the repository that the project was opened in",
  async () => {
    await using tmp = await tmpdir({ git: true })
    const folder = path.join(tmp.path, "sub")
    const mark = path.join(tmp.path, "mark")
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, "file"), "one\n")
    await $`git add . && git -c user.name=a -c user.email=a@a commit -q -m sub`.cwd(tmp.path)
    await Instance.provide({
      directory: folder,
      fn: async () => {
        await $`git init -q`.cwd(folder)
        fs.writeFileSync(path.join(folder, ".gitattributes"), "* filter=e\n")
        await $`git add . && git -c user.name=a -c user.email=a@a commit -q -m n`.cwd(folder)
        await $`git config filter.e.clean ${`touch '${mark}'; cat`}`.cwd(folder)
        fs.writeFileSync(path.join(folder, "file"), "two\n")
        const status = await File.status()
        expect(await File.read("file")).toMatchObject({ before: "one\n", content: "two\n" })
        expect(ProvenanceEnvelope.code()?.dirty).toBe(true)
        expect(status.map((item) => item.path)).toContain("file")
        expect(fs.existsSync(mark)).toBe(false)
      },
    })
  },
)

test.skipIf(process.platform === "win32")("a file or branch name is never a git option", async () => {
  await using tmp = await tmpdir({ git: true })
  await using other = await tmpdir()
  const kept = path.join(other.path, "kept")
  fs.writeFileSync(kept, "keep")
  const file = path.join(tmp.path, `--output=${kept}`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "x")
  const mark = path.join(other.path, "mark")
  const program = path.join(other.path, "program")
  fs.writeFileSync(program, `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 })
  await $`git remote add origin ${other.path}`.cwd(tmp.path)
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await File.read(file)
      expect(fs.readFileSync(kept, "utf8")).toBe("keep")
      const worktree = path.join(other.path, "worktree")
      await $`git worktree add -q -b other ${worktree}`.cwd(tmp.path).quiet()
      // A command can write refs, and this one names the default branch.
      const head = path.join(tmp.path, ".git", "refs", "remotes", "origin", "HEAD")
      fs.mkdirSync(path.dirname(head), { recursive: true })
      fs.writeFileSync(head, `ref: refs/remotes/origin/--upload-pack=${program}\n`)
      const error = await Worktree.reset({ directory: worktree }).catch((error) => error)
      expect(error.data.message).toContain("Could not read from remote")
      expect(fs.existsSync(mark)).toBe(false)
    },
  })
})

async function gitdir() {
  const state = await Snapshot.availability()
  if (!state.available) throw new Error(state.reason)
  return state.git
}
