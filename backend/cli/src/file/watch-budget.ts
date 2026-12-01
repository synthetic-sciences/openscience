import { opendir } from "node:fs/promises"
import path from "node:path"

// Parcel's inotify backend materializes the entire tree before subscribing,
// including files. Stop before invoking it on a tree that cannot fit.
export async function inspectWatchRoot(
  root: string,
  options: { directories: number; entries: number; signal: AbortSignal; ignore: (relative: string) => boolean },
): Promise<"ready" | "directories" | "entries" | "deadline"> {
  const queue = [root]
  let entries = 0
  for (let i = 0; i < queue.length; i++) {
    if (options.signal.aborted) return "deadline"
    const dir = await opendir(queue[i]!)
    for await (const entry of dir) {
      if (options.signal.aborted) return "deadline"
      if (++entries > options.entries) return "entries"
      if (!entry.isDirectory()) continue
      const child = path.join(queue[i]!, entry.name)
      if (options.ignore(path.relative(root, child))) continue
      if (queue.length >= options.directories) return "directories"
      queue.push(child)
    }
  }
  return "ready"
}
