import { $ as shell } from "bun"
import { HostPrograms } from "./host-programs"

/** Commands that Bun's shell runs itself. Not `cat` and `cp`: it starts those as programs. */
const BUILTINS = new Set(
  "basename cd dirname echo exit export false ls mkdir mv pwd rm seq touch true which yes".split(" "),
)

/**
 * Bun's `$`, with the program found the way {@link HostPrograms} allows.
 *
 * Bun 1.3 looks for a program on the PATH this process started with, whatever
 * `process.env` or `.env()` say since. That PATH can begin with the project's
 * `.venv/bin`. So the first word of the command becomes a full path here. Any
 * other program in the same command needs `HostPrograms.which` from its caller.
 */
export const $: typeof shell = new Proxy(shell, {
  apply(target, self, [strings, ...values]: [TemplateStringsArray, ...unknown[]]) {
    const run = (parts: TemplateStringsArray, ...rest: unknown[]) => Reflect.apply(target, self, [parts, ...rest])
    const [, before, name, after] = strings.raw[0]!.match(/^(\s*)([\w.-]+)(?=\s|$)([^]*)$/) ?? []
    // Windows has no sandbox to leave, and its program names carry extensions.
    if (!name || BUILTINS.has(name) || process.platform === "win32") return run(strings, ...values)
    // A program that is missing fails as it did before: "command not found", exit code 1.
    const file = HostPrograms.which(name) ?? `/nonexistent/${name}`
    const raw = [before!, after!, ...strings.raw.slice(1)]
    return run(Object.assign([...raw], { raw }), file, ...values)
  },
})
