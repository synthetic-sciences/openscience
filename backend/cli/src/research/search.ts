import z from "zod"
import path from "node:path"
import { Global } from "@/global"
import { JsonStore } from "@/util/jsonstore"
import { ExaSearch } from "./exa"
import type { ResearchSearchInput } from "@/openscience"
import { FirecrawlSearch } from "./firecrawl"

export namespace ResearchSearch {
  export const Preference = z.enum(["auto", "firecrawl", "exa", "off"])
  const settings = () => path.join(Global.Path.config, "search-provider.json")
  export type Access = {
    preference?: z.infer<typeof Preference>
    key?: string
    exaKey?: string
  }
  export async function preference() {
    const value = await JsonStore.read(settings(), { strict: true })
    // Retired routes must not silently move a search to another paid account.
    if (value.provider === "parallel" || value.provider === "ace") return "off"
    return Preference.default("auto").parse(value.provider)
  }
  export async function choose(provider: z.infer<typeof Preference>) {
    await JsonStore.update(settings(), (data) => ({ ...data, provider: Preference.parse(provider) }))
  }
  export function resolve(access: Access) {
    const preference = access.preference ?? "auto"
    if ((preference === "auto" || preference === "firecrawl") && access.key)
      return { provider: "firecrawl" as const, key: access.key }
    if ((preference === "auto" || preference === "exa") && access.exaKey)
      return { provider: "exa" as const, key: access.exaKey }
  }

  export async function search(
    input: ResearchSearchInput,
    options: Access & {
      operationID: string
      signal: AbortSignal
      fetch?: typeof globalThis.fetch
      baseURL?: string
      timeoutMs?: number
    },
  ) {
    const route = resolve(options)
    if (!route) return
    const request = { ...options, key: route.key }
    return route.provider === "exa" ? ExaSearch.search(input, request) : FirecrawlSearch.search(input, request)
  }
}
