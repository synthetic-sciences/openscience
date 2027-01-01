import z from "zod"
import { spawn } from "child_process"
import { mkdirSync } from "node:fs"
import { finished } from "node:stream/promises"
import { StringDecoder } from "node:string_decoder"
import { Tool } from "./tool"
import path from "path"
import { realpath } from "node:fs/promises"
import DESCRIPTION from "./bash.txt"
import { GitGuard } from "@/sandbox/git-guard"
import { Log } from "../util/log"
import { Instance } from "../project/instance"
import { lazy } from "@synsci/util/lazy"
import { Language } from "web-tree-sitter"

import { $ } from "@/process/host-shell"
import { fileURLToPath } from "url"
import { Flag } from "@/flag/flag.ts"
import { Shell } from "@/shell/shell"

import { BashArity } from "@/permission/arity"
import { Truncate } from "./truncation"
import { BashOutput } from "./bash-output"
import { Agent } from "../agent/agent"
import { OpenScience } from "@/openscience"
import { Sandbox } from "@/sandbox/sandbox"
import { NetworkCommands } from "./network-commands"
import { HostPrograms } from "@/process/host-programs"
import { loginHooks } from "@/sandbox/git-hooks"
import { HostCredentials } from "@/credentials/host"
import { SessionFilesystem } from "@/session/filesystem"
import { Filesystem } from "@/util/filesystem"
import { Provenance } from "@/science/provenance/store"
import { ProvenanceEnvelope } from "@/science/provenance/envelope"
import { ExecutionAuthority } from "@/project/execution"
import { CommandRuntime } from "@/science/command/registry"
import { AuthoritySignal } from "@/project/authority-signal"
import { KernelEnvironmentMutation } from "@/science/kernel/environment-mutation"
import { FileOutputReceipts } from "@/file/output-receipts"
import { RunPaths } from "../sandbox/run-paths"
import { Network } from "../settings/network"
import { SafeDirectoryIO } from "../file/safe-directory-io"

const MAX_METADATA_LENGTH = 30_000
/** How often the live output card is refreshed while a command runs. */
const PREVIEW_INTERVAL = 200
/** Characters of each stream kept for the provenance record (clip() adds the marker). */
const PROVENANCE_HEAD = 2000
// A command the model gave no timeout runs for at most twenty minutes. A
// worker once sat thirty minutes in a Lean process waiting on input that
// would never come, with the rest of an eight-hour budget ahead of it; a
// bounded call returns what the command printed and lets the model decide
// to rerun longer, differently, or as a durable job.
export const DEFAULT_BASH_TIMEOUT_MS = Flag.OPENSCIENCE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS || 20 * 60_000
const DEFAULT_TIMEOUT = DEFAULT_BASH_TIMEOUT_MS

export const log = Log.create({ service: "bash-tool" })

function record(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined
  return input as Record<string, unknown>
}

function label(command: string) {
  const line = command.replace(/\s+/g, " ").trim()
  if (!line) return "Run shell command"
  return `Run ${line}`.slice(0, 80)
}

/** Accept common provider dialects without weakening the command contract. */
export function normalizeBashInput(input: unknown): unknown {
  const direct = typeof input === "string" ? { command: input } : record(input)
  if (!direct) return input
  const nested = record(direct.input) ?? record(direct.arguments) ?? record(direct.parameters)
  const source = nested && !direct.command && !direct.cmd && !direct.script ? { ...direct, ...nested } : direct
  const command = [source.command, source.cmd, source.script].find((value) => typeof value === "string")
  const description = [source.description, source.purpose, source.summary].find(
    (value) => typeof value === "string" && value.trim().length > 0,
  )
  return {
    ...source,
    ...(typeof command === "string" ? { command } : {}),
    ...(typeof command === "string" ? { description: description ?? label(command) } : {}),
    ...(source.workdir === undefined && typeof source.cwd === "string" ? { workdir: source.cwd } : {}),
    ...(source.timeout === undefined && typeof source.timeout_ms === "number" ? { timeout: source.timeout_ms } : {}),
  }
}

const clip = (value: string, max = 2000) => (value.length > max ? `${value.slice(0, max)}\n\n... (truncated)` : value)

/** Record a provenance run node for a completed shell command (mirrors the
 *  kernel registry's provenance helper, but for the shell). Command and
 *  captured streams are redacted before recording. */
