import path from "node:path"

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
