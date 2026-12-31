import type { OpenScienceClient } from "@synsci/sdk/v2/client"
import { directoryHeader } from "@/utils/openscience-fetch"

/** Remove a folder from the catalog. A saved folder can be in the person's
 * config, in the config of the open project, or in both, and the list does not
 * say which: remove it from the first, then from the second if it is still there. */
export async function removeSkillFolder(client: OpenScienceClient, path: string, saved: boolean, project: boolean) {
  const remove = client.settings.skills
  if (!saved) return remove.removeRoot({ path })
  const left = await remove.removeRoot({ path, persist: "global" }).then(
    (result) => result.data?.roots.some((root) => root.path === path) ?? false,
    (error) => {
      if (project) return true
      throw error
    },
  )
  if (project && left) await remove.removeRoot({ path, persist: "project" })
}

export async function installFromGit(fetchFn: typeof fetch, baseUrl: string, url: string, directory?: string) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/settings/skills/install`
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(directory ? { "x-openscience-directory": directoryHeader(directory) } : {}),
    },
    body: JSON.stringify({ url }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(text || `Request failed (${res.status})`)
  }
  return res.json() as Promise<{ installed: unknown[]; rejected: unknown[]; warnings: unknown[] }>
}
