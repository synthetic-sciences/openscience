/**
 * Variables a person's run created or changed, as short type/shape
 * descriptors (never values). The kernels' inspectors produce the snapshots;
 * this module compares them and formats the R inspector's raw fields.
 */

export type Variables = Record<string, string>
export type VariableChange = { name: string; descriptor: string; previous?: string }

/** At most this many variables per run; the note has its own line cap too. */
const MAX_CHANGES = 20
const MAX_DESCRIPTOR = 80
const NAME = /^[A-Za-z._][A-Za-z0-9._]*$/

/** Created or changed variables (deleted and unchanged ones are left out), by name. */
export function diffVariables(before: Variables, after: Variables): VariableChange[] {
  const changes: VariableChange[] = []
  for (const name of Object.keys(after).sort()) {
    const descriptor = after[name]!
    const previous = Object.hasOwn(before, name) ? before[name] : undefined
    if (previous === descriptor) continue
    changes.push(previous === undefined ? { name, descriptor } : { name, descriptor, previous })
    if (changes.length >= MAX_CHANGES) break
  }
  return changes
}

/** R: class and `dim()` for two or more dimensions, otherwise class and `length()`. */
export function rDescriptor(cls: string, dims: number[], length?: number): string {
  const name = cls === "tbl_df" ? "tibble" : cls
  if (dims.length >= 2) return `${name} ${dims.join("×")}`
  if (length === undefined) return name
  return `${name} len ${length}`
}

/** Parse the R inspector's `VAR\t<name>\t<class>\t<dims,comma>\t<length>` lines. */
export function parseRInspect(text: string): Variables {
  const vars: Variables = {}
  for (const line of text.split("\n")) {
    const fields = line.replace(/\r$/, "").split("\t")
    if (fields.length !== 5 || fields[0] !== "VAR") continue
    const [, name, cls, dims, length] = fields as [string, string, string, string, string]
    if (!NAME.test(name) || !cls) continue
    const parsedDims = dims ? dims.split(",").map(Number) : []
    if (parsedDims.some((d) => !Number.isInteger(d) || d < 0)) continue
    const parsedLength = /^\d+$/.test(length) ? Number(length) : undefined
    vars[name] = rDescriptor(cls, parsedDims, parsedLength).slice(0, MAX_DESCRIPTOR)
  }
  return vars
}

/** A whole R inspector frame body; undefined unless it reports `COMPLETE\t1`. */
export function rInspectReply(body: string): Variables | undefined {
  if (!/^COMPLETE\t1\r?$/m.test(body)) return undefined
  return parseRInspect(body)
}
