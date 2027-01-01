import path from "node:path"
import { fileURLToPath } from "node:url"

/** Whether this process is Bun running the source, rather than a compiled binary. A
 * version-named copy (`bun-1.3.14`) counts: taken for a compiled binary, it would start
 * every helper process without its entry file. */
export function isSourceRuntime(execPath: string = process.execPath) {
  return /^bun(-v?\d[\w.-]*)?$/.test(
    path
      .basename(execPath)
      .toLowerCase()
      .replace(/\.exe$/, ""),
  )
}

/** What comes before a hidden argument when OpenScience starts itself. From
 * source, Bun would otherwise load the bunfig.toml and .env of the project. */
export function selfArgs(): string[] {
  if (!isSourceRuntime()) return []
  const source = (file: string) => fileURLToPath(new URL(file, import.meta.url))
  return [`--config=${source("../../bunfig.toml")}`, "--no-env-file", source("../bootstrap.ts")]
}
