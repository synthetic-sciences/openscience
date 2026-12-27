import { randomUUID } from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { Global } from "@/global"
import { HostPrograms } from "@/process/host-programs"
import { Log } from "@/util/log"
import { Egress } from "./egress"
import { EgressRules } from "./egress-rules"
import * as Shim from "./egress-shim"

const log = Log.create({ service: "sandbox.egress" })

/**
 * The one proxy of this process, and how a sandbox gets to it. It starts with
 * the first command that needs it. It asks for the rules at each connection, so
 * a change of the list applies to commands that already run.
 */
export namespace EgressRuntime {
  export type Route =
    /** Linux: a private folder with the socket and the helper, to mount. */
    | { kind: "socket"; folder: string }
    /** macOS: a local port. */
    | { kind: "port"; port: number; secret: string }

  export const SOCKET = "proxy.sock"
  export const HELPER = "shim.js"

  type Identity = Pick<fs.Stats, "dev" | "ino">
  const state: { running?: { route: Route; identity?: Identity; stop: () => void } } = {}

  const options: Egress.Options = {
    check: (host, port) => EgressRules.check(host, port),
    onEvent: (line) => log.info(line),
  }

  /** A folder that commands cannot write in, now or through a folder above it:
   * they could put another one in its place, and the next command would get it. */
  function folder() {
    const name = `egress-${process.pid}-`
    // The system limits the path of a socket to about 100 bytes, and the data folder can be deep.
    const parent = [Global.Path.state, os.tmpdir()].find(
      (value) => Buffer.byteLength(path.join(value, `${name}XXXXXX`, SOCKET)) < 100 && !HostPrograms.writable(value),
    )
    if (!parent) throw new Error("no private folder with a short enough path")
    return fs.mkdtempSync(path.join(parent, name))
  }

  function onSocket() {
    const target = folder()
    const clean = () => fs.rmSync(target, { recursive: true, force: true })
    try {
      fs.writeFileSync(path.join(target, HELPER), Shim.source, { mode: 0o600 })
      const server = Egress.serveProxy({ ...options, socket: path.join(target, SOCKET) })
      server.unref()
      return {
        route: { kind: "socket" as const, folder: target },
        identity: fs.lstatSync(target),
        stop() {
          server.stop(true)
          clean()
        },
      }
    } catch (error) {
      clean()
      throw error
    }
  }

  function onPort() {
    const secret = randomUUID()
    const server = Egress.serveProxy({ ...options, hostname: "127.0.0.1", port: 0, secret })
    server.unref()
    return { route: { kind: "port" as const, port: server.port, secret }, stop: () => server.stop(true) }
  }

  /** Whether the folder is still the one made here, with all that is in it. */
  function intact(running: NonNullable<typeof state.running>) {
    if (running.route.kind !== "socket") return true
    try {
      const now = fs.lstatSync(running.route.folder)
      return (
        now.dev === running.identity?.dev &&
        now.ino === running.identity.ino &&
        [SOCKET, HELPER].every((name) => fs.existsSync(path.join((running.route as { folder: string }).folder, name)))
      )
    } catch {
      return false
    }
  }

  /** The way to the proxy, which is started when it does not run. Throws when it
   * cannot start; the command must then not run. */
  export function route(backend: "bubblewrap" | "seatbelt"): Route {
    if (state.running && !intact(state.running)) {
      log.warn("the proxy's folder is gone; starting a new proxy")
      // Not removed: what is there now is not ours.
      state.running = undefined
    }
    try {
      state.running ??= backend === "bubblewrap" ? onSocket() : onPort()
    } catch (error) {
      throw new Error(
        `OpenScience could not start the proxy that sandboxed commands need to reach the allowed hosts, so the command did not run: ${error instanceof Error ? error.message : error}`,
      )
    }
    return state.running.route
  }

  export function stop() {
    const running = state.running
    state.running = undefined
    if (running && intact(running)) running.stop()
  }

  process.once("exit", stop)
}
