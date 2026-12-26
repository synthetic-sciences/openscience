import { afterEach, test, expect } from "bun:test"
import { $ } from "bun"
import { Snapshot } from "../../src/snapshot"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"
import { Global } from "../../src/global"
import { RunPaths } from "../../src/sandbox/run-paths"
import fs from "fs/promises"
import path from "path"

afterEach(() => RunPaths.reset())

async function bootstrap() {
  return tmpdir({
    git: true,
    init: async (dir) => {
      const unique = Math.random().toString(36).slice(2)
      const aContent = `A${unique}`
      const bContent = `B${unique}`
      await Bun.write(`${dir}/a.txt`, aContent)
      await Bun.write(`${dir}/b.txt`, bContent)
      await $`git add .`.cwd(dir).quiet()
      await $`git commit --no-gpg-sign -m init`.cwd(dir).quiet()
      return {
        aContent,
        bContent,
      }
    },
  })
}

async function darwinMount(target: string) {
  const image = `${target}-${Math.random().toString(36).slice(2)}.dmg`
  await fs.mkdir(target)
  const created = await $`hdiutil create -quiet -size 5m -fs HFS+ -volname OpenScienceSnapshotTest ${image}`
    .quiet()
    .nothrow()
  if (created.exitCode !== 0) {
    await fs.rm(target, { recursive: true, force: true })
    throw new Error(`Could not create snapshot mount fixture: ${created.stderr.toString().trim()}`)
  }
  const attached = await $`hdiutil attach -quiet -nobrowse -noautoopen -mountpoint ${target} ${image}`.quiet().nothrow()
  if (attached.exitCode !== 0) {
    await fs.rm(image, { force: true })
    await fs.rm(target, { recursive: true, force: true })
    throw new Error(`Could not attach snapshot mount fixture: ${attached.stderr.toString().trim()}`)
  }
  return {
    async [Symbol.asyncDispose]() {
      const detached = await $`hdiutil detach -quiet ${target}`.quiet().nothrow()
      if (detached.exitCode !== 0) {
        const forced = await $`hdiutil detach -quiet -force ${target}`.quiet().nothrow()
        if (forced.exitCode !== 0) {
          throw new Error(`Could not detach snapshot mount fixture: ${forced.stderr.toString().trim()}`)
        }
      }
      await fs.rm(image, { force: true })
    },
  }
}

test("repairs a pre-existing partial snapshot directory", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const git = path.join(Global.Path.data, "snapshot", Instance.project.id)
      await fs.mkdir(path.join(git, "objects"), { recursive: true })
      await Bun.write(path.join(git, "HEAD"), "ref: refs/heads/master\n")

      expect(await Snapshot.track()).toBeTruthy()
      expect((await fs.stat(path.join(git, "refs"))).isDirectory()).toBe(true)
    },
  })
})

test("tracks deleted files correctly", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`rm ${tmp.path}/a.txt`.quiet()

      expect((await Snapshot.patch(before!)).files).toContain(`${tmp.path}/a.txt`)
    },
  })
})

test("revert should remove new files", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/new.txt`, "NEW")

      await Snapshot.revert([await Snapshot.patch(before!)])

      expect(await Bun.file(`${tmp.path}/new.txt`).exists()).toBe(false)
    },
  })
})

test("revert in subdirectory", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`mkdir -p ${tmp.path}/sub`.quiet()
      await Bun.write(`${tmp.path}/sub/file.txt`, "SUB")

      await Snapshot.revert([await Snapshot.patch(before!)])

      expect(await Bun.file(`${tmp.path}/sub/file.txt`).exists()).toBe(false)
      // Note: revert currently only removes files, not directories
      // The empty subdirectory will remain
    },
  })
})

test("multiple file operations", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`rm ${tmp.path}/a.txt`.quiet()
      await Bun.write(`${tmp.path}/c.txt`, "C")
      await $`mkdir -p ${tmp.path}/dir`.quiet()
      await Bun.write(`${tmp.path}/dir/d.txt`, "D")
      await Bun.write(`${tmp.path}/b.txt`, "MODIFIED")

      await Snapshot.revert([await Snapshot.patch(before!)])

      expect(await Bun.file(`${tmp.path}/a.txt`).text()).toBe(tmp.extra.aContent)
      expect(await Bun.file(`${tmp.path}/c.txt`).exists()).toBe(false)
      // Note: revert currently only removes files, not directories
      // The empty directory will remain
      expect(await Bun.file(`${tmp.path}/b.txt`).text()).toBe(tmp.extra.bContent)
    },
  })
})

test("empty directory handling", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`mkdir ${tmp.path}/empty`.quiet()

      expect((await Snapshot.patch(before!)).files.length).toBe(0)
    },
  })
})

test("binary file handling", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/image.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47]))

      const patch = await Snapshot.patch(before!)
      expect(patch.files).toContain(`${tmp.path}/image.png`)

      await Snapshot.revert([patch])
      expect(await Bun.file(`${tmp.path}/image.png`).exists()).toBe(false)
    },
  })
})

test("symlink handling", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`ln -s ${tmp.path}/a.txt ${tmp.path}/link.txt`.quiet()

      expect((await Snapshot.patch(before!)).files).toContain(`${tmp.path}/link.txt`)
    },
  })
})

test("large file handling", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/large.txt`, "x".repeat(1024 * 1024))

      expect((await Snapshot.patch(before!)).files).toContain(`${tmp.path}/large.txt`)
    },
  })
})

