import { randomUUID } from "node:crypto"
import z from "zod"
import { Instance } from "@/project/instance"
import { ProjectTrust } from "@/project/trust"
import { GitHubApp } from "@/project/github-app"
import { GitHubPublish } from "@/project/github-publish"
import { CredentialLifecycle } from "@/credentials/lifecycle"
import { AuthoritySignal } from "@/project/authority-signal"
import { Storage } from "@/storage/storage"
import { Session } from "./index"

export namespace GitHubPublication {
  const sha = z.string().regex(/^[a-f0-9]{40}$/)
  const Target = z.object({
    projectID: z.string(),
    sessionID: z.string(),
    directory: z.string(),
    grantID: z.string(),
    repository: z.string(),
    repositoryID: z.number().int(),
    branch: z.string(),
    before: sha.nullable(),
    commit: sha,
    author: z.string(),
    bot: z.string(),
    appID: z.string(),
    installationID: z.string(),
  })
  export const Review = Target.extend({ id: z.string().uuid(), expires: z.number() }).meta({ ref: "GitHubPushReview" })
  export const Receipt = Target.extend({ id: z.string().uuid(), published: z.number(), url: z.string().url() }).meta({
    ref: "GitHubPushReceipt",
  })
  const Awaiting = Target.extend({ id: z.string().uuid(), accepted: z.number() })
  export const History = z
    .object({ receipts: Receipt.array(), awaiting: Awaiting.array() })
    .meta({ ref: "GitHubPushHistory" })
  export const Confirm = z.object({ id: z.string().uuid(), commit: sha }).strict()
  type Review = z.infer<typeof Review>
  type Receipt = z.infer<typeof Receipt>
  type Record = {
    awaiting?: z.infer<typeof Awaiting>[]
    revision?: string
    pending?: Review
    busy?: string
    receipts: Receipt[]
  }
  const key = (id: string) => ["github_publication", Instance.project.id, id]
  const read = (id: string) =>
    Storage.read<Record>(key(id)).catch((e: unknown) => {
      if (Storage.NotFoundError.isInstance(e)) return { receipts: [] } as Record
      throw e
    })
  const deadline = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000)
  async function target(sessionID: string, permission: "read" | "write", signal: AbortSignal) {
    const session = await Session.get(sessionID)
    if (session.time.archived || session.parentID || session.projectID !== Instance.project.id)
      throw new Error("Open an active task in this project before publishing a commit.")
    await ProjectTrust.require(Instance.project, "repository")
    const local = await GitHubPublish.local(sessionID, signal)
    const installation = await GitHubApp.installation(local.repository, permission, signal)
    const before = await GitHubPublish.remote(local.repository, local.branch, installation.token, signal)
    await GitHubPublish.fastForward(sessionID, local.directory, before, local.commit, signal)
    return {
      value: Target.parse({ sessionID, projectID: session.projectID, ...local, ...installation.identity, before }),
      token: installation.token,
      revision: installation.revision,
    }
  }

  export async function history(sessionID: string) {
    await Session.get(sessionID)
    const record = await read(sessionID)
    return { receipts: record.receipts, awaiting: record.awaiting ?? [] }
  }
  export async function review(sessionID: string, abort?: AbortSignal) {
    return Session.whilePresent(sessionID, async () => {
      const { value, revision } = await target(sessionID, "read", deadline(abort))
      const next = { ...value, id: randomUUID(), expires: Date.now() + 15 * 60_000 }
      await Storage.upsert<Record>(key(sessionID), (prior) => {
        if (prior?.busy && (prior.pending?.expires ?? 0) > Date.now())
          throw new Error("A publish request is already in progress.")
        return { receipts: prior?.receipts ?? [], awaiting: prior?.awaiting, pending: next, revision }
      })
      return next
    })
  }
  async function verify(accepted: z.infer<typeof Awaiting>, signal: AbortSignal, token?: string) {
    const access =
      token ??
      (await GitHubApp.installation(accepted.repository, "read", signal).then((app) => {
        if (
          app.identity.appID !== accepted.appID ||
          app.identity.installationID !== accepted.installationID ||
          app.identity.repositoryID !== accepted.repositoryID
        )
          throw new Error(
            "Reconnect the GitHub App installation that published this revision to verify the destination.",
          )
        return app.token
      }))
    if (!access) throw new Error("GitHub did not grant access to verify the destination.")
    const tip = await GitHubPublish.remote(accepted.repository, accepted.branch, access, signal)
    if (tip !== accepted.commit)
      throw new Error(
        "GitHub accepted the push. Verify the destination again when the branch points to the reviewed revision.",
      )
    const receipt = Receipt.parse({
      ...accepted,
      published: accepted.accepted,
      url: "https://github.com/" + accepted.repository + "/commit/" + accepted.commit,
    })
    await Storage.update<Record>(key(accepted.sessionID), (draft) => {
      draft.receipts.push(receipt)
      draft.awaiting = draft.awaiting?.filter((item) => item.id !== accepted.id)
    })
    return receipt
  }
  export async function publish(sessionID: string, input: z.infer<typeof Confirm>, abort?: AbortSignal) {
    return Session.whilePresent(sessionID, async () => {
      const record = await read(sessionID)
      const done = record.receipts.find((receipt) => receipt.id === input.id && receipt.commit === input.commit)
      if (done) return done
      const signal = deadline(abort)
      const accepted = record.awaiting?.find((item) => item.id === input.id && item.commit === input.commit)
      if (accepted) return verify(accepted, signal)
      const review = record.pending
      if (
        !review ||
        review.id !== input.id ||
        review.commit !== input.commit ||
        review.expires <= Date.now() ||
        record.busy
      )
        throw new Error("This approval is unavailable. Review the exact revision again.")
      const expected = Target.parse(review)
      await Storage.update<Record>(key(sessionID), (draft) => {
        if (draft.pending?.id !== review.id || draft.busy)
          throw new Error("This approval was already used or replaced.")
        draft.busy = review.id
      })
      try {
        const current = await target(sessionID, "write", signal)
        if (current.revision !== record.revision || JSON.stringify(current.value) !== JSON.stringify(expected))
          throw new Error("The commit, destination, folder grant, or App changed. Review the push again.")
        await GitHubPublish.send(expected, current.token, signal, async (dispatch) =>
          CredentialLifecycle.serialized(() =>
            AuthoritySignal.exclusive(async () => {
              if ((await GitHubApp.credentialRevision()) !== current.revision)
                throw new Error("The GitHub App connection changed. Review the push again.")
              await ProjectTrust.require(Instance.project, "repository")
              const local = await GitHubPublish.local(sessionID, signal)
              if (
                local.grantID !== expected.grantID ||
                local.directory !== expected.directory ||
                local.commit !== expected.commit ||
                local.repository !== expected.repository ||
                local.branch !== expected.branch ||
                review.expires <= Date.now()
              )
                throw new Error("The reviewed folder or revision changed before publication.")
              return await dispatch()
            }),
          ),
        )
        // Persist the positive Git protocol acknowledgement before the independent ref lookup.
        // A lost HTTP response on that lookup can be retried without issuing another push.
        const accepted = Awaiting.parse({ ...expected, id: review.id, accepted: Date.now() })
        await Storage.update<Record>(key(sessionID), (draft) => {
          ;(draft.awaiting ??= []).push(accepted)
          delete draft.pending
          delete draft.busy
        })
        return await verify(accepted, signal, current.token)
      } catch (error) {
        await Storage.update<Record>(key(sessionID), (draft) => {
          if (draft.busy === review.id) {
            delete draft.pending
            delete draft.busy
          }
        })
        throw error
      }
    })
  }
}
