import z from "zod"

export function datetime(options: { offset?: boolean } = {}): z.ZodString {
  // Billing imports and stored records already accept ISO timestamps at minute precision.
  const seconds = z.regexes.datetime(options)
  const minutes = z.regexes.datetime({ ...options, precision: -1 })
  return z
    .string()
    .regex(new RegExp(`${seconds.source}|${minutes.source}`))
    .meta({ format: "date-time" })
}