async function provenance(input: {
  sessionID: string
  messageID: string
  callID?: string
  command: string
  cwd: string
  exit: number | null
  stdout: string
  stderr: string
  startedAt: number
  completedAt: number
}) {
  const command = OpenScience.redactSecrets(input.command)
  const stdout = clip(OpenScience.redactSecrets(input.stdout))
  const stderr = clip(OpenScience.redactSecrets(input.stderr))
  const ok = input.exit === 0
  const envelope = ProvenanceEnvelope.create({
    kind: "local_compute",
    projectID: Instance.project.id,
    sessionID: input.sessionID,
    runID: `run-${crypto.randomUUID()}`,
    code: command,
    cwd: input.cwd,
    host: {
      platform: process.platform,
      arch: process.arch,
      runtimes: {
        bun: Bun.version,
        node: process.version,
      },
    },
    status: ok ? "succeeded" : "failed",
    outputs: [
      ProvenanceEnvelope.output({
        kind: "stream",
        label: "shell output",
        content: JSON.stringify({ stdout, stderr }),
        createdAt: input.completedAt,
      }),
    ],
    createdAt: input.startedAt,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
  })
  return Provenance.recordOwned(
    {
      projectID: Instance.project.id,
      directory: Instance.directory,
    },
    {
      kind: "run",
      label: command.slice(0, 140),
      tool: "bash",
      sessionID: input.sessionID,
      inputs: { command },
      status: ok ? "ok" : "error",
      provenance: envelope,
      meta: {
        messageID: input.messageID,
        callID: input.callID,
        exit: input.exit,
        cwd: input.cwd,
        stdout,
        stderr,
      },
    } as Parameters<typeof Provenance.record>[0],
  )
}

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

/** Exported for tests. */
export const parser = lazy(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/web-tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const bashLanguage = await Language.load(bashPath)
  const p = new Parser()
  p.setLanguage(bashLanguage)
  return p
})

/** The real path that a new file at `target` would get. Nothing when its folder
 * does not exist, as for text that is not a path. */
async function created(target: string) {
  const folder = await realpath(path.dirname(target)).catch(() => undefined)
  return folder ? path.join(folder, path.basename(target)) : ""
}

/** The Windows name of a path that `realpath` of Git Bash prints, such as /c/Users or
 * /tmp. A path without a drive, such as /dev/null, stays as it is. */
