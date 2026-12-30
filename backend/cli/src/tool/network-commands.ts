import path from "node:path"
import type { Node } from "web-tree-sitter"

/**
 * Recognize shell commands that need the network: pushes, fetches, uploads,
 * package installs, direct HTTP. The sandbox denies sockets by default, so
 * these run only after the user approves network access for the destination
 * host, and then with the machine's own publishing credentials.
 */
export namespace NetworkCommands {
  export type Detected = {
    /** Destination hosts, best effort; `git` remotes resolve to a host later. */
    hosts: string[]
    /** Named git remotes whose URL must be read from the repository. */
    remotes: string[]
    /** The individual commands that triggered detection, for the approval card. */
    commands: string[]
    /** A list of allowed hosts is not enough for one of them: it cannot use a
     * web proxy, needs a login, or goes to a place that is not known here. */
    direct: boolean
  }

  /** Where a package index keeps the files that it lists. */
  export const FILES: Record<string, string> = { "pypi.org": "files.pythonhosted.org" }

  const REGISTRIES: Record<string, string> = {
    npm: "registry.npmjs.org",
    pnpm: "registry.npmjs.org",
    yarn: "registry.yarnpkg.com",
    bun: "registry.npmjs.org",
    pip: "pypi.org",
    pip3: "pypi.org",
    uv: "pypi.org",
    twine: "upload.pypi.org",
    cargo: "crates.io",
    gem: "rubygems.org",
    conda: "conda.anaconda.org",
    mamba: "conda.anaconda.org",
    micromamba: "conda.anaconda.org",
  }

  const REGISTRY_VERBS = new Set(["publish", "install", "add", "ci", "update", "upgrade", "download", "upload", "sync"])
  const GIT_NETWORK = new Set(["push", "fetch", "pull", "clone", "ls-remote"])

  export function hostOf(value: string): string | undefined {
    const url = /^[a-z][a-z0-9+.-]*:\/\/([^/@\s]+@)?([^/:\s]+)/i.exec(value)
    if (url) return url[2].toLowerCase()
    const scp = /^(?:[\w.-]+@)?([\w.-]+\.[a-z]{2,}):/i.exec(value)
    if (scp) return scp[1].toLowerCase()
    return undefined
  }

  /** Whether the web proxy of the sandbox can carry this URL. */
  export function web(value: string) {
    try {
      const url = new URL(value)
      const known = url.port === "" || url.port === "80" || url.port === "443"
      return (url.protocol === "https:" || url.protocol === "http:") && known
    } catch {
      return false
    }
  }

  /** Whether these commands failed because they had no login for their host. A
   * package's script can print the same words, so only the programs that use
   * the login count. */
  export const wantsLogin = (commands: string[], output: string) =>
    commands.every((command) => /^(\S*\/)?(git|hf|huggingface-cli) /.test(command)) &&
    /could not read (Username|Password) for|Authentication failed for|GatedRepoError|401 Client Error/.test(output)

  const LOGINS: Record<string, "github" | "huggingface" | "ssh"> = {
    git: "github",
    gh: "github",
    hf: "huggingface",
    "huggingface-cli": "huggingface",
    ssh: "ssh",
    scp: "ssh",
    rsync: "ssh",
  }
  /** What may stand beside them: these run no code of the project. */
  const PLAIN = new Set(
    "cd pwd echo printf true false : exit sleep date ls cat head tail grep wc mkdir set export test [".split(" "),
  )
  /** Variables that choose which program, server or settings a command uses. */
  const STEERING = /^(PATH|HOME|ENV|BASH_ENV|IFS|(LD|DYLD|GIT|GH|HF|SSH|XDG|PYTHON)_?.*|.*PROXY|.*EDITOR|.*PAGER)$/i

