import { createEffect, createMemo, onCleanup } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { createSimpleContext } from "@synsci/ui/context"
import type { PermissionRequest } from "@synsci/sdk/v2/client"
import { Persist, persisted } from "@/utils/persist"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "./global-sync"
import { useParams } from "@solidjs/router"
import { base64Encode } from "@synsci/util/encode"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { playSound, preloadSound, soundSrc } from "@/utils/sound"
import { projectForDirectory, notificationHref, projectScope, resolveProjectRoute } from "@/utils/project-route"

type PermissionRespondFn = (input: {
  sessionID: string
  permissionID: string
  response: "once" | "turn" | "session" | "project" | "always" | "block" | "reject"
  patterns?: string[]
  directory?: string
}) => void

function shouldAutoAccept(perm: PermissionRequest) {
  return perm.permission === "edit"
}

function isNonAllowRule(rule: unknown) {
  if (!rule) return false
  if (typeof rule === "string") return rule !== "allow"
  if (typeof rule !== "object") return false
  if (Array.isArray(rule)) return false

  for (const action of Object.values(rule)) {
    if (action !== "allow") return true
  }

  return false
}

function hasAutoAcceptPermissionConfig(permission: unknown) {
  if (!permission) return false
  if (typeof permission === "string") return permission !== "allow"
  if (typeof permission !== "object") return false
  if (Array.isArray(permission)) return false

  const config = permission as Record<string, unknown>
  if (isNonAllowRule(config.edit)) return true
  if (isNonAllowRule(config.write)) return true

  return false
}

export const { provider: PermissionProvider } = createSimpleContext({
  name: "Permission",
  init: () => {
    const params = useParams()
    const globalSDK = useGlobalSDK()
    const globalSync = useGlobalSync()
    const language = useLanguage()
    const platform = usePlatform()
    const settings = useSettings()

    const permissionsEnabled = createMemo(() => {
      const route = resolveProjectRoute(params.dir, globalSync.data.project)
      if (!route) return false
      const [store] = globalSync.child(route.directory, { projectID: route.projectID })
      return hasAutoAcceptPermissionConfig(store.config.permission)
    })

    const [store, setStore, _, ready] = persisted(
      Persist.global("permission", ["permission.v3"]),
      createStore({
        autoAcceptEdits: {} as Record<string, boolean>,
      }),
    )
    const migration = { complete: false }

    // The old hidden auto-accept toggle could answer edit prompts after a user
    // switched to Ask always. It no longer has a product control, so clear the
    // persisted authority instead of letting stale client state weaken the
    // execution-time mode.
    createEffect(() => {
      if (!ready() || migration.complete) return
      migration.complete = true
      if (Object.keys(store.autoAcceptEdits).length === 0) return
      setStore("autoAcceptEdits", {})
    })

    const MAX_RESPONDED = 1000
    const RESPONDED_TTL_MS = 60 * 60 * 1000
    const responded = new Map<string, number>()

    createEffect(() => {
      if (!settings.sounds.enabled()) return
      preloadSound(soundSrc(settings.sounds.permissions()))
    })

    function pruneResponded(now: number) {
      for (const [id, ts] of responded) {
        if (now - ts < RESPONDED_TTL_MS) break
        responded.delete(id)
      }

      for (const id of responded.keys()) {
        if (responded.size <= MAX_RESPONDED) break
        responded.delete(id)
      }
    }

    const respond: PermissionRespondFn = (input) => {
      globalSDK.client.permission.respond(input).catch(() => {
        responded.delete(input.permissionID)
      })
    }

    function respondOnce(permission: PermissionRequest, directory?: string) {
      const now = Date.now()
      const hit = responded.has(permission.id)
      responded.delete(permission.id)
      responded.set(permission.id, now)
      pruneResponded(now)
      if (hit) return
      respond({
        sessionID: permission.sessionID,
        permissionID: permission.id,
        response: "once",
        directory,
      })
    }

    function acceptKey(sessionID: string, directory?: string) {
      if (!directory) return sessionID
      return `${projectScope(globalSync.data.project, directory)}/${sessionID}`
    }

    function isAutoAccepting(sessionID: string, directory?: string) {
      const key = acceptKey(sessionID, directory)
      const legacy = directory ? `${base64Encode(directory)}/${sessionID}` : undefined
      return store.autoAcceptEdits[key] ?? (legacy ? store.autoAcceptEdits[legacy] : undefined) ?? false
    }

    const unsubscribe = globalSDK.event.listen((e) => {
      const event = e.details
      if (event?.type !== "permission.asked" && event.type !== "question.asked") return

      const question = event.type === "question.asked"
      const request = event.properties
      if (!question && settings.sounds.enabled()) {
        playSound(soundSrc(settings.sounds.permissions()), settings.sounds.volume())
      }

      if (settings.notifications.permissions()) {
        const project = projectForDirectory(globalSync.data.project, e.name)
        const [syncStore] = globalSync.child(e.name, { bootstrap: false })
        const href = notificationHref(project, e.name, request.sessionID, syncStore)
        const title = language.t(question ? "notification.question.title" : "notification.permission.title")
        const preview = () => {
          if (!settings.notifications.previews()) return
          const session = syncStore.session.find((item) => item.id === request.sessionID)
          if (!session?.title || !project) return session?.title
          const projectName = globalSync.data.project.find((item) => item.id === project.id)?.name
          if (!projectName) return session.title
          return language.t(question ? "notification.question.description" : "notification.permission.description", {
            sessionTitle: session.title,
            projectName,
          })
        }
        void platform.notify(title, preview(), href)
      }
    })
    onCleanup(unsubscribe)

    function enable(sessionID: string, directory: string) {
      const key = acceptKey(sessionID, directory)
      setStore(
        produce((draft) => {
          draft.autoAcceptEdits[key] = true
          delete draft.autoAcceptEdits[sessionID]
        }),
      )

      globalSDK.client.permission
        .list({ directory })
        .then((x) => {
          for (const perm of x.data ?? []) {
            if (!perm?.id) continue
            if (perm.sessionID !== sessionID) continue
            if (!shouldAutoAccept(perm)) continue
            respondOnce(perm, directory)
          }
        })
        .catch(() => undefined)
    }

    function disable(sessionID: string, directory?: string) {
      const key = directory ? acceptKey(sessionID, directory) : undefined
      setStore(
        produce((draft) => {
          if (key) delete draft.autoAcceptEdits[key]
          delete draft.autoAcceptEdits[sessionID]
        }),
      )
    }

    return {
      ready,
      respond,
      autoResponds(_permission: PermissionRequest, _directory?: string) {
        return false
      },
      isAutoAccepting,
      toggleAutoAccept(sessionID: string, directory: string) {
        if (isAutoAccepting(sessionID, directory)) {
          disable(sessionID, directory)
          return
        }

        enable(sessionID, directory)
      },
      enableAutoAccept(sessionID: string, directory: string) {
        if (isAutoAccepting(sessionID, directory)) return
        enable(sessionID, directory)
      },
      disableAutoAccept(sessionID: string, directory?: string) {
        disable(sessionID, directory)
      },
      permissionsEnabled,
    }
  },
})
