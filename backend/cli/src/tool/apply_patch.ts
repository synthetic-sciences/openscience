import z from "zod"
import { NotebookSeen } from "@/science/notebook/seen"
import { NotebookBackstop } from "@/science/notebook/backstop"
import { NotebookSaves } from "@/science/notebook/saves"
import { PayloadIntegrity } from "./payload-integrity"
import * as path from "path"
import * as fs from "fs/promises"
import crypto from "node:crypto"
import { constants as FS } from "node:fs"
import { Tool } from "./tool"
import { Bus } from "../bus"
import { FileWatcher } from "../file/watcher"
import { Instance } from "../project/instance"
import { Patch } from "../patch"
import { createTwoFilesPatch, diffLines } from "diff"
import { assertExternalDirectory, sessionToolDirectory, type AuthorizedPath } from "./external-directory"
import { trimDiff } from "./edit"
import { LSP } from "../lsp"
import { Filesystem } from "../util/filesystem"
import DESCRIPTION from "./apply_patch.txt"
import { ToolRetryGuard } from "@/session/tool-retry-guard"
import { File } from "../file"
import { FileTrash } from "../file/trash"
import { Global } from "../global"
import { Lock } from "@/util/lock"
import { SessionFilesystem } from "@/session/filesystem"
import { AuthoritySignal } from "@/project/authority-signal"
import { SafeDirectoryIO } from "../file/safe-directory-io"
import { SafeFileIO } from "../file/safe-io"
import { RunPaths } from "../sandbox/run-paths"
import { FileIdentity } from "../file/identity"
import { Log } from "../util/log"

const atomicExchange = process.platform === "darwin" || process.platform === "linux"

const PatchParams = z.object({
  patchText: z.string().describe("The full patch text that describes all changes to be made"),
})

type ApprovedFile = {
  bytes: Buffer
  content: string
  dev: FileIdentity.Value
  ino: FileIdentity.Value
  mode: number
}

type FileChange = {
  filePath: string
  oldContent: string
  newContent: string
  type: "add" | "update" | "delete" | "move"
  movePath?: string
  diff: string
  additions: number
  deletions: number
  approved?: ApprovedFile
  authorization?: SessionFilesystem.Authorization
  access?: AuthorizedPath
  targetAccess?: AuthorizedPath
}

async function revalidate(change: FileChange, target = false) {
  const expected = target ? (change.movePath ?? change.filePath) : change.filePath
  const access = target ? (change.targetAccess ?? change.access) : change.access
  const current = (await access?.revalidate()) ?? expected
  if (current !== expected) throw new Error(`File authority changed before editing ${expected}`)
}

async function readApprovedFile(filepath: string): Promise<ApprovedFile> {
  // With path rules, a folder above the file must not have become a link to a
  // hidden one; the plain open below looks only at the file itself.
  if (RunPaths.active()) {
    const file = await SafeFileIO.read(filepath)
    return { bytes: file.bytes, content: file.bytes.toString("utf8"), dev: file.dev, ino: file.ino, mode: file.mode }
  }
  const requested = await FileIdentity.lstat(filepath)
  if (requested.isSymbolicLink()) throw new Error(`Refusing to edit a symbolic link: ${filepath}`)
  const handle = await fs.open(filepath, FS.O_RDONLY | FS.O_NOFOLLOW)
  try {
    const stat = await FileIdentity.stat(handle)
    if (!stat.isFile()) throw new Error(`Only regular files can be edited: ${filepath}`)
    const bytes = await handle.readFile()
    return {
      bytes,
      content: bytes.toString("utf8"),
      dev: stat.dev,
      ino: stat.ino,
      mode: stat.mode & 0o777,
    }
  } finally {
    await handle.close()
  }
}

async function assertAbsent(filepath: string) {
  const exists = await fs.lstat(filepath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false
      throw error
    },
  )
  if (exists) throw new Error(`Refusing to overwrite an existing file: ${filepath}`)
}