test("nested directory revert", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`mkdir -p ${tmp.path}/level1/level2/level3`.quiet()
      await Bun.write(`${tmp.path}/level1/level2/level3/deep.txt`, "DEEP")

      await Snapshot.revert([await Snapshot.patch(before!)])

      expect(await Bun.file(`${tmp.path}/level1/level2/level3/deep.txt`).exists()).toBe(false)
    },
  })
})

test("special characters in filenames", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/file with spaces.txt`, "SPACES")
      await Bun.write(`${tmp.path}/file-with-dashes.txt`, "DASHES")
      await Bun.write(`${tmp.path}/file_with_underscores.txt`, "UNDERSCORES")

      const files = (await Snapshot.patch(before!)).files
      expect(files).toContain(`${tmp.path}/file with spaces.txt`)
      expect(files).toContain(`${tmp.path}/file-with-dashes.txt`)
      expect(files).toContain(`${tmp.path}/file_with_underscores.txt`)
    },
  })
})

test("patch and revert preserve filenames containing newlines", async () => {
  if (process.platform === "win32") return
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()
      const file = `${tmp.path}/line\nbreak.txt`
      await Bun.write(file, "newline")

      const patch = await Snapshot.patch(before!)
      expect(patch.files).toContain(file)
      expect(await Snapshot.revert([patch])).toMatchObject({ status: "applied", removed: ["line\nbreak.txt"] })
      expect(await Bun.file(file).exists()).toBe(false)
    },
  })
})

test("revert with empty patches", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      // Should not crash with empty patches and should report an honest no-op.
      await expect(Snapshot.revert([])).resolves.toEqual({
        status: "noop",
        restored: [],
        removed: [],
        skipped: [],
        errors: [],
      })

      await expect(Snapshot.revert([{ hash: "dummy", files: [] }])).resolves.toMatchObject({ status: "noop" })
    },
  })
})

test("patch with invalid hash", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      // Create a change
      await Bun.write(`${tmp.path}/test.txt`, "TEST")

      // Try to patch with invalid hash - should handle gracefully
      const patch = await Snapshot.patch("invalid-hash-12345")
      expect(patch.files).toEqual([])
      expect(patch.hash).toBe("invalid-hash-12345")
    },
  })
})

test("revert non-existent file", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      // Try to revert a file that doesn't exist in the snapshot
      // This should not crash
      await expect(
        Snapshot.revert([
          {
            hash: before!,
            files: [`${tmp.path}/nonexistent.txt`],
          },
        ]),
      ).resolves.toEqual({ status: "noop", restored: [], removed: [], skipped: [], errors: [] })
    },
  })
})

test("unicode filenames", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      const unicodeFiles = [
        { path: `${tmp.path}/文件.txt`, content: "chinese content" },
        { path: `${tmp.path}/🚀rocket.txt`, content: "emoji content" },
        { path: `${tmp.path}/café.txt`, content: "accented content" },
        { path: `${tmp.path}/файл.txt`, content: "cyrillic content" },
      ]

      for (const file of unicodeFiles) {
        await Bun.write(file.path, file.content)
      }

      const patch = await Snapshot.patch(before!)
      expect(patch.files.length).toBe(4)

      for (const file of unicodeFiles) {
        expect(patch.files).toContain(file.path)
      }

      await Snapshot.revert([patch])

      for (const file of unicodeFiles) {
        expect(await Bun.file(file.path).exists()).toBe(false)
      }
    },
  })
})

test("unicode filenames modification and restore", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const chineseFile = `${tmp.path}/文件.txt`
      const cyrillicFile = `${tmp.path}/файл.txt`

      await Bun.write(chineseFile, "original chinese")
      await Bun.write(cyrillicFile, "original cyrillic")

      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(chineseFile, "modified chinese")
      await Bun.write(cyrillicFile, "modified cyrillic")

      const patch = await Snapshot.patch(before!)
      expect(patch.files).toContain(chineseFile)
      expect(patch.files).toContain(cyrillicFile)

      await Snapshot.revert([patch])

      expect(await Bun.file(chineseFile).text()).toBe("original chinese")
      expect(await Bun.file(cyrillicFile).text()).toBe("original cyrillic")
    },
  })
})

test("unicode filenames in subdirectories", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`mkdir -p "${tmp.path}/目录/подкаталог"`.quiet()
      const deepFile = `${tmp.path}/目录/подкаталог/文件.txt`
      await Bun.write(deepFile, "deep unicode content")

      const patch = await Snapshot.patch(before!)
      expect(patch.files).toContain(deepFile)

      await Snapshot.revert([patch])
      expect(await Bun.file(deepFile).exists()).toBe(false)
    },
  })
})

test("very long filenames", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      const longName = "a".repeat(200) + ".txt"
      const longFile = `${tmp.path}/${longName}`

      await Bun.write(longFile, "long filename content")

      const patch = await Snapshot.patch(before!)
      expect(patch.files).toContain(longFile)

      await Snapshot.revert([patch])
      expect(await Bun.file(longFile).exists()).toBe(false)
    },
  })
})

test("hidden files", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/.hidden`, "hidden content")
      await Bun.write(`${tmp.path}/.gitignore`, "*.log")
      await Bun.write(`${tmp.path}/.config`, "config content")

      const patch = await Snapshot.patch(before!)
      expect(patch.files).toContain(`${tmp.path}/.hidden`)
      expect(patch.files).toContain(`${tmp.path}/.gitignore`)
      expect(patch.files).toContain(`${tmp.path}/.config`)
    },
  })
})