async function windowsPath(printed: string, cwd: string) {
  if (/^\/[a-z]\//.test(printed)) return `${printed[1]!.toUpperCase()}:${printed.slice(2).replace(/\//g, "\\")}`
  if (!printed.startsWith("/")) return printed
  const native = await $`cygpath -w ${printed}`
    .cwd(cwd)
    .quiet()
    .nothrow()
    .text()
    .then((x) => x.trim())
  return /^[A-Za-z]:\\/.test(native) ? native : printed
}

// TODO: we may wanna rename this tool so it works better on other shells
/** Listed hosts that refused a session's command for want of a login: the next one asks. */
const loginHosts = new Set<string>()

export const BashTool = Tool.define("bash", async () => {
  const shell = Shell.forTool()
  log.info("bash tool using shell", { shell })

  return {
    description: DESCRIPTION.replaceAll("${directory}", "the session workspace")
      .replaceAll("${maxLines}", String(Truncate.MAX_LINES))
      .replaceAll("${maxBytes}", String(Truncate.MAX_BYTES)),
    parameters: z.object({
      command: z.string().trim().min(1).describe("The command to execute"),
      timeout: z
        .number()
        .positive()
        .describe(
          "Timeout in milliseconds; default 20 minutes. Give a longer one for a build or run you know takes longer, or use the durable job tool.",
        )
        .optional(),
      workdir: z
        .string()
        .describe("The working directory to run the command in. Defaults to the session workspace.")
        .optional(),
      description: z.string().describe("Clear 5-10 word description of the command's purpose"),
    }),
    normalizeInput: normalizeBashInput,
    formatValidationError(error) {
      const command = error.issues.some((issue) => issue.path[0] === "command")
      if (command) {
        return "Bash did not receive a complete command. No command was run. Retry once with a non-empty `command` field."
      }
      return "Bash received incomplete input. No command was run. Retry once with a command, optional workdir/timeout, and short description."
    },
    async execute(params, ctx) {
      const authority = await ExecutionAuthority.require({
        projectID: Instance.project.id,
        sessionID: ctx.sessionID,
        capability: "shell",
      })
      const writable = authority.writable
      const readable = new Set(authority.readable)
      const workspace = authority.workspace
      const requested = params.workdir || workspace
      const target = path.isAbsolute(requested) ? requested : path.resolve(workspace, requested)
      const found = await Filesystem.canonical(target)
      // A path that cannot be looked up cannot be checked against the rules.
      if (!found && RunPaths.active()) throw new SessionFilesystem.InvalidPathError({ path: path.resolve(target) })
      const cwd = found ?? path.resolve(target)
      // A missing folder is created below, in this process, so it counts as a write.
      SessionFilesystem.assertRunPath(ctx.sessionID, cwd, (await Filesystem.exists(cwd)) ? "read" : "write")
      const contained = (value: string) => writable.some((root) => Filesystem.contains(root, value))
      // `timeout > 0` is what arms the timer below, so a zero passed
      // validation and then removed the only bound on the command while the
      // twenty-minute default never got a chance to apply.
      if (params.timeout !== undefined && !(params.timeout > 0)) {
        throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
      }
      const timeout = params.timeout ?? DEFAULT_TIMEOUT
      const tree = await parser().then((p) => p.parse(params.command))
      if (!tree) {
        throw new Error("Failed to parse command")
      }
      const directories = new Map<string, SessionFilesystem.Access>()
      // A working directory is the folder itself; granting its parent would
      // turn `cd /tmp` into read access to /private on macOS.
      const folders = new Set<string>()
      if (!contained(cwd)) {
        // A read-only folder of this run is a valid place to start; the sandbox
        // stops a write there.
        directories.set(cwd, SessionFilesystem.runGranted(cwd, "read") ? "read" : "write")
        folders.add(cwd)
      }
      const patterns = new Set<string>()
      const always = new Set<string>()
      const parsed: string[][] = []

      for (const node of tree.rootNode.descendantsOfType("command")) {
        if (!node) continue
        const command: string[] = []
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i)
          if (!child) continue
          if (
            child.type !== "command_name" &&
            child.type !== "word" &&
            child.type !== "string" &&
            child.type !== "raw_string" &&
            child.type !== "concatenation"
          ) {
            continue
          }
          command.push(child.text)
        }

        // not an exhaustive list, but covers most common cases
        if (["cd", "rm", "cp", "mv", "mkdir", "touch", "chmod", "chown", "cat"].includes(command[0])) {
          const operands = command
            .slice(1)
            .filter((arg) => !arg.startsWith("-") && !(command[0] === "chmod" && arg.startsWith("+")))
          for (const [index, arg] of operands.entries()) {
            const printed = await $`realpath ${arg}`
              .cwd(cwd)
              .quiet()
              .nothrow()
              .text()
              .then((x) => x.trim())
            // On macOS it prints nothing for a file that the command would create.
            const resolved = printed || (RunPaths.active() ? await created(path.resolve(cwd, arg)) : "")
            log.info("resolved path", { arg, resolved })
            if (resolved) {
              const normalized = process.platform === "win32" ? await windowsPath(resolved, cwd) : resolved
              if (!contained(normalized)) {
                const access =
                  command[0] === "cd" || command[0] === "cat" || (command[0] === "cp" && index < operands.length - 1)
                    ? "read"
                    : "write"
                const current = directories.get(normalized)
                if (!current || access === "write") directories.set(normalized, access)
                if (command[0] === "cd") folders.add(normalized)
              }
            }
          }
        }

        // cd covered by above check
        if (command.length && command[0] !== "cd") {
          patterns.add(command.join(" "))
          always.add(BashArity.prefix(command).join(" ") + "*")
        }
        if (command.length) parsed.push(command)
      }

      // Commands that need the network (a push, a fetch, an upload, a package
      // install) cannot work inside the socket-denying sandbox. Ask the user
      // for the destination once; an approved command then runs with sockets,
      // the same file confinement, and the machine's own publishing
      // credentials. A named git remote resolves to its host from the repo.
      const network = NetworkCommands.detect(parsed)
      const networkHosts = new Set(network?.hosts ?? [])
      // The repository may be the cwd, a `cd` target earlier in the script, or
      // a `git -C` directory; try each until one names the remote.
      const repositories = [
        cwd,
        ...folders,
        ...parsed.flatMap((command) => {
          const index = command.indexOf("-C")
          return command[0] === "git" && index > 0 && command[index + 1] ? [path.resolve(cwd, command[index + 1]!)] : []
        }),
      ]
      // Whether the list of allowed hosts can carry every remote as well.
      let web = true
      for (const remote of network?.remotes ?? []) {
        let found = false
        for (const repository of repositories) {
          const url = await $`git remote get-url ${remote}`
            .cwd(repository)
            .quiet()
            .nothrow()
            .text()
            .then((value) => value.trim())
            .catch(() => "")
          const host = NetworkCommands.hostOf(url)
          if (!host) continue
          networkHosts.add(host)
          found = NetworkCommands.web(url)
          break
        }
        web &&= found
      }
      if (network && networkHosts.size === 0) networkHosts.add("remote")
      // A run with a list of hosts keeps to it: nothing is asked, and nothing
      // more is given. With the setting, a command whose hosts are all listed
      // needs no approval, and gets no logins. Any other one asks.
      const listed =
        RunPaths.hosts() !== undefined ||
        (!!network &&
          web &&
          !network.direct &&
          ![...networkHosts].some((host) => loginHosts.has(`${ctx.sessionID} ${host}`)) &&
          authority.sandbox.enforced &&
          authority.sandbox.network === "allowlist" &&
          (await Network.listed([...networkHosts].flatMap((host) => [host, NetworkCommands.FILES[host] ?? host]))))
      const opened = !!network && !listed
      const logins = NetworkCommands.logins(tree.rootNode)

      for (const [directory, access] of directories) {
        SessionFilesystem.assertRunPath(ctx.sessionID, directory, access)
        const granted =
          access === "write" && authority.sandbox.enabled
            ? await SessionFilesystem.allows({ sessionID: ctx.sessionID, path: directory, access }).catch((error) => {
                if (SessionFilesystem.DeniedError.isInstance(error)) return false
                if (SessionFilesystem.InvalidPathError.isInstance(error)) return false
                throw error
              })
            : true
        if (!granted) {
          throw new Error(
            `External write paths must be connected to this project before a sandboxed shell can use them: ${directory}.`,
          )
        }
        // The person who started the run already answered for its own paths, and
        // a deny rule on this question would win over that answer.
        if (authority.sandbox.enabled && !SessionFilesystem.runGranted(directory, access)) {
          const parent = folders.has(directory) ? directory : path.dirname(directory)
          const glob = path.join(parent, "*")
          await ctx.ask({
            permission: "external_directory",
            patterns: [glob],
            always: [glob],
            metadata: {
              filepath: directory,
              parentDir: parent,
              filesystem: {
                path: parent,
                access,
              },
            },
          })
        }
        if (!authority.sandbox.enabled) {
          await SessionFilesystem.allows({ sessionID: ctx.sessionID, path: directory, access }).catch((error) => {
            if (SessionFilesystem.InvalidPathError.isInstance(error)) return false
            throw error
          })
        }
        const authorized = authority.sandbox.enabled
          ? await SessionFilesystem.authorize({
              sessionID: ctx.sessionID,
              path: directory,
              access,
            })
          : { path: directory }
        readable.add(authorized.path)
      }
      const { existsSync, mkdirSync } = await import("fs")
      // With path rules the folder is made from an open handle: a link that took
      // a parent's place after the check would lead the plain call elsewhere.
      if (!existsSync(cwd)) {
        if (RunPaths.active()) await SafeDirectoryIO.ensureDirectory(cwd)
        else mkdirSync(cwd, { recursive: true })
      }

      // Preserve the exact source at the authorization boundary. Extracted
      // command patterns remain useful for configured deny rules and approval
      // labels, but they intentionally omit redirects, substitutions, and
      // compound syntax. PermissionNext classifies the exact source so those
      // constructs cannot bypass the Ask-risky mode floor. Even a cd-only or
      // syntactically unusual call crosses this boundary and fails closed.
      await ctx.ask({
        permission: "bash",
        patterns: patterns.size > 0 ? Array.from(patterns) : [params.command],
        always: Array.from(always),
        metadata: {
          shell: {
            command: params.command,
          },
        },
      })
      if (network && authority.sandbox.enforced) {
        const hosts = Array.from(networkHosts)
        await ctx.ask({
          permission: "network",
          patterns: hosts,
          always: hosts,
          metadata: {
            // `listed`: nobody is asked, but a rule that denies the host still stops the command.
            network: { host: hosts[0], hosts, commands: network.commands, ...(listed ? { listed } : {}) },
            shell: { command: params.command },
          },
        })
      }

      // Seed the BYOK secret cache so redact() below masks the user's own
      // provider keys (auth.json + shell env), not just synced managed ones.
      await OpenScience.refreshByokSecrets(process.env).catch(() => {})

      // Permission callbacks may durably add the filesystem grant requested
      // above. Capture the post-prompt generation so that legitimate grant is
      // part of this launch while a later concurrent mutation still fails the
      // final check inside the authority lease.
      const prepared = await ExecutionAuthority.require({
        projectID: Instance.project.id,
        sessionID: ctx.sessionID,
        capability: "shell",
      })
      // Starter discovery/provisioning may take minutes on first use and does
      // not execute project code. Resolve it before the global spawn lease;
      // the generation check below still rejects any authority change before
      // the subprocess is created. This keeps independent shell launches from
      // timing out behind environment maintenance.
      const runtime = await KernelEnvironmentMutation.pythonSubprocessRuntime()
      if (runtime.env?.PIP_TARGET) readable.add(runtime.env.PIP_TARGET)

      const outputRoots = (decision: ExecutionAuthority.Decision) =>
        [
          ...new Set([
            decision.workspace,
            ...decision.writable.filter(
              (root) => Filesystem.contains(Instance.directory, root) || Filesystem.contains(Instance.worktree, root),
            ),
          ]),
        ].filter((root) => decision.writable.some((allowed) => Filesystem.contains(allowed, root)))
      const before = await FileOutputReceipts.observe({
        roots: outputRoots(prepared),
        unreadable: OpenScience.kernelSensitivePaths(),
      }).catch(() => undefined)

      const started = Date.now()

      ctx.metadata({
        metadata: {
          output: "",
          description: params.description,
        },
      })

      const redact = (text: string) => {
        try {
          return OpenScience.redactSecrets(text)
        } catch {
          return text
        }
      }

      // Output is bounded end to end: the model's head preview and the
      // provenance heads stay in memory, everything past the preview streams
      // into an owned output file, and the live card is refreshed on a timer
      // rather than once per chunk.
      const outputFile = Truncate.file()
      const clipPreview = (text: string) =>
        text.length > MAX_METADATA_LENGTH ? text.slice(0, MAX_METADATA_LENGTH) + "\n\n..." : text
      let publishTimer: ReturnType<typeof setTimeout> | undefined
      // Annotated to break the publish ↔ capture inference cycle.
      const publish = (): void => {
        publishTimer = undefined
        ctx.metadata({ metadata: { output: clipPreview(capture.current()), description: params.description } })
      }
      const capture: BashOutput.Capture = new BashOutput.Capture({
        redact,
        maxBytes: Truncate.MAX_BYTES,
        maxLines: Truncate.MAX_LINES,
        open: () => {
          mkdirSync(Truncate.DIR, { recursive: true })
          return Bun.file(outputFile).writer()
        },
        onPreview: () => {
          publishTimer ??= setTimeout(publish, PREVIEW_INTERVAL)
        },
      })
      const head = () =>
        new BashOutput.Capture({
          redact,
          maxBytes: PROVENANCE_HEAD,
          maxLines: Truncate.MAX_LINES,
          previewOnly: true,
          open: () => {
            throw new Error("Provenance heads do not write output files")
          },
        })
      const heads = { stdout: head(), stderr: head() }
      let outputError: unknown
      const decoders = { stdout: new StringDecoder("utf-8"), stderr: new StringDecoder("utf-8") }
      const record = (channel: keyof typeof heads, child: ReturnType<typeof spawn>) => (chunk: Buffer) => {
        if (outputError) return
        try {
          const text = decoders[channel].write(chunk)
          heads[channel].write(text)
          capture.write(text)
        } catch (error) {
          outputError = error
          void Shell.killTree(child, { exited: () => exited, detached: process.platform !== "win32" }).catch(
            () => undefined,
          )
        }
      }

      let exited = false
      let aborted = false
      const stopped: { reason?: string } = {}
      const withheld: { login: boolean; hooks?: string } = { login: false }
      const { proc, command, kill, sandbox, completion, drain } = await AuthoritySignal.exclusive(async () => {
        const current = await ExecutionAuthority.require({
          projectID: Instance.project.id,
          sessionID: ctx.sessionID,
          capability: "shell",
        })
        if (ExecutionAuthority.narrowed(prepared, current)) {
          throw new Error("Execution authority changed while the shell command was being prepared; retry it")
        }
        // A command that gets a login finds its programs only where no command
        // can put one. Without such a git, gh or hf it runs, but gets no login.
        const fixed = HostPrograms.fixedPath(process.env.PATH, runtime.env?.PATH)
        const login =
          opened &&
          !logins.other &&
          logins.programs.length > 0 &&
          logins.programs.every((name) => {
            const file = path.isAbsolute(name) ? name : name === path.basename(name) && Bun.which(name, { PATH: fixed })
            return !!file && HostPrograms.trusted(file)
          })
        withheld.login = opened && !login && logins.programs.length > 0
        // Build the wrapper only after the final authority check, while trust
        // and filesystem mutations are excluded through durable registration.
        const sandbox = Sandbox.plan({
          command: Shell.pipefail(shell, params.command),
          shell,
          cwd,
          workspace: current.writable,
          readable: [...readable],
          unreadable: OpenScience.kernelSensitivePaths(),
          runtime: {
            python: runtime.binary ?? Bun.which("python3") ?? Bun.which("python") ?? undefined,
            path: login ? fixed : runtime.env?.PATH,
          },
          options: current.sandbox,
          escalateNetwork: opened,
          agent: true,
        })
        // Publishing credentials travel only with an approved network command,
        // added after the generic sanitizer so nothing else can smuggle them.
        const credentialEnv: Record<string, string> = {}
        if (login) {
          const tokens = (await HostCredentials.discover()).filter((item) => logins.services.has(item.service))
          // git and gh use SSH too, for a remote with an SSH address; hf does not.
          const ssh = logins.services.has("ssh") || logins.services.has("github")
          const published = await HostCredentials.publishEnv(sandbox.temporary, tokens, ssh).catch(() => ({}))
          const hooks = await loginHooks(cwd, published)
          withheld.hooks = hooks.skipped
          Object.assign(credentialEnv, hooks.env, {
            PATH: fixed,
            // `hf` is a Python program. It and gh also read packages, settings and
            // compiled files from folders that commands can write in; not here.
            PYTHONPATH: "",
            PYTHONSAFEPATH: "1",
          })
          if (sandbox.sandboxed && sandbox.temporary)
            for (const name of Object.keys(Sandbox.cacheEnvironment(sandbox.temporary)))
              credentialEnv[name] = path.join(sandbox.temporary, "login", name.toLowerCase())
        }
        return OpenScience.withSubprocessEnv(process.env, async (env, overlay) => {
          const home = current.scratch ?? current.workspace
          const cache = sandbox.sandboxed ? Sandbox.cacheEnvironment(home) : {}
          if (sandbox.sandboxed) await Sandbox.ignoreCache(home)
          let child: ReturnType<typeof spawn>
          const wrapped = await CommandRuntime.wrap({
            file: sandbox.file,
            args: sandbox.args ?? [],
            shell: sandbox.sandboxed ? false : sandbox.useShell,
          })
          try {
            child = spawn(wrapped.file, wrapped.args, {
              shell: wrapped.spawnShell,
              cwd,
              // Re-sanitize at the final process boundary too: runtime/cache
              // overlays must never restore a managed token or re-pair a
              // user's key with the Ace managed proxy after subprocessEnv ran.
              env: {
                ...KernelEnvironmentMutation.subprocessEnv(runtime, {
                  ...env,
                  ...cache,
                  ...(sandbox.sandboxed ? GitGuard.messages(env) : {}),
                }),
                ...credentialEnv,
              },
              stdio: ["ignore", "pipe", "pipe"],
              detached: process.platform !== "win32",
            })
            child.stdout?.on("data", record("stdout", child))
            child.stderr?.on("data", record("stderr", child))
          } catch (error) {
            Sandbox.cleanup(sandbox)
            throw error
          }
          const drain = Promise.all(
            [child.stdout, child.stderr].flatMap((stream) => (stream ? [finished(stream).catch(() => undefined)] : [])),
          )
          const completion = new Promise<void>((resolve, reject) => {
            child.once("exit", () => {
              exited = true
              resolve()
            })
            child.once("error", (error) => {
              exited = true
              reject(error)
            })
          })
          const stop = () => Shell.killTree(child, { exited: () => exited, detached: process.platform !== "win32" })
          try {
            const registered = await CommandRuntime.start(
              {
                projectID: Instance.project.id,
                sessionID: ctx.sessionID,
                messageID: ctx.messageID,
                ...(ctx.callID ? { callID: ctx.callID } : {}),
                description: params.description,
                command: params.command,
              },
              child,
              async (reason) => {
                aborted = true
                stopped.reason = reason
                await stop()
              },
              // The runtime and cache overlays above never restore a synced
              // key that `env` lacked, so the snapshot's overlay is the one
              // this child can carry.
              { authorityGeneration: current.generation, windowsRelease: wrapped.release, overlay },
            )
            const kill = async () => {
              await CommandRuntime.stop(registered.id, registered.projectID, registered.sessionID)
            }
            return { proc: child, command: registered, kill, sandbox, completion, drain }
          } catch (error) {
            await stop()
            Sandbox.cleanup(sandbox)
            throw error
          }
        })
      })

      let timedOut = false

      if (ctx.abort.aborted) {
        aborted = true
        await kill()
      }

      const abortHandler = () => {
        aborted = true
        void kill()
      }

      ctx.abort.addEventListener("abort", abortHandler, { once: true })

      const timeoutTimer =
        timeout > 0
          ? setTimeout(() => {
              timedOut = true
              void kill()
            }, timeout + 100)
          : undefined

      const summary = await Promise.all([completion, drain])
        .finally(() => {
          if (timeoutTimer) clearTimeout(timeoutTimer)
          ctx.abort.removeEventListener("abort", abortHandler)
          CommandRuntime.finish(command.id)
          Sandbox.cleanup(sandbox)
          if (publishTimer) clearTimeout(publishTimer)
          publishTimer = undefined
        })
        .finally(() => {
          // Both streams have ended (or the spawn failed): settle the capture
          // even when the command itself is reported as an error.
          for (const channel of ["stdout", "stderr"] as const) {
            const rest = decoders[channel].end()
            if (rest) {
              capture.write(rest)
              heads[channel].write(rest)
            }
          }
          return Promise.all([capture.end(), heads.stdout.end(), heads.stderr.end()]).finally(() => {
            if (publishTimer) clearTimeout(publishTimer)
            publishTimer = undefined
          })
        })
        .then(() => {
          if (outputError) throw outputError
          return capture.end()
        })

      const completed = Date.now()
      const files = before
        ? await ExecutionAuthority.require({
            projectID: Instance.project.id,
            sessionID: ctx.sessionID,
            capability: "shell",
          })
            .then((decision) =>
              FileOutputReceipts.finish(before, {
                roots: outputRoots(decision),
                unreadable: OpenScience.kernelSensitivePaths(),
              }),
            )
            .catch(() => ({
              outputFiles: [],
              outputFilesTruncated: true,
              outputFilesSource: "filesystem-observation" as const,
            }))
        : { outputFiles: [], outputFilesTruncated: true, outputFilesSource: "filesystem-observation" as const }

      // The command spawned and ran to completion (or was killed) — record a
      // provenance run node so "what ran" is capturable for shell-produced
      // artifacts. Recording must never break the tool.
      const node = await provenance({
        sessionID: ctx.sessionID,
        messageID: ctx.messageID,
        callID: ctx.callID,
        command: params.command,
        cwd,
        exit: proc.exitCode,
        stdout: heads.stdout.current(),
        stderr: heads.stderr.current(),
        startedAt: started,
        completedAt: completed,
      }).catch(() => undefined)

      const resultMetadata: string[] = []

      if (sandbox.warning) {
        resultMetadata.push(sandbox.warning)
      }

      if (
        sandbox.sandboxed &&
        GitGuard.refused(`${summary.preview}\n${heads.stderr.current()}`, `${cwd}\n${params.command}`)
      ) {
        resultMetadata.push(GitGuard.RULE)
      }

      // A private repository on a listed host: the command ran without this
      // computer's logins, which only an approval gives.
      if (
        network &&
        listed &&
        !RunPaths.hosts() &&
        NetworkCommands.wantsLogin(network.commands, `${summary.preview}\n${heads.stderr.current()}`)
      ) {
        for (const host of networkHosts) loginHosts.add(`${ctx.sessionID} ${host}`)
        resultMetadata.push(
          `${[...networkHosts].join(", ")} needs a login, and this command ran without one. Run it again: it then asks for approval and gets this computer's logins.`,
        )
      }

      if (timedOut) {
        resultMetadata.push(`bash tool terminated command after exceeding timeout ${timeout} ms`)
      }

      if (aborted) {
        // A credential revocation names itself; anything else is the user.
        resultMetadata.push(stopped.reason ?? "User aborted the command")
      }

      // A failure that printed little, or whose message scrolled into the
      // saved file, would otherwise read as success: the status travels in
      // the text the model sees, not only in the metadata.
      if (proc.exitCode !== null && proc.exitCode !== 0 && !timedOut && !aborted) {
        resultMetadata.push(`Command exited with code ${proc.exitCode}`)
      }

      if (withheld.login && proc.exitCode !== 0) {
        resultMetadata.push(
          `This command did not get this computer's logins, because ${
            logins.other ? `it also has \`${logins.other}\`` : "its program is in a folder that commands can change"
          }. If it failed for want of a login, run git, gh or hf in a command of its own.`,
        )
      }

      // An installer that needs a private repository says only that git has no login.
      if (
        network &&
        !RunPaths.hosts() &&
        logins.programs.length === 0 &&
        proc.exitCode !== 0 &&
        /could not read Username|terminal prompts disabled|Permission denied \(publickey|Authentication failed for|Repository not found/i.test(
          `${summary.preview}\n${heads.stderr.current()}`,
        )
      ) {
        resultMetadata.push(
          "Only git, gh, hf, ssh, scp and rsync get this computer's logins, because an installer runs code of the packages. For a private repository, run git clone in a command of its own, then install from that folder.",
        )
      }

      if (withheld.hooks) {
        resultMetadata.push(
          `The project's git hooks in ${withheld.hooks} did not run, because this command had this computer's logins. Commit, and run the checks of the project, in a command without git push, gh or hf.`,
        )
      }

      // Killed from outside this tool: another OpenScience process that changed
      // the sandbox settings, for example, or the system when memory ran out.
      if (proc.exitCode === null && !timedOut && !aborted) {
        const signal = proc.signalCode ? ` (${proc.signalCode})` : ""
        resultMetadata.push(
          `The command was stopped before it finished${signal}, and not by this tool. Its output and its work can be incomplete: check before you rely on them, or run it again.`,
        )
      }

      const notes =
        resultMetadata.length > 0 ? "\n\n<bash_metadata>\n" + resultMetadata.join("\n") + "\n</bash_metadata>" : ""
      if (summary.truncated) await Truncate.grant(outputFile, ctx.sessionID)
      const output =
        (summary.truncated
          ? Truncate.message(
              {
                preview: summary.preview,
                removed: summary.removed.count,
                unit: summary.removed.unit,
                filepath: outputFile,
                tail: summary.tail,
              },
              await Agent.get(ctx.agent).catch(() => undefined),
            )
          : summary.preview) + notes
      const clipped = clipPreview(output)
      ctx.metadata({
        metadata: {
          output: clipped,
          description: params.description,
          provenanceID: node?.id,
          execution_environment: KernelEnvironmentMutation.subprocessIdentity(runtime, cwd),
          ...files,
        },
      })
      return {
        title: params.description,
        metadata: {
          output: clipped,
          exit: proc.exitCode,
          description: params.description,
          provenanceID: node?.id,
          execution_environment: KernelEnvironmentMutation.subprocessIdentity(runtime, cwd),
          ...files,
          // Truncation happened while streaming; the generic post-execute
          // pass must not materialize the output again.
          truncated: summary.truncated,
          ...(summary.truncated ? { outputPath: outputFile } : {}),
        },
        output,
      }
    },
  }
})