function patchFailureSnapshot(
  filePath: string,
  content: string,
  chunks: Patch.UpdateFileChunk[],
  failedChunkIndex?: number,
  searchStart?: number,
) {
  const lines = content.split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()

  const candidates = chunks
    .flatMap((chunk) =>
      [chunk.change_context, ...chunk.old_lines].filter((line): line is string => Boolean(line?.trim())),
    )
    .toSorted((left, right) => right.trim().length - left.trim().length)
  const anchor = candidates.reduce((found, candidate) => {
    if (found >= 0) return found
    const exact = lines.findIndex((line) => line === candidate)
    if (exact >= 0) return exact
    return lines.findIndex((line) => line.trim() === candidate.trim())
  }, -1)

  const tokenSet = (value: string) =>
    new Set(
      (value.toLocaleLowerCase().match(/[\p{L}\p{N}_.$/-]+/gu) ?? []).filter(
        (token) => token.length >= 3 || /^\d+$/.test(token),
      ),
    )
  const candidateTokens = candidates.map(tokenSet).filter((tokens) => tokens.size >= 3)
  const fuzzy =
    anchor >= 0
      ? undefined
      : lines.reduce(
          (best, line, index) => {
            const current = tokenSet(line)
            if (current.size < 2) return best
            for (const expected of candidateTokens) {
              const shared = Array.from(expected).filter((token) => current.has(token)).length
              if (shared < 3) continue
              const dice = (2 * shared) / (expected.size + current.size)
              const coverage = shared / Math.min(expected.size, current.size)
              const score = Math.max(dice, coverage * 0.65)
              if (score >= 0.24 && score > best.score) best = { index, score }
            }
            return best
          },
          { index: -1, score: 0 },
        )
  const hinted = searchStart && searchStart > 0 ? Math.min(searchStart, Math.max(lines.length - 1, 0)) : -1
  const located = anchor >= 0 ? anchor : fuzzy && fuzzy.index >= 0 ? fuzzy.index : hinted
  const start = Math.max(0, located >= 0 ? located - 4 : 0)
  const end = Math.min(lines.length, start + 20)
  const preview = lines
    .slice(start, end)
    .map((line, index) => `${start + index + 1}: ${line}`)
    .join("\n")
  const sha256 = crypto.createHash("sha256").update(content).digest("hex")

  return [
    failedChunkIndex === undefined ? undefined : `Failed update hunk: ${failedChunkIndex + 1}`,
    `Re-read ${filePath} before retrying; its current contents do not match the patch context.`,
    `Current SHA-256: ${sha256}`,
    preview ? `Current bounded context (lines ${start + 1}-${end}):\n${preview}` : "The current file is empty.",
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n")
}

async function assertApprovedFile(filepath: string, approved: ApprovedFile) {
  const current = await readApprovedFile(filepath).catch((error) => {
    throw new Error(`Refusing to edit ${filepath}: the file changed after approval: ${error}`)
  })
  if (!FileIdentity.same(current, approved)) {
    throw new Error(`Refusing to edit ${filepath}: the file identity changed after approval`)
  }
  if (!current.bytes.equals(approved.bytes)) {
    throw new Error(`Refusing to edit ${filepath}: the file changed after approval`)
  }
}

/** The original an exchange displaced to the staging name, proven by its
 * bytes: an overlay root copies a lower-layer file up on exchange and
 * renumbers it (the first edit of a file shipped in a container image), so
 * its identity is not evidence either way. Returns the file as it now is, so
 * a later rollback can address it by its current identity. */
async function readDisplacedFile(filepath: string, approved: ApprovedFile) {
  const current = await readApprovedFile(filepath).catch((error) => {
    throw new Error(`Refusing to edit ${filepath}: the displaced original is unreadable: ${error}`)
  })
  if (!current.bytes.equals(approved.bytes)) {
    throw new Error(`Refusing to edit ${filepath}: the displaced original changed after approval`)
  }
  return current
}

async function stageFile(target: string, content: string, mode: number) {
  // With path rules, both steps go through a handle on the checked folder.
  if (RunPaths.active()) {
    const staged = path.join(path.dirname(target), `.openscience-edit-${crypto.randomUUID()}.tmp`)
    await SafeDirectoryIO.write(staged, content, { mode })
    return staged
  }
  await fs.mkdir(path.dirname(target), { recursive: true })
  const canonical = await Filesystem.canonical(target)
  if (!canonical || canonical !== target) throw new Error(`Edit destination became ambiguous: ${target}`)
  const staged = path.join(path.dirname(target), `.openscience-edit-${crypto.randomUUID()}.tmp`)
  await fs.writeFile(staged, content, { encoding: "utf8", flag: "wx", mode })
  return staged
}

async function installExclusive(staged: string, target: string) {
  if (RunPaths.active()) {
    await assertAbsent(target)
    await SafeDirectoryIO.moveNoReplace(staged, target, await SafeDirectoryIO.inspect(staged))
    return
  }
  try {
    // link() is an atomic no-replace install on the target filesystem.
    await fs.link(staged, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Refusing to overwrite an existing file: ${target}`)
    }
    throw error
  }
}

type PreparedChange = {
  change: FileChange
  target?: string
  staged?: string
  stagedApproved?: ApprovedFile
  /** The original as it sits at the staging name after the exchange; its
   * identity may differ from `change.approved` on an overlay root. */
  displaced?: ApprovedFile
  backup?: string
  sourceMoved: boolean
  installed: boolean
  exchanged?: boolean
  removed?: FileTrash.Record
}

async function prepareChange(change: FileChange): Promise<PreparedChange> {
  if (change.type === "delete") return { change, sourceMoved: false, installed: false }
  const target = change.movePath ?? change.filePath
  const mode = change.approved?.mode ?? 0o644
  const staged = await stageFile(target, change.newContent, mode)
  try {
    return {
      change,
      target,
      staged,
      stagedApproved: await readApprovedFile(staged),
      ...(change.type === "update"
        ? { backup: path.join(path.dirname(change.filePath), `.openscience-approved-${crypto.randomUUID()}.bak`) }
        : {}),
      sourceMoved: false,
      installed: false,
    }
  } catch (error) {
    await fs.rm(staged, { force: true })
    throw error
  }
}

async function removeInstalled(item: PreparedChange) {
  if (!item.installed || !item.target || !item.stagedApproved) return
  await assertApprovedFile(item.target, item.stagedApproved)
  await fs.unlink(item.target)
  item.installed = false
}

async function exchangeUpdate(item: PreparedChange, rollback = false) {
  const target = item.change.filePath
  const staged = item.staged!
  // A rollback swaps back what the exchange left at each name: the original
  // by the identity it has now, not the one it had before the exchange.
  const original = item.displaced ?? item.change.approved!
  const before = rollback ? item.stagedApproved! : item.change.approved!
  const after = rollback ? original : item.stagedApproved!
  await SafeDirectoryIO.swapEntries(
    target,
    staged,
    { dev: before.dev, ino: before.ino, type: "file" },
    { dev: after.dev, ino: after.ino, type: "file" },
    {
      afterVerify: async (left, right) => {
        await assertApprovedFile(left, before)
        await assertApprovedFile(right, after)
      },
      afterMutation: async (left, right) => {
        await assertApprovedFile(left, after)
        // The displaced side is verified by content: see readDisplacedFile.
        const moved = await readDisplacedFile(right, before)
        if (!rollback) item.displaced = moved
      },
      beforeRollback: (left) => assertApprovedFile(left, after),
    },
  )
  item.exchanged = !rollback
  item.installed = !rollback
}

async function cleanupStage(item: PreparedChange) {
  if (!item.staged || !item.stagedApproved) return
  // A failed exchange rollback can retain an unexpected/original entry at the
  // staging name. Never delete it merely because its name belongs to us.
  // After a successful exchange the staging name holds the original as the
  // exchange left it (its identity may have changed on an overlay root).
  const approved = item.exchanged ? (item.displaced ?? item.change.approved!) : item.stagedApproved
  try {
    await assertApprovedFile(item.staged, approved)
    await fs.unlink(item.staged)
  } catch {
    if (!(await Bun.file(item.staged).exists())) return
    // After a rollback the staging name may hold the user's own inode, and it
    // stays where a recovery can find it. After a successful exchange it
    // holds the content the edit replaced; when its identity does not verify
    // even so, that copy is moved to recovery rather than left beside the
    // target, where a grader that scans the directory would read it as the
    // agent's work: a proof directory once failed a banned-token check on the
    // old stub's `sorry` in one of these.
    if (!item.exchanged) {
      Log.Default.warn("Patch staging file retained for recovery", { path: item.staged })
      return
    }
    const recovery = path.join(Global.Path.data, "file-trash", "edit-staging")
    const kept = path.join(recovery, `${Date.now()}-${path.basename(item.staged)}`)
    try {
      await fs.mkdir(recovery, { recursive: true, mode: 0o700 })
      await fs.copyFile(item.staged, kept)
      await fs.unlink(item.staged)
      Log.Default.warn("Patch staging file moved to recovery", { from: item.staged, to: kept })
    } catch (error) {
      Log.Default.warn("Patch staging file retained for recovery", { path: item.staged, error })
    }
  }
}

/**
 * Move an approved source into recoverable trash for a move/delete. A move or
 * delete of a project-internal path uses the same edit authority that `update`
 * relies on (external-directory returns no per-path authorization for project
 * paths), so a session that may overwrite the file in place may also trash it.
 * External granted paths keep their bound authorization. A denial is rewritten
 * into an actionable tool error naming the operation, path, missing authority
 * and recovery — the raw `SessionFilesystemDeniedError` shows the model only a
 * class name.
 */
async function trashChange(change: FileChange, ctx: Tool.Context): Promise<FileTrash.Record> {
  const operation = change.type === "move" ? "move" : "delete"
  const relative = path.relative(Instance.worktree, change.filePath)
  return FileTrash.trash({
    projectID: Instance.project.id,
    sessionID: ctx.sessionID,
    path: change.filePath,
    authorization: change.authorization,
    authorizationOwnership: "borrowed",
    projectInternal: change.authorization === undefined,
    expectedContent: change.approved!.bytes,
  }).catch((error) => {
    if (!SessionFilesystem.DeniedError.isInstance(error)) throw error
    throw new Error(
      `apply_patch cannot ${operation} ${relative}: this session has no write authorization covering ${path.dirname(change.filePath)}. ` +
        `No files were changed. Grant write access to that folder, or keep the ${operation} inside the project or this session's workspace, then retry.`,
      { cause: error },
    )
  })
}