test("nested symlinks", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`mkdir -p ${tmp.path}/sub/dir`.quiet()
      await Bun.write(`${tmp.path}/sub/dir/target.txt`, "target content")
      await $`ln -s ${tmp.path}/sub/dir/target.txt ${tmp.path}/sub/dir/link.txt`.quiet()
      await $`ln -s ${tmp.path}/sub ${tmp.path}/sub-link`.quiet()

      const patch = await Snapshot.patch(before!)
      expect(patch.files).toContain(`${tmp.path}/sub/dir/link.txt`)
      expect(patch.files).toContain(`${tmp.path}/sub-link`)
    },
  })
})

test("file permissions and ownership changes", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      // Change permissions multiple times
      await $`chmod 600 ${tmp.path}/a.txt`.quiet()
      await $`chmod 755 ${tmp.path}/a.txt`.quiet()
      await $`chmod 644 ${tmp.path}/a.txt`.quiet()

      const patch = await Snapshot.patch(before!)
      // Note: git doesn't track permission changes on existing files by default
      // Only tracks executable bit when files are first added
      expect(patch.files.length).toBe(0)
    },
  })
})

test("circular symlinks", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      // Create circular symlink
      await $`ln -s ${tmp.path}/circular ${tmp.path}/circular`.quiet().nothrow()

      const patch = await Snapshot.patch(before!)
      expect(patch.files.length).toBeGreaterThanOrEqual(0) // Should not crash
    },
  })
})

