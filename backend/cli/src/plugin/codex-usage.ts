/** The ChatGPT/Codex subscription usage that every Codex response reports in
 * `x-codex-*` headers. */
export namespace CodexUsage {
  export type Window = { name: "primary" | "secondary"; usedPercent: number; windowMinutes: number; resetAt: number }
  export type Info = {
    plan?: string
    windows: Window[]
    credits: { has: boolean; unlimited: boolean; balance: number }
  }

  const number = (value: string | null) => {
    if (value === null || value.trim() === "") return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  const flag = (value: string | null) => value?.trim().toLowerCase() === "true"

  /** Undefined when the response carries no usage headers. Windows with no
   * length or no reset time are omitted; `resetAt` is in epoch milliseconds. */
  export function parse(headers: Headers): Info | undefined {
    let seen = false
    for (const name of headers.keys())
      if (name.startsWith("x-codex-")) {
        seen = true
        break
      }
    if (!seen) return undefined
    const windows: Window[] = []
    for (const name of ["primary", "secondary"] as const) {
      const windowMinutes = number(headers.get(`x-codex-${name}-window-minutes`))
      const resetAt = number(headers.get(`x-codex-${name}-reset-at`))
      if (!windowMinutes || resetAt === undefined || resetAt <= 0) continue
      windows.push({
        name,
        usedPercent: number(headers.get(`x-codex-${name}-used-percent`)) ?? 0,
        windowMinutes,
        resetAt: resetAt * 1000,
      })
    }
    const plan = headers.get("x-codex-plan-type")?.trim()
    return {
      ...(plan ? { plan } : {}),
      windows,
      credits: {
        has: flag(headers.get("x-codex-credits-has-credits")),
        unlimited: flag(headers.get("x-codex-credits-unlimited")),
        balance: number(headers.get("x-codex-credits-balance")) ?? 0,
      },
    }
  }
}
