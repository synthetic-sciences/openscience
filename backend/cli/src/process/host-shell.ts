import { $ as shell } from "bun"
import { HostPrograms } from "./host-programs"

/** Commands that Bun's shell runs itself. Not `cat` and `cp`: it starts those as programs. */
const BUILTINS = new Set(
  "basename cd dirname echo exit export false ls mkdir mv pwd rm seq touch true which yes".split(" "),
)

/** The full path of a program given by name. A program that is missing fails as
 * it did before: "command not found", exit code 1. */
function locate(name: string) {
  if (!name || name.includes("/") || BUILTINS.has(name)) return name
  return HostPrograms.which(name) ?? `/nonexistent/${name}`
}

/** A value that starts the command: a name, a list that starts with one, or raw text. */
function first(value: unknown): unknown {
  if (typeof value === "string") return locate(value)
  if (Array.isArray(value)) return [first(value[0]), ...value.slice(1)]
  if (value && typeof value === "object" && "raw" in value && typeof value.raw === "string")
    return {
      raw: value.raw.replace(/^(\s*)([\w.+-]+)(?=\s|$)/, (_, space, name) => space + shell.escape(locate(name))),
    }
  return value
}

/**
 * Bun's `$`, with the program found the way {@link HostPrograms} allows.
 *
 * Bun 1.3 looks for a program on the PATH this process started with, whatever
 * `process.env` or `.env()` say since. That PATH can begin with the project's
 * `.venv/bin`. So the first word of the command becomes a full path here. Any
 * other program in the same command needs `HostPrograms.which` from its caller,
 * and so does a name joined from parts or one that follows `NAME=value`.
 */
export const $: typeof shell = new Proxy(shell, {
  apply(target, self, [strings, ...values]: [TemplateStringsArray, ...unknown[]]) {
    const run = (parts: TemplateStringsArray, ...rest: unknown[]) => Reflect.apply(target, self, [parts, ...rest])
    // Windows has no sandbox to leave, and its program names carry extensions.
    // But a program that gets our own stdin waits there for as long as this
    // process reads from it, as `openscience run --stdin-messages` does.
    if (process.platform === "win32") {
      if (strings.raw.some((part) => part.includes("<"))) return run(strings, ...values)
      const raw = [...strings.raw.slice(0, -1), `${strings.raw.at(-1)} < /dev/null`]
      return run(Object.assign([...raw], { raw }), ...values)
    }
    const [start, next] = strings.raw
    if (!start!.trim() && values.length && !/^\S/.test(next!)) return run(strings, first(values[0]), ...values.slice(1))
    const [, before, name, after] =
      start!.match(values.length ? /^(\s*)([\w.+-]+)(\s[^]*)$/ : /^(\s*)([\w.+-]+)(|\s[^]*)$/) ?? []
    if (!name || BUILTINS.has(name)) return run(strings, ...values)
    const raw = [before!, after!, ...strings.raw.slice(1)]
    return run(Object.assign([...raw], { raw }), locate(name), ...values)
  },
})