test("gitignore changes", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/.gitignore`, "*.ignored")
      await Bun.write(`${tmp.path}/test.ignored`, "ignored content")
      await Bun.write(`${tmp.path}/normal.txt`, "normal content")

      const patch = await Snapshot.patch(before!)

      // Should track gitignore itself
      expect(patch.files).toContain(`${tmp.path}/.gitignore`)
      // Should track normal files
      expect(patch.files).toContain(`${tmp.path}/normal.txt`)
      // Should not track ignored files (git won't see them)
      expect(patch.files).not.toContain(`${tmp.path}/test.ignored`)
    },
  })
})

test("concurrent file operations during patch", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      // Start creating files
      const createPromise = (async () => {
        for (let i = 0; i < 10; i++) {
          await Bun.write(`${tmp.path}/concurrent${i}.txt`, `concurrent${i}`)
          // Small delay to simulate concurrent operations
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
      })()

      // Get patch while files are being created
      const patchPromise = Snapshot.patch(before!)

      await createPromise
      const patch = await patchPromise

      // Should capture some or all of the concurrent files
      expect(patch.files.length).toBeGreaterThanOrEqual(0)
    },
  })
})

test("snapshot state isolation between projects", async () => {
  // Test that different projects don't interfere with each other
  await using tmp1 = await bootstrap()
  await using tmp2 = await bootstrap()

  await Instance.provide({
    directory: tmp1.path,
    fn: async () => {
      const before1 = await Snapshot.track()
      await Bun.write(`${tmp1.path}/project1.txt`, "project1 content")
      const patch1 = await Snapshot.patch(before1!)
      expect(patch1.files).toContain(`${tmp1.path}/project1.txt`)
    },
  })

  await Instance.provide({
    directory: tmp2.path,
    fn: async () => {
      const before2 = await Snapshot.track()
      await Bun.write(`${tmp2.path}/project2.txt`, "project2 content")
      const patch2 = await Snapshot.patch(before2!)
      expect(patch2.files).toContain(`${tmp2.path}/project2.txt`)

      // Ensure project1 files don't appear in project2
      expect(patch2.files).not.toContain(`${tmp1?.path}/project1.txt`)
    },
  })
})

test("patch detects changes in secondary worktree", async () => {
  await using tmp = await bootstrap()
  const worktreePath = `${tmp.path}-worktree`
  await $`git worktree add ${worktreePath} HEAD`.cwd(tmp.path).quiet()

  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect(await Snapshot.track()).toBeTruthy()
      },
    })

    await Instance.provide({
      directory: worktreePath,
      fn: async () => {
        const before = await Snapshot.track()
        expect(before).toBeTruthy()

        const worktreeFile = `${worktreePath}/worktree.txt`
        await Bun.write(worktreeFile, "worktree content")

        const patch = await Snapshot.patch(before!)
        expect(patch.files).toContain(worktreeFile)
      },
    })
  } finally {
    await $`git worktree remove --force ${worktreePath}`.cwd(tmp.path).quiet().nothrow()
    await $`rm -rf ${worktreePath}`.quiet()
  }
})

test("revert only removes files in invoking worktree", async () => {
  await using tmp = await bootstrap()
  const worktreePath = `${tmp.path}-worktree`
  await $`git worktree add ${worktreePath} HEAD`.cwd(tmp.path).quiet()

  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect(await Snapshot.track()).toBeTruthy()
      },
    })
    const primaryFile = `${tmp.path}/worktree.txt`
    await Bun.write(primaryFile, "primary content")

    await Instance.provide({
      directory: worktreePath,
      fn: async () => {
        const before = await Snapshot.track()
        expect(before).toBeTruthy()

        const worktreeFile = `${worktreePath}/worktree.txt`
        await Bun.write(worktreeFile, "worktree content")

        const patch = await Snapshot.patch(before!)
        await Snapshot.revert([patch])

        expect(await Bun.file(worktreeFile).exists()).toBe(false)
      },
    })

    expect(await Bun.file(primaryFile).text()).toBe("primary content")
  } finally {
    await $`git worktree remove --force ${worktreePath}`.cwd(tmp.path).quiet().nothrow()
    await $`rm -rf ${worktreePath}`.quiet()
    await $`rm -f ${tmp.path}/worktree.txt`.quiet()
  }
})

test("revert ignores malformed patch files outside the worktree", async () => {
  await using tmp = await bootstrap()
  const outside = `${tmp.path}-outside.txt`
  await Bun.write(outside, "keep")

  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const before = await Snapshot.track()
        expect(before).toBeTruthy()

        const result = await Snapshot.revert([{ hash: before!, files: [outside] }])

        expect(result.status).toBe("partial")
        expect(result.errors[0]?.message).toContain("outside")
        expect(await Bun.file(outside).text()).toBe("keep")
      },
    })
  } finally {
    await $`rm -f ${outside}`.quiet()
  }
})

test("revert ignores malformed patch files through a symlinked parent", async () => {
  await using tmp = await bootstrap()
  const outside = `${tmp.path}-outside`
  await $`mkdir -p ${outside}`.quiet()
  await Bun.write(`${outside}/owned.txt`, "keep")

  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const before = await Snapshot.track()
        expect(before).toBeTruthy()

        await $`ln -s ${outside} ${tmp.path}/linked`.quiet()
        const result = await Snapshot.revert([{ hash: before!, files: [`${tmp.path}/linked/owned.txt`] }])

        expect(result.status).toBe("partial")
        expect(result.errors[0]?.message).toContain("symlinked parent")
        expect(await Bun.file(`${outside}/owned.txt`).text()).toBe("keep")
      },
    })
  } finally {
    await $`rm -rf ${outside}`.quiet()
  }
})

test("revert fails closed when a verified deletion parent is swapped for an external symlink", async () => {
  if (process.platform === "win32") return
  await using tmp = await bootstrap()
  const outside = `${tmp.path}-snapshot-race-outside`
  const displaced = `${tmp.path}-snapshot-race-parent`
  await fs.mkdir(outside)
  await Bun.write(path.join(outside, "sentinel.txt"), "outside sentinel")

  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const before = await Snapshot.track()
        expect(before).toBeTruthy()
        const parent = path.join(tmp.path, "nested")
        await fs.mkdir(parent)
        await Bun.write(path.join(parent, "sentinel.txt"), "worktree file")
        const patch = await Snapshot.patch(before!)
        const swapped = { value: false }

        using barrier = Snapshot.testing({
          afterMutationParentVerify: async (operation, target) => {
            if (operation !== "remove" || target !== path.join(parent, "sentinel.txt")) return
            swapped.value = true
            await fs.rename(parent, displaced)
            await fs.symlink(outside, parent)
          },
        })
        const result = await Snapshot.revert([patch])

        expect(swapped.value).toBe(true)
        expect(result.status).toBe("partial")
        expect(result.errors[0]?.message).toContain("identity changed")
        expect(await Bun.file(path.join(outside, "sentinel.txt")).text()).toBe("outside sentinel")
      },
    })
  } finally {
    await fs.rm(path.join(tmp.path, "nested"), { force: true })
    await fs.rename(displaced, path.join(tmp.path, "nested")).catch(() => undefined)
    await fs.rm(outside, { recursive: true, force: true })
  }
})

test("revert fails closed when a verified restore parent is swapped for an external symlink", async () => {
  if (process.platform === "win32") return
  await using tmp = await bootstrap()
  const outside = `${tmp.path}-snapshot-restore-race-outside`
  const displaced = `${tmp.path}-snapshot-restore-race-parent`
  const parent = path.join(tmp.path, "nested")
  const file = path.join(parent, "sentinel.txt")
  await fs.mkdir(outside)
  await Bun.write(path.join(outside, "sentinel.txt"), "outside sentinel")

  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await fs.mkdir(parent)
        await Bun.write(file, "snapshot content")
        const before = await Snapshot.track()
        expect(before).toBeTruthy()
        await Bun.write(file, "changed content")
        const patch = await Snapshot.patch(before!)
        const swapped = { value: false }

        using barrier = Snapshot.testing({
          afterMutationParentVerify: async (operation, target) => {
            if (operation !== "restore" || target !== file) return
            swapped.value = true
            await fs.rename(parent, displaced)
            await fs.symlink(outside, parent)
          },
        })
        const result = await Snapshot.revert([patch])

        expect(swapped.value).toBe(true)
        expect(result.status).toBe("partial")
        expect(result.errors[0]?.message).toContain("identity changed")
        expect(await Bun.file(path.join(outside, "sentinel.txt")).text()).toBe("outside sentinel")
      },
    })
  } finally {
    await fs.rm(parent, { force: true })
    await fs.rename(displaced, parent).catch(() => undefined)
    await fs.rm(outside, { recursive: true, force: true })
  }
})

test("revert writes every byte when the host accepts only short writes", async () => {
  if (process.platform === "win32") return
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const file = path.join(tmp.path, "partial-write.bin")
      const original = Uint8Array.from({ length: 1025 }, (_, index) => index % 251)
      await Bun.write(file, original)
      const before = await Snapshot.track()
      expect(before).toBeTruthy()
      await Bun.write(file, new Uint8Array([0xff]))
      const patch = await Snapshot.patch(before!)
      const writes = { value: 0 }

      using short = Snapshot.testing({
        writeChunkLimit: (_offset, remaining) => {
          writes.value++
          return Math.min(3, remaining)
        },
      })
      const result = await Snapshot.revert([patch])
      const restored = Buffer.from(await Bun.file(file).arrayBuffer())

      expect(result.status).toBe("applied")
      expect(writes.value).toBeGreaterThan(300)
      expect(restored.equals(original)).toBe(true)
    },
  })
})

test("revert refuses to remove through a mounted parent", async () => {
  if (process.platform !== "darwin") return
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()
      const parent = path.join(tmp.path, "mounted")
      await using volume = await darwinMount(parent)
      const sentinel = path.join(parent, "sentinel.txt")
      await Bun.write(sentinel, "mounted sentinel")

      const result = await Snapshot.revert([{ hash: before!, files: [sentinel] }])

      expect(result.status).toBe("partial")
      expect(result.errors[0]?.message).toContain("mounted snapshot parent")
      expect(await Bun.file(sentinel).text()).toBe("mounted sentinel")
    },
  })
})

test("revert refuses to restore through a mounted parent", async () => {
  if (process.platform !== "darwin") return
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const parent = path.join(tmp.path, "mounted")
      const sentinel = path.join(parent, "sentinel.txt")
      await fs.mkdir(parent)
      await Bun.write(sentinel, "snapshot content")
      const before = await Snapshot.track()
      expect(before).toBeTruthy()
      await fs.rm(parent, { recursive: true })
      await using volume = await darwinMount(parent)
      await Bun.write(sentinel, "mounted sentinel")

      const result = await Snapshot.revert([{ hash: before!, files: [sentinel] }])

      expect(result.status).toBe("partial")
      expect(result.errors[0]?.message).toContain("mounted snapshot parent")
      expect(await Bun.file(sentinel).text()).toBe("mounted sentinel")
    },
  })
})

test("revert structurally fails closed on a same-device parent mount transition", async () => {
  if (process.platform === "win32") return
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()
      const parent = path.join(tmp.path, "mounted")
      const sentinel = path.join(parent, "sentinel.txt")
      await fs.mkdir(parent)
      await Bun.write(sentinel, "worktree sentinel")

      using boundary = Snapshot.testing({
        mountIdentity: (target, actual) => (target === parent ? `${actual}:mounted` : actual),
      })
      const result = await Snapshot.revert([{ hash: before!, files: [sentinel] }])

      expect(result.status).toBe("partial")
      expect(result.errors[0]?.message).toContain("mounted snapshot parent")
      expect(await Bun.file(sentinel).text()).toBe("worktree sentinel")
    },
  })
})

test("restore structurally fails closed on a same-device parent mount transition", async () => {
  if (process.platform === "win32") return
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const parent = path.join(tmp.path, "mounted")
      const sentinel = path.join(parent, "sentinel.txt")
      await fs.mkdir(parent)
      await Bun.write(sentinel, "snapshot content")
      const before = await Snapshot.track()
      expect(before).toBeTruthy()
      await Bun.write(sentinel, "worktree sentinel")

      using boundary = Snapshot.testing({
        mountIdentity: (target, actual) => (target === parent ? `${actual}:mounted` : actual),
      })
      const result = await Snapshot.revert([{ hash: before!, files: [sentinel] }])

      expect(result.status).toBe("partial")
      expect(result.errors[0]?.message).toContain("mounted snapshot parent")
      expect(await Bun.file(sentinel).text()).toBe("worktree sentinel")
    },
  })
})

test("diff reports worktree-only/shared edits and ignores primary-only", async () => {
  await using tmp = await bootstrap()
  const worktreePath = `${tmp.path}-worktree`
  await $`git worktree add ${worktreePath} HEAD`.cwd(tmp.path).quiet()

  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect(await Snapshot.track()).toBeTruthy()
      },
    })

    await Instance.provide({
      directory: worktreePath,
      fn: async () => {
        const before = await Snapshot.track()
        expect(before).toBeTruthy()

        await Bun.write(`${worktreePath}/worktree-only.txt`, "worktree diff content")
        await Bun.write(`${worktreePath}/shared.txt`, "worktree edit")
        await Bun.write(`${tmp.path}/shared.txt`, "primary edit")
        await Bun.write(`${tmp.path}/primary-only.txt`, "primary change")

        const diff = await Snapshot.diff(before!)
        expect(diff).toContain("worktree-only.txt")
        expect(diff).toContain("shared.txt")
        expect(diff).not.toContain("primary-only.txt")
      },
    })
  } finally {
    await $`git worktree remove --force ${worktreePath}`.cwd(tmp.path).quiet().nothrow()
    await $`rm -rf ${worktreePath}`.quiet()
    await $`rm -f ${tmp.path}/shared.txt`.quiet()
    await $`rm -f ${tmp.path}/primary-only.txt`.quiet()
  }
})

test("track with no changes returns same hash", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const hash1 = await Snapshot.track()
      expect(hash1).toBeTruthy()

      // Track again with no changes
      const hash2 = await Snapshot.track()
      expect(hash2).toBe(hash1!)

      // Track again
      const hash3 = await Snapshot.track()
      expect(hash3).toBe(hash1!)
    },
  })
})

test("diff function with various changes", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      // Make various changes
      await $`rm ${tmp.path}/a.txt`.quiet()
      await Bun.write(`${tmp.path}/new.txt`, "new content")
      await Bun.write(`${tmp.path}/b.txt`, "modified content")

      const diff = await Snapshot.diff(before!)
      expect(diff).toContain("a.txt")
      expect(diff).toContain("b.txt")
      expect(diff).toContain("new.txt")
    },
  })
})

test("restore function", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      // Make changes
      await $`rm ${tmp.path}/a.txt`.quiet()
      await Bun.write(`${tmp.path}/new.txt`, "new content")
      await Bun.write(`${tmp.path}/b.txt`, "modified")

      // Restore to original state
      await Snapshot.restore(before!)

      expect(await Bun.file(`${tmp.path}/a.txt`).exists()).toBe(true)
      expect(await Bun.file(`${tmp.path}/a.txt`).text()).toBe(tmp.extra.aContent)
      expect(await Bun.file(`${tmp.path}/new.txt`).exists()).toBe(false)
      expect(await Bun.file(`${tmp.path}/b.txt`).text()).toBe(tmp.extra.bContent)
    },
  })
})

test("revert restores the exact target tree across create edit delete rename symlink mode and untracked changes", async () => {
  if (process.platform === "win32") return
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await Bun.write(`${tmp.path}/edited.txt`, "before edit")
      await Bun.write(`${tmp.path}/deleted.txt`, "before delete")
      await Bun.write(`${tmp.path}/rename-old.txt`, "before rename")
      await Bun.write(`${tmp.path}/script.sh`, "#!/bin/sh\necho before\n")
      await fs.chmod(`${tmp.path}/script.sh`, 0o755)
      await fs.symlink("a.txt", `${tmp.path}/link.txt`)
      await Bun.write(`${tmp.path}/untracked.txt`, "untracked before")

      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/edited.txt`, "after edit")
      await fs.rm(`${tmp.path}/deleted.txt`)
      await fs.rename(`${tmp.path}/rename-old.txt`, `${tmp.path}/rename-new.txt`)
      await fs.rm(`${tmp.path}/link.txt`)
      await fs.symlink("b.txt", `${tmp.path}/link.txt`)
      await fs.chmod(`${tmp.path}/script.sh`, 0o644)
      await Bun.write(`${tmp.path}/untracked.txt`, "untracked after")
      await Bun.write(`${tmp.path}/created.txt`, "after create")

      const patch = await Snapshot.patch(before!)
      expect(patch.files).toContain(`${tmp.path}/rename-old.txt`)
      expect(patch.files).toContain(`${tmp.path}/rename-new.txt`)
      const result = await Snapshot.revert([patch])

      expect(result.status).toBe("applied")
      expect(result.errors).toEqual([])
      expect(result.restored).toEqual(
        expect.arrayContaining([
          "deleted.txt",
          "edited.txt",
          "link.txt",
          "rename-old.txt",
          "script.sh",
          "untracked.txt",
        ]),
      )
      expect(result.removed).toEqual(expect.arrayContaining(["created.txt", "rename-new.txt"]))
      expect(await Bun.file(`${tmp.path}/edited.txt`).text()).toBe("before edit")
      expect(await Bun.file(`${tmp.path}/deleted.txt`).text()).toBe("before delete")
      expect(await Bun.file(`${tmp.path}/rename-old.txt`).text()).toBe("before rename")
      expect(await Bun.file(`${tmp.path}/rename-new.txt`).exists()).toBe(false)
      expect(await fs.readlink(`${tmp.path}/link.txt`)).toBe("a.txt")
      expect((await fs.stat(`${tmp.path}/script.sh`)).mode & 0o777).toBe(0o755)
      expect(await Bun.file(`${tmp.path}/untracked.txt`).text()).toBe("untracked before")
      expect(await Bun.file(`${tmp.path}/created.txt`).exists()).toBe(false)
      expect((await $`git status --porcelain -- untracked.txt`.cwd(tmp.path).quiet().text()).trim()).toBe(
        "?? untracked.txt",
      )
    },
  })
})

