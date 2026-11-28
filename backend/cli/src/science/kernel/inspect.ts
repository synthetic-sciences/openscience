import type { ChildProcess } from "child_process"

/**
 * One read-only inspect exchange with a stdin REPL worker: write a single
 * request line carrying a fresh id, then wait for the frame between `start`
 * and `end` that echoes that id. Resolves the frame body, or undefined on
 * timeout or process exit; never rejects.
 *
 * The caller holds the kernel queue slot. On timeout the slot is released while
 * the worker may still be answering: a late frame is ignored by later runs
 * (they only parse their RESULT markers) and by later inspects (wrong id).
 */
export function inspectFrame(input: {
  proc: ChildProcess
  request: string
  start: string
  end: string
  timeoutMs: number
}): Promise<string | undefined> {
  const { proc, start, end } = input
  const id = crypto.randomUUID()
  return new Promise((resolve) => {
    let buffer = ""
    const finish = (value: string | undefined) => {
      clearTimeout(timer)
      proc.stdout?.off("data", onData)
      proc.off("exit", onExit)
      resolve(value)
    }
    const onData = (d: Buffer) => {
      buffer += d.toString()
      if (process.platform === "win32") buffer = buffer.replaceAll("\r\n", "\n")
      for (;;) {
        const s = buffer.indexOf(start)
        if (s === -1) return
        const e = buffer.indexOf(end, s + start.length)
        if (e === -1) return
        const body = buffer.slice(s + start.length, e)
        buffer = buffer.slice(e + end.length)
        if (body.includes(id)) return finish(body)
      }
    }
    const onExit = () => finish(undefined)
    const timer = setTimeout(() => finish(undefined), input.timeoutMs)
    proc.stdout?.on("data", onData)
    proc.once("exit", onExit)
    proc.stdin?.write(`${input.request} ${id}\n`)
  })
}
