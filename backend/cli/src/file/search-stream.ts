import fuzzysort from "fuzzysort"
import path from "node:path"

type Candidate = { name: string; score: number; hidden: number; depth: number; folder: number }
type SearchKind = "all" | "directory" | "file"

// An oversized tree stays searchable past the cache cutoff. Rank a bounded
// batch at a time and retain just the best matches across the entire walk.
export async function searchStream(
  files: AsyncIterable<string>,
  options: { query: string; kind: SearchKind; limit: number; signal: AbortSignal },
) {
  const { query, kind, limit, signal } = options
  const capacity = kind === "directory" && query ? limit * 20 : limit
  const preferHidden = query.startsWith(".") || query.includes("/.")
  const compare = (a: Candidate, b: Candidate) => {
    if (query) return b.score - a.score || a.name.localeCompare(b.name)
    if (kind === "directory") return a.hidden - b.hidden || a.name.localeCompare(b.name)
    return a.hidden - b.hidden || a.depth - b.depth || a.folder - b.folder || a.name.localeCompare(b.name)
  }
  const batch = new Set<string>()
  let retained: Candidate[] = []
  let visited = 0
  function flush() {
    const candidates = new Map(retained.map((item) => [item.name, item]))
    for (const name of batch) {
      if (candidates.has(name)) continue
      // Prepared values bypass fuzzysort's global string cache. These paths
      // may never be requested again after this streaming search.
      const score = query ? fuzzysort.single(query, fuzzysort.prepare(name))?.score : 0
      if (score === undefined) continue
      const segments = name.replaceAll("\\", "/").split("/").filter(Boolean)
      candidates.set(name, {
        name,
        score,
        hidden: Number(!preferHidden && segments.some((part) => part.startsWith(".") && part.length > 1)),
        depth: segments.length,
        folder: name.endsWith("/") ? 0 : 1,
      })
    }
    retained = [...candidates.values()].sort(compare).slice(0, capacity)
    batch.clear()
  }
  const first: string[] = []
  for await (const file of files) {
    signal.throwIfAborted()
    if (!query && kind === "file") {
      first.push(file)
      if (first.length >= limit) break
      continue
    }
    if (kind !== "directory") batch.add(file)
    if (kind !== "file") {
      let current = path.dirname(file)
      while (current !== "." && current !== path.dirname(current)) {
        const directory = current + "/"
        if (batch.has(directory)) break
        batch.add(directory)
        current = path.dirname(current)
      }
    }
    if (++visited % 1024 === 0) {
      flush()
      await Bun.sleep(0)
    }
  }
  signal.throwIfAborted()
  if (!query && kind === "file") return first
  flush()
  if (query && kind === "directory" && !preferHidden) retained.sort((a, b) => a.hidden - b.hidden)
  return retained.slice(0, limit).map((item) => item.name)
}