test("restore reports and preserves an exact snapshot tree", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await Bun.write(`${tmp.path}/target.txt`, "target")
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/target.txt`, "changed")
      await Bun.write(`${tmp.path}/extra.txt`, "extra")
      const result = await Snapshot.restore(before!)

      expect(result).toEqual({
        status: "applied",
        restored: ["target.txt"],
        removed: ["extra.txt"],
        skipped: [],
        errors: [],
      })
      expect(await Bun.file(`${tmp.path}/target.txt`).text()).toBe("target")
      expect(await Bun.file(`${tmp.path}/extra.txt`).exists()).toBe(false)
    },
  })
})

test("revert should not delete files that existed but were deleted in snapshot", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const snapshot1 = await Snapshot.track()
      expect(snapshot1).toBeTruthy()

      await $`rm ${tmp.path}/a.txt`.quiet()

      const snapshot2 = await Snapshot.track()
      expect(snapshot2).toBeTruthy()

      await Bun.write(`${tmp.path}/a.txt`, "recreated content")

      const patch = await Snapshot.patch(snapshot2!)
      expect(patch.files).toContain(`${tmp.path}/a.txt`)

      await Snapshot.revert([patch])

      expect(await Bun.file(`${tmp.path}/a.txt`).exists()).toBe(false)
    },
  })
})

test("revert preserves file that existed in snapshot when deleted then recreated", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await Bun.write(`${tmp.path}/existing.txt`, "original content")

      const snapshot = await Snapshot.track()
      expect(snapshot).toBeTruthy()

      await $`rm ${tmp.path}/existing.txt`.quiet()
      await Bun.write(`${tmp.path}/existing.txt`, "recreated")
      await Bun.write(`${tmp.path}/newfile.txt`, "new")

      const patch = await Snapshot.patch(snapshot!)
      expect(patch.files).toContain(`${tmp.path}/existing.txt`)
      expect(patch.files).toContain(`${tmp.path}/newfile.txt`)

      await Snapshot.revert([patch])

      expect(await Bun.file(`${tmp.path}/newfile.txt`).exists()).toBe(false)
      expect(await Bun.file(`${tmp.path}/existing.txt`).exists()).toBe(true)
      expect(await Bun.file(`${tmp.path}/existing.txt`).text()).toBe("original content")
    },
  })
})

test("diffFull with new file additions", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/new.txt`, "new content")

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(1)

      const newFileDiff = diffs[0]
      expect(newFileDiff.file).toBe("new.txt")
      expect(newFileDiff.before).toBe("")
      expect(newFileDiff.after).toBe("new content")
      expect(newFileDiff.additions).toBe(1)
      expect(newFileDiff.deletions).toBe(0)
    },
  })
})

