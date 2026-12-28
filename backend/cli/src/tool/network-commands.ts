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
    sftp: "ssh",
    rsync: "ssh",
  }
  /** What may stand beside them: these run no code of the project. */
  const PLAIN = new Set(
    "cd pwd echo printf true false : test [ set exit export sleep date ls cat head tail grep wc mkdir".split(" "),
  )
  /** Variables that choose which program, server or settings a command uses. */
  const STEERING =
    /^(PATH|HOME|ENV|BASH_ENV|IFS|(LD|DYLD|GIT|GH|HF|SSH|XDG|CURL|PYTHON).*|.*PROXY|.*EDITOR|.*PAGER|VISUAL|BROWSER)$/i

  /** The git commands that can carry a login. Any other, an alias included, can
   * be there to start a program. */
  const GIT = new Set(
    (
      "add am apply blame branch cat-file checkout cherry-pick clean clone commit describe diff fetch for-each-ref " +
      "help init lfs log ls-files ls-remote ls-tree merge merge-base mv pull push rebase remote reset restore " +
      "rev-list rev-parse revert rm shortlog show show-ref stash status submodule switch tag version worktree"
    ).split(" "),
  )
  /** The options of ssh that take the next word as their value. */
  const SSH_VALUES = /^-[a-zA-Z0-9]*[BbcDEeFIiJLlmOopQRSWw]$/

  const unquoted = (word: string) => word.replace(/["'\\]/g, "")

  /** Whether the arguments of git, gh, hf or ssh make it start a program that
   * they, or a file that they name, choose. */
  function starts(command: string[]) {
    const name = path.basename(command[0]!)
    const args = command.slice(1).map(unquoted)
    if (name === "git") {
      const sub = args.findIndex((arg, index) => !arg.startsWith("-") && !["-c", "-C"].includes(args[index - 1] ?? ""))
      if (sub === -1) return !args.every((arg) => arg === "--version" || arg === "--help")
      const known = args.slice(0, sub).every((arg, index) => {
        if (arg === "-c") return /^user\.(name|email)=/.test(args[index + 1]!)
        return !arg.startsWith("-") || ["-C", "-P", "--no-pager"].includes(arg)
      })
      const rest = args.slice(sub + 1)
      const cloned = args[sub] === "clone" && rest.some((arg) => /^(-[a-z]*[cu]|--conf.*)$/.test(arg.split("=")[0]!))
      return (
        !known ||
        !GIT.has(args[sub]!) ||
        cloned ||
        (args[sub] === "submodule" && rest.includes("foreach")) ||
        (args[sub] === "rebase" && rest.some((arg) => /^-[a-z]*x/.test(arg))) ||
        // git takes a shortened option too: --rece is --receive-pack.
        rest.some((arg) => /^--(ex?|exec?|rece.*|up?|upl.*)$/.test(arg.split("=")[0]!) || /^(ext|fake)::/.test(arg))
      )
    }
    if (name === "gh")
      return ["alias", "extension", "extensions", "ext", "config"].includes(args[0]!) || args.includes("--")
    if (name === "rsync")
      return args.some(
        (arg, index) =>
          (/^-[a-zA-Z]*e$/.test(arg) && !/^ssh( -[pl] ?\w+)*$/.test(args[index + 1] ?? "")) ||
          /^(-[a-zA-Z]*e.+|--(rsh?|rsync-p).*)$/.test(arg),
      )
    if (name === "hf" || name === "huggingface-cli") return false
    // What follows the host is a command for the other computer.
    const host = args.findIndex((arg, index) => !arg.startsWith("-") && !SSH_VALUES.test(args[index - 1] ?? ""))
    return (name === "ssh" && host !== -1 ? args.slice(0, host) : args).some(
      (arg, index, all) =>
        /^-[a-zA-Z0-9]*[DFS]/.test(arg.replace(/^-D/, name === "ssh" ? "" : "-D")) ||
        (arg.startsWith("-o") && /command|include|provider/i.test(arg.slice(2) || (all[index + 1] ?? ""))),
    )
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
    const known = (name = "") => path.basename(name) in LOGINS
    const programs = commands.map((command) => command[0] ?? "").filter(known)
    const services = new Set(programs.map((name) => LOGINS[path.basename(name)]!))

    const assignments = all("variable_assignment")
    const loops = ["for_statement", "c_style_for_statement", "select_statement"].flatMap(all)
    const names = [
      ...assignments.map((node) => node.child(0)?.text.split("[")[0] ?? ""),
      ...loops.flatMap((node) => node.children.filter((child) => child?.type === "variable_name").map((n) => n!.text)),
    ]
    const plain = new Set(["export", "variable_name", "variable_assignment"])
    // What could change a program, or hand it an option, without being read here.
    const unread =
      root.hasError ||
      ["function_definition", "unset_command"].some((type) => all(type).length > 0) ||
      all("declaration_command").some((node) => node.children.some((child) => child && !plain.has(child.type))) ||
      assignments.some((node) => /^(-|(ext|fake)::)/.test(unquoted(node.text.slice(node.text.indexOf("=") + 1))))
    const stands = (command: string[]) => {
      if (known(command[0])) return starts(command)
      return !PLAIN.has(command[0] ?? "") || (command[0] === "printf" && command[1]?.startsWith("-"))
    }
    const other = unread
      ? "shell syntax that can change its programs"
      : (names.find((name) => STEERING.test(name)) ?? commands.find(stands)?.join(" ").slice(0, 80))
    return { programs, services, other }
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
