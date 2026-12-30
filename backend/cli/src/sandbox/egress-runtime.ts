import { randomUUID } from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { Global } from "@/global"
import { HostPrograms } from "@/process/host-programs"
import { Log } from "@/util/log"
import type { SandboxBackend } from "./backend"
import { Egress } from "./egress"
import { EgressRules } from "./egress-rules"
import * as Shim from "./egress-shim"
import { RunPaths } from "./run-paths"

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
    /** macOS and Windows: a local port. */
    | { kind: "port"; port: number; secret: string }

  const { SOCKET, HELPER } = Shim

  /** `print`: which folder and files the route was made with. */
  export interface Running {
    route: Route
    print?: string
    stop: () => void
  }
  const state: { running?: Running; left: Running[] } = { left: [] }

  /** Fails when one of them is missing. */
  const print = (folder: string) =>
    [folder, path.join(folder, SOCKET), path.join(folder, HELPER)]
      .map((file) => fs.lstatSync(file))
      .map((stat) => `${stat.dev}:${stat.ino}`)
      .join(" ")

  const options: Egress.Options = {
    check: (host, port) => EgressRules.check(host, port, RunPaths.hosts()),
    onEvent: (line) => log.info(line),
  }

  /** A folder that commands cannot write in, now or through a folder above it:
   * they could put another one in its place, and the next command would get it. */
  function folder() {
    const name = `egress-${process.pid}-`
    // The system limits the path of a socket to about 100 bytes, and both the data folder and TMPDIR can be deep.
    const parent = [Global.Path.state, os.tmpdir(), "/tmp"].find(
      (value) => Buffer.byteLength(path.join(value, `${name}XXXXXX`, SOCKET)) < 100 && !HostPrograms.writable(value),
    )
    if (!parent) throw new Error("no private folder with a short enough path")
    return fs.mkdtempSync(path.join(parent, name))
  }

  function onSocket(options: Egress.Options): Running {
    const target = folder()
    const clean = () => fs.rmSync(target, { recursive: true, force: true })
    try {
      fs.writeFileSync(path.join(target, HELPER), Shim.source, { mode: 0o600 })
      const server = Egress.serveProxy({ ...options, socket: path.join(target, SOCKET) })
      server.unref()
      return {
        route: { kind: "socket" as const, folder: target },
        print: print(target),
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

  function onPort(options: Egress.Options): Running {
    const secret = randomUUID()
    const server = Egress.serveProxy({ ...options, hostname: "127.0.0.1", port: 0, secret })
    server.unref()
    return { route: { kind: "port" as const, port: server.port, secret }, stop: () => server.stop(true) }
  }

  /** A proxy of its own, with its own rule. Only the self-test needs one. */
  export function open(backend: Exclude<SandboxBackend, "none">, rule: Egress.Options) {
    return backend === "bubblewrap" ? onSocket(rule) : onPort(rule)
  }

  /** Whether the folder and what is in it are still those made here. */
  function intact(running: Running) {
    if (running.route.kind !== "socket") return true
    try {
      return print(running.route.folder) === running.print
    } catch {
      return false
    }
  }

  /** Commands get access to more folders while OpenScience runs, for example
   * when a project is opened, so this is asked again for each command. */
  const reachable = (route: Route) => route.kind === "socket" && HostPrograms.writable(path.dirname(route.folder))

  /** The way to the proxy, which is started when it does not run. Throws when it
   * cannot start; the command must then not run. */
  export function route(backend: Exclude<SandboxBackend, "none">): Route {
    if (state.running && (!intact(state.running) || reachable(state.running.route))) {
      log.warn("the proxy's folder was changed, or commands can write there; starting a new proxy")
      // Not stopped: commands that already run may use it.
      state.left.push(state.running)
      state.running = undefined
    }
    try {
      state.running ??= open(backend, options)
    } catch (error) {
      throw new Error(
        `OpenScience could not start the proxy that sandboxed commands need to reach the allowed hosts, so the command did not run: ${error instanceof Error ? error.message : error}`,
      )
    }
    return state.running.route
  }

  export function stop() {
    const all = [...state.left.splice(0), ...(state.running ? [state.running] : [])]
    state.running = undefined
    // What is in a changed folder may not be ours to remove.
    for (const running of all.filter(intact)) running.stop()
  }

  process.once("exit", stop)
}