test("diffFull with file modifications", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/b.txt`, "modified content")

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(1)

      const modifiedFileDiff = diffs[0]
      expect(modifiedFileDiff.file).toBe("b.txt")
      expect(modifiedFileDiff.before).toBe(tmp.extra.bContent)
      expect(modifiedFileDiff.after).toBe("modified content")
      expect(modifiedFileDiff.additions).toBeGreaterThan(0)
      expect(modifiedFileDiff.deletions).toBeGreaterThan(0)
    },
  })
})

test("diffFull with file deletions", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await $`rm ${tmp.path}/a.txt`.quiet()

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(1)

      const removedFileDiff = diffs[0]
      expect(removedFileDiff.file).toBe("a.txt")
      expect(removedFileDiff.before).toBe(tmp.extra.aContent)
      expect(removedFileDiff.after).toBe("")
      expect(removedFileDiff.additions).toBe(0)
      expect(removedFileDiff.deletions).toBe(1)
    },
  })
})

test("diffFull with multiple line additions", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/multi.txt`, "line1\nline2\nline3")

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(1)

      const multiDiff = diffs[0]
      expect(multiDiff.file).toBe("multi.txt")
      expect(multiDiff.before).toBe("")
      expect(multiDiff.after).toBe("line1\nline2\nline3")
      expect(multiDiff.additions).toBe(3)
      expect(multiDiff.deletions).toBe(0)
    },
  })
})