async function applyTransaction(changes: FileChange[], ctx: Tool.Context) {
  const prepared: PreparedChange[] = []
  try {
    for (const change of changes) {
      if (change.type === "delete") {
        prepared.push(await prepareChange(change))
        continue
      }
      prepared.push(
        await AuthoritySignal.exclusive(async () => {
          await revalidate(change, change.type === "move")
          return prepareChange(change)
        }),
      )
    }
  } catch (error) {
    await Promise.all(prepared.map((item) => (item.staged ? fs.rm(item.staged, { force: true }) : undefined)))
    throw error
  }

  const started: PreparedChange[] = []
  try {
    for (const item of prepared) {
      const change = item.change
      started.push(item)
      switch (change.type) {
        case "add":
          await AuthoritySignal.exclusive(async () => {
            await revalidate(change)
            await installExclusive(item.staged!, change.filePath)
          })
          item.installed = true
          break
        case "update":
          if (!change.approved || !item.backup) throw new Error(`Missing approved file snapshot for ${change.filePath}`)
          await AuthoritySignal.exclusive(async () => {
            await revalidate(change)
            if (atomicExchange) {
              await exchangeUpdate(item)
              return
            }
            await fs.rename(change.filePath, item.backup!)
            item.sourceMoved = true
            await assertApprovedFile(item.backup!, change.approved!)
            await installExclusive(item.staged!, change.filePath)
          })
          item.installed = true
          break
        case "move":
          if (!change.approved || !change.movePath) {
            throw new Error(`Missing approved move state for ${change.filePath}`)
          }
          item.removed = await trashChange(change, ctx)
          await AuthoritySignal.exclusive(async () => {
            await revalidate(change, true)
            await installExclusive(item.staged!, change.movePath!)
          })
          item.installed = true
          break
        case "delete":
          if (!change.approved) throw new Error(`Missing approved file snapshot for ${change.filePath}`)
          item.removed = await trashChange(change, ctx)
          break
      }
    }

    await Promise.all(
      prepared.map(async (item) => {
        // Cleanup is post-commit housekeeping. A transient unlink failure must
        // not convert a fully committed transaction into an unsafe rollback.
        if (item.backup) await fs.rm(item.backup, { force: true }).catch(() => undefined)
        await cleanupStage(item)
      }),
    )
    return prepared.flatMap((item) => (item.removed ? [item.removed] : []))
  } catch (error) {
    const rollbackErrors: unknown[] = []
    for (const item of started.toReversed()) {
      try {
        if (item.exchanged) {
          await exchangeUpdate(item, true)
          continue
        }
        await removeInstalled(item)
        if (item.removed) await FileTrash.rollback(item.removed)
        if (item.sourceMoved && item.backup) {
          await installExclusive(item.backup, item.change.filePath)
          await fs.unlink(item.backup)
          item.sourceMoved = false
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
    }
    if (rollbackErrors.length) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        "Multi-file patch failed and one or more rollback steps need manual recovery",
      )
    }
    throw error
  } finally {
    await Promise.all(prepared.map(cleanupStage))
  }
}

