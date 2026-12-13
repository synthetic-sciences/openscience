import type { SystemPrompt } from "../session/system"

/**
 * Model families: the one place that says how this version of OpenScience
 * calls a model, by family rather than by exact name, so a new version of a
 * known family (gpt-6.3-astra, claude-fable-5.3) works without a release.
 *
 * Rules that differ between versions of one family are functions of the id;
 * an id the family does not name explicitly gets the family's newest
 * behaviour. The first family whose `match` accepts a lower-cased id wins, in
 * the precedence today's rules had.
 */
export namespace ModelFamily {
  export type Sampling = { temperature?: number; topP?: number; topK?: number }

  /** ChatGPT sign-in (Codex) settings for one model. */
  export type Codex = {
    efforts?: string[]
    defaultEffort: string
    /** The subscription's default context window, when it differs from the catalog's. */
    contextDefault?: number
    /** Whether the subscription offers the priority ("fast") tier. */
    fast: boolean
  }

  export type Info = {
    key: string
    match: (id: string) => boolean
    header: (id: string) => SystemPrompt.Family
    sampling?: (id: string) => Sampling
    codex?: (id: string) => Codex | undefined
  }

  const LOW_TO_HIGH = ["low", "medium", "high"]
  const TO_MAX = [...LOW_TO_HIGH, "xhigh", "max"]

  /** `gpt-5-6-sol` and `gpt-5.6-sol` are one model: older catalogs spelt version dots as dashes. */
  export function dotted(id: string) {
    return id.toLowerCase().replace(/(\d)-(?=\d)/g, "$1.")
  }

  const gptHeader = (id: string): SystemPrompt.Family =>
    id.includes("gpt-6") || id.includes("astra") ? "gpt-astra" : id.includes("codex") ? "codex" : "gpt"
  const gpt = (id: string) => id.includes("gpt")

  export const TABLE: readonly Info[] = [
    // The o-series and GPT-4 generation keep the plain GPT header.
    { key: "gpt-legacy", match: (id) => /gpt-4|o1|o3/.test(id), header: () => "gpt" },
    {
      key: "gpt-astra",
      match: (id) => gpt(id) && id.includes("astra"),
      header: gptHeader,
      codex: (id) =>
        dotted(id) === "gpt-6-astra"
          ? { efforts: TO_MAX, defaultEffort: "medium", contextDefault: 272_000, fast: false }
          : { efforts: TO_MAX, defaultEffort: "low", contextDefault: 272_000, fast: true },
    },
    {
      key: "gpt-sol",
      match: (id) => gpt(id) && /-sol\b/.test(id),
      header: gptHeader,
      codex: (id) => {
        const v = dotted(id)
        if (v === "gpt-6-sol") return { efforts: TO_MAX, defaultEffort: "medium", contextDefault: 272_000, fast: true }
        if (v === "gpt-6.1-sol" || v === "gpt-5.6-sol") return { efforts: TO_MAX, defaultEffort: "medium", fast: true }
        return { efforts: TO_MAX, defaultEffort: "low", contextDefault: 500_000, fast: true }
      },
    },
    {
      key: "gpt-terra",
      match: (id) => gpt(id) && /-terra\b/.test(id),
      header: gptHeader,
      codex: (id) =>
        dotted(id) === "gpt-6.1-terra"
          ? { efforts: TO_MAX, defaultEffort: "low", contextDefault: 500_000, fast: true }
          : { efforts: TO_MAX, defaultEffort: "medium", fast: true },
    },
    {
      key: "gpt-luna",
      match: (id) => gpt(id) && /-luna\b/.test(id),
      header: gptHeader,
      codex: (id) => ({
        efforts: TO_MAX,
        defaultEffort: "medium",
        ...(id === "gpt-6-luna" ? { contextDefault: 272_000 } : {}),
        fast: true,
      }),
    },
    { key: "gpt-codex", match: (id) => gpt(id) && id.includes("codex"), header: gptHeader },
    {
      key: "gpt",
      match: gpt,
      header: gptHeader,
      codex: (id) => {
        const v = dotted(id)
        if (/^gpt-5\.(?:5|4)(?:-mini)?$/.test(v))
          return { efforts: [...LOW_TO_HIGH, "xhigh"], defaultEffort: "medium", fast: v === "gpt-5.5" }
        if (v === "gpt-5.6") return { defaultEffort: "medium", fast: true }
        return undefined
      },
    },
    {
      key: "gemini",
      match: (id) => id.includes("gemini"),
      header: (id) => (id.includes("gemini-") ? "gemini" : "default"),
      sampling: () => ({ temperature: 1.0, topP: 0.95, topK: 64 }),
    },
    { key: "claude", match: (id) => id.includes("claude"), header: () => "anthropic", sampling: () => ({}) },
    {
      key: "qwen",
      match: (id) => id.includes("qwen"),
      header: () => "default",
      sampling: () => ({ temperature: 0.55, topP: 1 }),
    },
    {
      key: "glm",
      match: (id) => id.includes("glm"),
      header: () => "default",
      sampling: (id) => (id.includes("glm-4.6") || id.includes("glm-4.7") ? { temperature: 1.0 } : {}),
    },
    {
      key: "minimax",
      match: (id) => id.includes("minimax"),
      header: () => "default",
      sampling: (id) =>
        id.includes("minimax-m2") ? { temperature: 1.0, topP: 0.95, topK: id.includes("m2.1") ? 40 : 20 } : {},
    },
    {
      key: "kimi",
      match: (id) => id.includes("kimi"),
      header: () => "default",
      sampling: (id) => {
        if (!id.includes("kimi-k2")) return {}
        // kimi-k2-thinking, kimi-k2.5 and kimi-k2p5 think; plain kimi-k2 does not.
        const thinking = id.includes("thinking") || id.includes("k2.") || id.includes("k2p")
        return {
          temperature: thinking ? 1.0 : 0.6,
          ...(id.includes("kimi-k2.5") || id.includes("kimi-k2p5") ? { topP: 0.95 } : {}),
        }
      },
    },
    { key: "grok", match: (id) => id.includes("grok"), header: () => "default" },
    { key: "deepseek", match: (id) => id.includes("deepseek"), header: () => "default" },
    { key: "mistral", match: (id) => id.includes("mistral"), header: () => "default" },
  ]

  export function of(id: string): Info | undefined {
    const lower = id.toLowerCase()
    return TABLE.find((family) => family.match(lower))
  }

  export function known(id: string): boolean {
    return of(id) !== undefined
  }

  export function header(id: string): SystemPrompt.Family {
    return of(id)?.header(id.toLowerCase()) ?? "default"
  }

  export function sampling(id: string): Sampling {
    return of(id)?.sampling?.(id.toLowerCase()) ?? {}
  }

  export function codex(id: string): Codex | undefined {
    return of(id)?.codex?.(id.toLowerCase())
  }
}