test("diffFull with addition and deletion", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/added.txt`, "added content")
      await $`rm ${tmp.path}/a.txt`.quiet()

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(2)

      const addedFileDiff = diffs.find((d) => d.file === "added.txt")
      expect(addedFileDiff).toBeDefined()
      expect(addedFileDiff!.before).toBe("")
      expect(addedFileDiff!.after).toBe("added content")
      expect(addedFileDiff!.additions).toBe(1)
      expect(addedFileDiff!.deletions).toBe(0)

      const removedFileDiff = diffs.find((d) => d.file === "a.txt")
      expect(removedFileDiff).toBeDefined()
      expect(removedFileDiff!.before).toBe(tmp.extra.aContent)
      expect(removedFileDiff!.after).toBe("")
      expect(removedFileDiff!.additions).toBe(0)
      expect(removedFileDiff!.deletions).toBe(1)
    },
  })
})

test("diffFull with multiple additions and deletions", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/multi1.txt`, "line1\nline2\nline3")
      await Bun.write(`${tmp.path}/multi2.txt`, "single line")
      await $`rm ${tmp.path}/a.txt`.quiet()
      await $`rm ${tmp.path}/b.txt`.quiet()

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(4)

      const multi1Diff = diffs.find((d) => d.file === "multi1.txt")
      expect(multi1Diff).toBeDefined()
      expect(multi1Diff!.additions).toBe(3)
      expect(multi1Diff!.deletions).toBe(0)

      const multi2Diff = diffs.find((d) => d.file === "multi2.txt")
      expect(multi2Diff).toBeDefined()
      expect(multi2Diff!.additions).toBe(1)
      expect(multi2Diff!.deletions).toBe(0)

      const removedADiff = diffs.find((d) => d.file === "a.txt")
      expect(removedADiff).toBeDefined()
      expect(removedADiff!.additions).toBe(0)
      expect(removedADiff!.deletions).toBe(1)

      const removedBDiff = diffs.find((d) => d.file === "b.txt")
      expect(removedBDiff).toBeDefined()
      expect(removedBDiff!.additions).toBe(0)
      expect(removedBDiff!.deletions).toBe(1)
    },
  })
})

test("diffFull with no changes", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(0)
    },
  })
})