  /** Whether an argument names a program to start. For the usual ways only:
   * the person has read and approved the command. */
  function starts(command: string[]) {
    const name = path.basename(command[0] ?? "")
    const args = command.slice(1).map((arg) => arg.replace(/["'\\]/g, ""))
    const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg))
    if (name === "git")
      return (
        args.some((arg, index) => arg === "-c" && !/^user\.(name|email)=/.test(args[index + 1] ?? "")) ||
        has(/^(--(config|exec|upload-pack|receive-pack)|ext::)/) ||
        /^(submodule foreach|bisect run|rebase .*-x)\b/.test(args.join(" "))
      )
    if (name === "gh") return /^(alias|ext|extension)$/.test(args[0] ?? "")
    if (name === "rsync")
      return has(/^--rsh/) || args.some((arg, i) => /^-\w*e$/.test(arg) && !/^ssh\b/.test(args[i + 1] ?? ""))
    if (name === "ssh" || name === "scp") return has(/^-[FS]|^(-o)?\w*(Command|Provider)[= ]/i)
    return false
  }

  /**
   * Which logins of this computer an approved script may have. Its programs all
   * see them, so there are none when one of them could be, or run, code that
   * the user did not see: a project script, or the build of a package.
   * `other` is what stood in the way.
   */
  export function logins(root: Node) {
    const all = (type: string) => root.descendantsOfType(type).filter((node) => !!node)
    const commands = all("command").map((node) =>
      node.children.filter((child) => child && child.type !== "variable_assignment").map((child) => child!.text),
    )
    const known = (command: string[]) => path.basename(command[0] ?? "") in LOGINS
    const programs = commands.filter(known).map((command) => command[0]!)
    const other =
      all("variable_assignment")
        .map((node) => node.child(0)?.text ?? "")
        .find((name) => STEERING.test(name) && name !== "GIT_TERMINAL_PROMPT") ??
      commands
        .find((command) => (known(command) ? starts(command) : !PLAIN.has(command[0] ?? "")))
        ?.join(" ")
        .slice(0, 80)
    return { programs, services: new Set(programs.map((name) => LOGINS[path.basename(name)]!)), other }
  }

  const PUBLISH = new Set(["publish", "upload"])

  function stripEnv(command: string[]) {
    let index = 0
    while (index < command.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(command[index]!)) index++
    return command.slice(index)
  }

  /** Inspect one parsed command (the words of a single simple command). */
  export function inspect(input: string[]): Detected | undefined {
    const command = stripEnv(input)
    const name = command[0]?.split("/").pop()
    if (!name) return
    const rest = command.slice(1)
    const flagless = rest.filter((arg) => !arg.startsWith("-"))
    const text = command.join(" ")

    if (name === "git") {
      // Global options such as `-C dir` precede the subcommand.
      const words = rest.filter((arg, index) => !(arg.startsWith("-") || (index > 0 && rest[index - 1] === "-C")))
      const sub = words[0]
      if (!sub) return
      const networked =
        GIT_NETWORK.has(sub) ||
        (sub === "remote" && words[1] === "update") ||
        (sub === "submodule" && (words[1] === "update" || words[1] === "sync")) ||
        (sub === "lfs" && (words[1] === "push" || words[1] === "pull" || words[1] === "fetch"))
      if (!networked) return
      const push = sub === "push" || words[1] === "push"
      const url = flagless.find((value) => hostOf(value))
      if (url) return { hosts: [hostOf(url)!], remotes: [], commands: [text], direct: push || !web(url) }
      if (sub === "clone") return { hosts: [], remotes: [], commands: [text], direct: true }
      const remote = words[1] && !words[1].startsWith("-") ? words[1] : "origin"
      return { hosts: [], remotes: [remote], commands: [text], direct: push }
    }
    if (name === "gh") return { hosts: ["github.com"], remotes: [], commands: [text], direct: true }
    if (name === "hf" || name === "huggingface-cli")
      return { hosts: ["huggingface.co"], remotes: [], commands: [text], direct: flagless[0] !== "download" }
    if (name === "docker" || name === "podman") {
      if (rest[0] === "push" || rest[0] === "pull" || rest[0] === "login")
        return { hosts: ["registry-1.docker.io"], remotes: [], commands: [text], direct: true }
      return
    }
    if (name in REGISTRIES) {
      const verb = flagless[0]
      const uvRun = name === "uv" && (flagless[0] === "pip" ? flagless[1] : flagless[0])
      if ((verb && REGISTRY_VERBS.has(verb)) || (uvRun && REGISTRY_VERBS.has(uvRun)) || name === "twine")
        return {
          hosts: [REGISTRIES[name]!],
          remotes: [],
          commands: [text],
          direct: name === "twine" || PUBLISH.has(verb ?? "") || PUBLISH.has(uvRun || ""),
        }
      return
    }
    if (name === "curl" || name === "wget" || name === "http" || name === "aria2c") {
      const urls = flagless.filter((value) => hostOf(value))
      const hosts = urls.map((value) => hostOf(value)!)
      return { hosts, remotes: [], commands: [text], direct: urls.length === 0 || !urls.every(web) }
    }
    if (name === "ssh" || name === "scp" || name === "sftp" || name === "rsync") {
      const hosts = flagless
        .map((arg) => hostOf(arg) ?? /^(?:[\w.-]+@)?([\w-]+(?:\.[\w-]+)+)$/.exec(arg)?.[1]?.toLowerCase())
        .filter((value): value is string => !!value)
      return { hosts, remotes: [], commands: [text], direct: true }
    }
    return
  }

  /** Merge detections across every simple command in a script. */
  export function detect(commands: string[][]): Detected | undefined {
    const hits = commands.map(inspect).filter((value): value is Detected => !!value)
    if (hits.length === 0) return
    return {
      hosts: [...new Set(hits.flatMap((hit) => hit.hosts))],
      remotes: [...new Set(hits.flatMap((hit) => hit.remotes))],
      commands: hits.flatMap((hit) => hit.commands),
      direct: hits.some((hit) => hit.direct),
    }
  }
}