export const ApplyPatchTool = Tool.define("apply_patch", {
  description: DESCRIPTION,
  parameters: PatchParams,
  async execute(params, ctx) {
    if (!params.patchText) {
      throw new Error("patchText is required")
    }
    await ToolRetryGuard.assertApplyPatch(ctx, params.patchText)

    // Parse the patch to get hunks
    let hunks: Patch.Hunk[]
    try {
      const parseResult = Patch.parsePatch(params.patchText)
      hunks = parseResult.hunks
    } catch (error) {
      throw new Error(`apply_patch verification failed: ${error}`)
    }

    if (hunks.length === 0) {
      const normalized = params.patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
      if (normalized === "*** Begin Patch\n*** End Patch") {
        throw new Error("patch rejected: empty patch")
      }
      throw new Error("apply_patch verification failed: no hunks found")
    }

    // Validate file paths and check permissions
    const fileChanges: FileChange[] = []
    const accesses: AuthorizedPath[] = []
    using _accesses = {
      [Symbol.dispose]() {
        for (const access of accesses.toReversed()) access.dispose()
      },
    }
    const authorize = async (target: string) => {
      const access = await assertExternalDirectory(ctx, target, { access: "write" })
      if (access) accesses.push(access)
      return access
    }

    let totalDiff = ""

    const directory = await sessionToolDirectory(ctx)
    for (let index = 0; index < hunks.length; index++) {
      const hunk = hunks[index]
      const requested = path.resolve(directory, hunk.path)
      const access = await authorize(requested)
      const filePath = access?.path ?? requested

      switch (hunk.type) {
        case "add": {
          await assertAbsent(filePath)
          const oldContent = ""
          const newContent =
            hunk.contents.length === 0 || hunk.contents.endsWith("\n") ? hunk.contents : `${hunk.contents}\n`
          const diff = trimDiff(createTwoFilesPatch(filePath, filePath, oldContent, newContent))

          let additions = 0
          let deletions = 0
          for (const change of diffLines(oldContent, newContent)) {
            if (change.added) additions += change.count || 0
            if (change.removed) deletions += change.count || 0
          }

          fileChanges.push({
            filePath,
            oldContent,
            newContent,
            type: "add",
            diff,
            additions,
            deletions,
            authorization: access?.authorization,
            access,
          })

          totalDiff += diff + "\n"
          break
        }

        case "update": {
          const approved = await readApprovedFile(filePath).catch((error) => {
            throw new Error(`apply_patch verification failed: Failed to read file to update: ${filePath}: ${error}`)
          })
          const oldContent = approved.content
          let newContent = oldContent

          // Apply the update chunks to get new content
          try {
            const fileUpdate = Patch.deriveNewContentsFromChunks(filePath, hunk.chunks, oldContent)
            newContent = fileUpdate.content
          } catch (error) {
            const mismatch = error instanceof Patch.UpdateChunkMismatch ? error : undefined
            throw new Error(
              `apply_patch verification failed: ${error}\n${patchFailureSnapshot(
                filePath,
                oldContent,
                mismatch ? [mismatch.chunk] : hunk.chunks,
                mismatch?.chunkIndex,
                mismatch?.searchStart,
              )}`,
            )
          }

          const diff = trimDiff(createTwoFilesPatch(filePath, filePath, oldContent, newContent))

          let additions = 0
          let deletions = 0
          for (const change of diffLines(oldContent, newContent)) {
            if (change.added) additions += change.count || 0
            if (change.removed) deletions += change.count || 0
          }

          const requestedMove = hunk.move_path ? path.resolve(directory, hunk.move_path) : undefined
          const targetAccess = requestedMove ? await authorize(requestedMove) : undefined
          const movePath = targetAccess?.path ?? requestedMove
          if (movePath) {
            if (movePath === filePath) throw new Error(`apply_patch verification failed: move destination is unchanged`)
            await assertAbsent(movePath)
          }

          fileChanges.push({
            filePath,
            oldContent,
            newContent,
            type: hunk.move_path ? "move" : "update",
            movePath,
            diff,
            additions,
            deletions,
            approved,
            authorization: access?.authorization,
            access,
            targetAccess,
          })

          totalDiff += diff + "\n"
          break
        }

        case "delete": {
          const next = hunks[index + 1]
          const replacement =
            next?.type === "add" && path.resolve(directory, next.path) === requested ? next : undefined
          if (replacement && !atomicExchange) {
            throw new Error(
              "Delete+Add of the same path requires atomic file exchange on this platform. Use one Update File section with the complete old and new contents instead; no files were changed.",
            )
          }
          const approved = await readApprovedFile(filePath).catch((error) => {
            throw new Error(`apply_patch verification failed: ${error}`)
          })
          const contentToDelete = approved.content
          const newContent = replacement
            ? replacement.contents.endsWith("\n") || replacement.contents.length === 0
              ? replacement.contents
              : `${replacement.contents}\n`
            : ""
          const deleteDiff = trimDiff(createTwoFilesPatch(filePath, filePath, contentToDelete, newContent))

          const changes = diffLines(contentToDelete, newContent)
          const additions = changes.reduce((total, change) => total + (change.added ? (change.count ?? 0) : 0), 0)
          const deletions = changes.reduce((total, change) => total + (change.removed ? (change.count ?? 0) : 0), 0)

          fileChanges.push({
            filePath,
            oldContent: contentToDelete,
            newContent,
            type: replacement ? "update" : "delete",
            diff: deleteDiff,
            additions,
            deletions,
            approved,
            authorization: access?.authorization,
            access,
          })

          totalDiff += deleteDiff + "\n"
          if (replacement) index++
          break
        }
      }
    }

    for (const change of fileChanges) {
      PayloadIntegrity.assert({ content: change.newContent, before: change.oldContent, messages: ctx.messages })
    }

    // Permission describes the proposed edit. The result is captured separately
    // after synchronous File.Edited subscribers (including formatters) finish.
    const files = fileChanges.map((change) => ({
      filePath: change.filePath,
      relativePath: path.relative(Instance.worktree, change.movePath ?? change.filePath),
      type: change.type,
      diff: change.diff,
      before: change.oldContent,
      after: change.newContent,
      additions: change.additions,
      deletions: change.deletions,
      movePath: change.movePath,
    }))

    // Check permissions if needed
    const relativePaths = fileChanges.map((c) => path.relative(Instance.worktree, c.filePath))
    await ctx.ask({
      permission: "edit",
      patterns: relativePaths,
      always: ["*"],
      metadata: {
        filepath: relativePaths.join(", "),
        diff: totalDiff,
        files,
      },
    })

    // Approval is bound to exact source bytes+inode and to absent add/move
    // destinations. Serialize the full preflight + commit and roll every
    // completed file back if a later commit step fails.
    using _transaction = await Lock.write(`apply-patch:${Instance.project.id}`)
    for (const change of fileChanges) {
      if (change.approved) await assertApprovedFile(change.filePath, change.approved)
      if (change.type === "add") await assertAbsent(change.filePath)
      if (change.type === "move" && change.movePath) await assertAbsent(change.movePath)
    }

    let backstop = ""
    for (const change of fileChanges) {
      if (change.type === "update" || change.type === "move")
        backstop += await NotebookBackstop.warn(ctx.sessionID, change.filePath, change.oldContent).catch(() => "")
    }
    for (const change of fileChanges) {
      if (change.type === "delete") continue
      await NotebookSaves.expect(change.movePath ?? change.filePath, change.newContent)
    }
    const trash = await applyTransaction(fileChanges, ctx)
    const updates: Array<{ file: string; event: "add" | "change" | "unlink" }> = []
    for (const change of fileChanges) {
      const edited = change.type === "delete" ? undefined : (change.movePath ?? change.filePath)
      switch (change.type) {
        case "add":
          updates.push({ file: change.filePath, event: "add" })
          break

        case "update":
          updates.push({ file: change.filePath, event: "change" })
          break

        case "move":
          if (change.movePath) {
            updates.push({ file: change.filePath, event: "unlink" })
            updates.push({ file: change.movePath, event: "add" })
          }
          break

        case "delete":
          updates.push({ file: change.filePath, event: "unlink" })
          break
      }

      if (edited) {
        await Bus.publish(File.Event.Edited, {
          file: edited,
          actor: "agent",
          sessionID: ctx.sessionID,
        })
      }
    }

    // Publish file change events
    for (const update of updates) {
      await Bus.publish(FileWatcher.Event.Updated, update)
    }

    // Notify LSP of file changes and collect diagnostics
    for (const change of fileChanges) {
      if (change.type === "delete") continue
      const target = change.movePath ?? change.filePath
      await LSP.touchFile(target, true)
    }
    const diagnostics = await LSP.diagnostics()

    const savedFiles = []
    for (const [index, change] of fileChanges.entries()) {
      if (change.type === "delete") {
        savedFiles.push({
          ...files[index],
          beforeHash: crypto.createHash("sha256").update(change.oldContent).digest("hex"),
          afterHash: undefined,
          formatted: false,
        })
        continue
      }
      const saved = await AuthoritySignal.exclusive(async () => {
        await revalidate(change, change.type === "move")
        const snapshot = await SafeFileIO.read(change.movePath ?? change.filePath)
        return { ...snapshot, content: snapshot.bytes.toString("utf8") }
      })
      await NotebookSeen.observe(ctx.sessionID, change.movePath ?? change.filePath, saved.content).catch(() => {})
      const changes = diffLines(change.oldContent, saved.content)
      savedFiles.push({
        ...files[index],
        after: saved.content,
        diff: trimDiff(
          createTwoFilesPatch(change.filePath, change.movePath ?? change.filePath, change.oldContent, saved.content),
        ),
        additions: changes.reduce((total, item) => total + (item.added ? (item.count ?? 0) : 0), 0),
        deletions: changes.reduce((total, item) => total + (item.removed ? (item.count ?? 0) : 0), 0),
        beforeHash:
          change.type === "add" ? undefined : crypto.createHash("sha256").update(change.oldContent).digest("hex"),
        afterHash: crypto.createHash("sha256").update(saved.bytes).digest("hex"),
        formatted: saved.content !== change.newContent,
      })
    }

    // Generate output summary
    const summaryLines = fileChanges.map((change) => {
      if (change.type === "add") {
        return `A ${path.relative(Instance.worktree, change.filePath)}`
      }
      if (change.type === "delete") {
        return `D ${path.relative(Instance.worktree, change.filePath)}`
      }
      const target = change.movePath ?? change.filePath
      return `M ${path.relative(Instance.worktree, target)}`
    })
    let output = `Success. Updated the following files:\n${summaryLines.join("\n")}${backstop}`
    const formatting: Record<string, string> = {}
    for (const [index, file] of savedFiles.entries()) {
      if (!file.formatted) continue
      const formattingDiff = trimDiff(
        createTwoFilesPatch(file.filePath, file.filePath, fileChanges[index].newContent, file.after),
      )
      formatting[file.relativePath] = formattingDiff
      // The model needs to know which regions no longer read as it wrote them,
      // not the formatter's whole rewrite: a 12 KB diff per edit was most of a
      // long session's context. The full diff stays on the part for the UI.
      const ranges = [...formattingDiff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)].map((match) => {
        const start = Number(match[1])
        const count = match[2] === undefined ? 1 : Number(match[2])
        return count > 1 ? `${start}-${start + count - 1}` : `${start}`
      })
      const shown = ranges.slice(0, 8).join(", ") + (ranges.length > 8 ? `, and ${ranges.length - 8} more` : "")
      output += `\n\nSaved contents changed after the edit (for example, by a formatter): ${file.relativePath}\nCurrent SHA-256: ${file.afterHash}\n`
      output +=
        formattingDiff.length <= 1_500
          ? formattingDiff
          : `Formatting changed lines ${shown || "throughout"}; re-read those regions before patching them again.`
    }
    if (trash.length) {
      output += `\n\nRecoverable for 30 days: ${trash.map((record) => record.id).join(", ")}`
    }

    // Report LSP errors for changed files
    const MAX_DIAGNOSTICS_PER_FILE = 20
    for (const change of fileChanges) {
      if (change.type === "delete") continue
      const target = change.movePath ?? change.filePath
      const normalized = Filesystem.normalizePath(target)
      const issues = diagnostics[normalized] ?? []
      const errors = issues.filter((item) => item.severity === 1)
      if (errors.length > 0) {
        const limited = errors.slice(0, MAX_DIAGNOSTICS_PER_FILE)
        const suffix =
          errors.length > MAX_DIAGNOSTICS_PER_FILE ? `\n... and ${errors.length - MAX_DIAGNOSTICS_PER_FILE} more` : ""
        output += `\n\nLSP errors detected in ${path.relative(Instance.worktree, target)}, please fix:\n<diagnostics file="${target}">\n${limited.map(LSP.Diagnostic.pretty).join("\n")}${suffix}\n</diagnostics>`
      }
    }

    return {
      title: output,
      metadata: {
        diff: savedFiles.map((file) => file.diff + "\n").join(""),
        files: savedFiles,
        diagnostics,
        trash,
        ...(Object.keys(formatting).length ? { formatting } : {}),
      },
      output,
    }
  },
})