test("diffFull with binary file changes", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/binary.bin`, new Uint8Array([0x00, 0x01, 0x02, 0x03]))

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(1)

      const binaryDiff = diffs[0]
      expect(binaryDiff.file).toBe("binary.bin")
      expect(binaryDiff.before).toBe("")
    },
  })
})

test("diffFull with whitespace changes", async () => {
  await using tmp = await bootstrap()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await Bun.write(`${tmp.path}/whitespace.txt`, "line1\nline2")
      const before = await Snapshot.track()
      expect(before).toBeTruthy()

      await Bun.write(`${tmp.path}/whitespace.txt`, "line1\n\nline2\n")

      const after = await Snapshot.track()
      expect(after).toBeTruthy()

      const diffs = await Snapshot.diffFull(before!, after!)
      expect(diffs.length).toBe(1)

      const whitespaceDiff = diffs[0]
      expect(whitespaceDiff.file).toBe("whitespace.txt")
      expect(whitespaceDiff.additions).toBeGreaterThan(0)
    },
  })
})

test("a hidden file is not staged, compared, restored or deleted", async () => {
  await using tmp = await bootstrap()
  const hidden = path.join(tmp.path, "run [1]", "private", "answer.txt")
  await Bun.write(hidden, "hidden one")
  await Bun.write(path.join(tmp.path, "run [1]", "notes.txt"), "notes")
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const git = path.join(Global.Path.data, "snapshot", Instance.project.id)
      // An earlier run, without the flag, has the file in its snapshot.
      const old = (await Snapshot.track())!
      await Bun.write(hidden, "hidden two")
      RunPaths.set({ hide: ["run [1]/private"] }, tmp.path)

      const before = (await Snapshot.track())!
      const names = await $`git --git-dir ${git} ls-tree -r --name-only ${before}`.text()
      expect(names).toContain("run [1]/notes.txt")
      expect(names).not.toContain("answer.txt")
      await Bun.write(hidden, "hidden three")
      await Bun.write(path.join(tmp.path, "a.txt"), "changed")
      expect((await Snapshot.patch(old)).files).toEqual([path.join(tmp.path, "a.txt")])
      expect(await Snapshot.diff(old)).not.toContain("answer.txt")
      expect((await Snapshot.diffFull(old, before)).map((item) => item.file)).toEqual([])

      const all = await Snapshot.restore(old)
      expect(all).toMatchObject({ status: "applied", restored: ["a.txt"], removed: [], skipped: [] })
      for (const snapshot of [old, before]) {
        const named = await Snapshot.restore(snapshot, [hidden])
        expect(named).toMatchObject({ status: "partial", restored: [], removed: [] })
        expect(named.errors[0]?.message).toContain("is hidden in this run")
      }
      expect(await Bun.file(hidden).text()).toBe("hidden three")
    },
  })
})

test("a restore does not change a read-only file or a folder that holds a protected one", async () => {
  await using tmp = await bootstrap()
  const config = path.join(tmp.path, "config.yaml")
  await Bun.write(config, "a: 1")
  await Bun.write(path.join(tmp.path, "run"), "a file for now")
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = (await Snapshot.track())!
      await Bun.write(config, "a: 2")
      await fs.rm(path.join(tmp.path, "run"))
      const hidden = path.join(tmp.path, "run", "private", "answer.txt")
      await Bun.write(hidden, "hidden")
      const added = path.join(tmp.path, "data", "added.txt")
      await Bun.write(added, "added")
      await Bun.write(path.join(tmp.path, "a.txt"), "changed")
      RunPaths.set({ hide: ["run/private"], read: ["config.yaml", "data"] }, tmp.path)

      // The restore would put the file `run` where the folder is, and drop the hidden file with it.
      for (const result of [
        await Snapshot.restore(before, [config, added, path.join(tmp.path, "run"), path.join(tmp.path, "a.txt")]),
        await Snapshot.revert([{ hash: before, files: [config, added, path.join(tmp.path, "run")] }]),
      ]) {
        expect(result.status).toBe("partial")
        expect(result.skipped.toSorted()).toEqual(["config.yaml", "data/added.txt", "run"])
        expect(result.removed).toEqual([])
      }
      expect(await Bun.file(config).text()).toBe("a: 2")
      expect(await Bun.file(added).text()).toBe("added")
      expect(await Bun.file(hidden).text()).toBe("hidden")
      expect(await Bun.file(path.join(tmp.path, "a.txt")).text()).toBe(tmp.extra.aContent)
    },
  })
})

test("undo points work in a project with a large file list", async () => {
  // On Bun 1.3, which releases use, a `$` call with an output of this size
  // hangs after a few tries, and then holds the lock for every later one.
  await using tmp = await bootstrap()
  const folder = path.join(tmp.path, "a-long-folder-name-that-makes-the-list-of-files-grow".repeat(3))
  const files = Array.from({ length: 4000 }, (_, i) => path.join(folder, `file-${i}.txt`))
  await fs.mkdir(folder)
  await Promise.all(files.map((file, i) => fs.writeFile(file, `${i}`)))
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const before = await Snapshot.track()
      expect(before).toBeTruthy()
      for (let i = 0; i < 100; i++) expect(await Snapshot.track()).toBe(before)
      await Promise.all(files.map((file) => fs.unlink(file)))
      const patch = await Snapshot.patch(before!)
      expect(patch.files.length).toBe(files.length)
      expect((await Snapshot.diff(before!)).length).toBeGreaterThan(500_000)
      const listed = patch.files.slice(0, 20)
      await Snapshot.revert([{ hash: before!, files: listed }])
      expect(await fs.readFile(listed[0]!, "utf8")).toMatch(/^\d+$/)
    },
  })
}, 60_000)
