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
  const words = (text: string) => new Set(text.split(" "))
  /** What may stand beside them: these run no code of the project. */
  const PLAIN = words("cd pwd echo printf true false : exit sleep date ls cat head tail grep wc mkdir set")
  /** Variables that choose which program, server or settings a command uses. */
  const STEERING =
    /^(PATH|CDPATH|HOME|ENV|BASH.*|SHELL.*|IFS|TE?MP(DIR)?|\w*PATH|(LD|DYLD|GIT|GH|HF|HUGGING|SSH|SSL|OPENSSL|RSYNC|XDG|CURL|REQUESTS|PYTHON).*|.*PROXY|.*EDITOR|.*PAGER|VISUAL|BROWSER)$/i

  /** The only ones that a script may hand to its programs. */
  const HARMLESS = /^(LANG|LC_\w+|TZ|TERM|CI|NO_COLOR|GIT_TERMINAL_PROMPT|HF_HUB_ENABLE_HF_TRANSFER)$/

  // Lists of what is known to start no program of somebody's choice. An option
  // that is missing here costs the login and nothing else, so when in doubt, leave it out.
  const GIT = words(
    "add am apply blame branch cat-file checkout cherry-pick clean clone commit describe diff fetch for-each-ref " +
      "init lfs log ls-files ls-remote ls-tree merge merge-base mv pull push rebase remote reset restore " +
      "rev-list rev-parse revert rm shortlog show show-ref stash status submodule switch tag version worktree",
  )
  const REWRITES = words(
    "am apply checkout cherry-pick merge mv pull rebase reset restore revert stash submodule switch worktree",
  )
  const GIT_OPTIONS = words(
    "abbrev-ref abort all allow-empty amend author autostash branch cached continue contains create date delete depth " +
      "detach dry-run ff-only file follow-tags force force-if-includes force-with-lease get-url graph hard heads help " +
      "include-untracked init keep-index list max-count merged message mixed name-only name-status no-checkout " +
      "no-commit no-edit no-ff no-rebase no-single-branch no-tags no-track no-verify oneline onto ours porcelain " +
      "progress prune quiet rebase recurse-submodules recursive remote set-upstream short show-current show-toplevel " +
      "signoff since single-branch skip soft squash staged stat tags theirs track unshallow until verbose verify",
  )
  /** Commands with a short option that names a program or a setting, and the ones they may have. */
  const GIT_SHORT: Record<string, RegExp> = { clone: /^-[qvlsnbo]$/, rebase: /^-[qvniXsS]$/ }
  const GH = words(
    "api auth cache gist issue label pr project release repo ruleset run search secret status variable workflow",
  )
  const HF = words(
    "auth cache collections datasets download env jobs models repo repo-files repos spaces upload upload-large-folder version whoami",
  )
  const SSH_FLAGS: Record<string, RegExp> = { ssh: /^-([46CqTtv]+|p\d+)$/, scp: /^-([346BCpqrTv]+|P\d+)$/ }
  const SSH_SETTINGS =
    /^(BatchMode|Compression|ConnectTimeout|IdentitiesOnly|IdentityFile|LogLevel|Port|ServerAlive(CountMax|Interval)|StrictHostKeyChecking|User)[= ]/i
  const RSYNC_OPTIONS = words(
    "archive bwlimit checksum compress delete dry-run exclude exclude-from existing human-readable ignore-existing " +
      "include include-from inplace itemize-changes mkpath partial progress recursive relative size-only stats times " +
      "timeout update verbose",
  )
  /** Options whose value is a text for people, so that it may come from a variable or a command. */
  const TEXTS = words("-m --message -t --title -b --body -n --notes --commit-message --commit-description")

  const unquoted = (word: string) => word.replace(/["'\\]/g, "")
  const long = (arg: string, known: Set<string>) => arg === "--" || known.has(arg.slice(2).split("=")[0]!)

  /** Where the subcommand of git stands in its arguments, or -1. */
  const subcommand = (args: string[]) =>
    args.findIndex((arg, index) => !arg.startsWith("-") && !["-c", "-C"].includes(args[index - 1] ?? ""))

  /** The words of a command when each is known to be one word, and no option in
   * disguise. A text that is not known comes back empty. */
  function read(command: Node) {
    const nodes = command.children.filter((child) => child && child.type !== "variable_assignment").map((n) => n!)
    const result: string[] = []
    for (const [index, node] of nodes.entries()) {
      const opaque = ["simple_expansion", "expansion", "command_substitution", "ansi_c_string", "arithmetic_expansion"]
      const holds =
        opaque.includes(node.type) || opaque.some((type) => node.descendantsOfType(type).some((found) => !!found))
      const quoted = node.type === "string"
      const described =
        result[0] === "git"
          ? /^(commit|tag|merge|stash)$/.test(result[1 + subcommand(result.slice(1))] ?? "")
          : /^(gh|hf)$/.test(result[0] ?? "")
      if (holds && quoted && described && TEXTS.has(result[index - 1] ?? "")) {
        result.push("")
        continue
      }
      // No option of `git add` starts a program.
      if (index > 1 && result[0] === "git" && result[1] === "add") {
        result.push("")
        continue
      }
      // Git allows no branch that starts with a dash.
      if (/^"?\$\(git (branch --show-current|rev-parse --abbrev-ref HEAD)\)"?$/.test(node.text)) {
        result.push("branch")
        continue
      }
      if (holds && !(quoted && /^"[\w./:@+]/.test(node.text))) return undefined
      if (!quoted && node.type !== "raw_string" && !/^(["']*[\w./:@+~^=%-])/.test(node.text)) return undefined
      if (!quoted && node.type !== "raw_string" && /^-.*[*?[{]/.test(node.text)) return undefined
      result.push(unquoted(node.text))
    }
    return result
  }

  /** Whether git, gh, hf or ssh, called like this, start no program that the
   * arguments, or a file that they name, choose. */
  function safe(name: string, args: string[]): boolean {
    if (args.some((arg) => arg.includes("::"))) return false
    if (name === "git") {
      const at = subcommand(args)
      if (at === -1) return args.every((arg) => arg === "--version")
      const global = args.slice(0, at).every((arg, index) => {
        if (arg === "-c") return /^user\.(name|email)=/.test(args[index + 1]!)
        return !arg.startsWith("-") || arg === "-C" || arg === "--no-pager"
      })
      const [sub, ...rest] = args.slice(at)
      if (!global || !GIT.has(sub!) || (sub === "submodule" && rest.includes("foreach"))) return false
      return rest.every((arg) => {
        if (arg.startsWith("--")) return long(arg, GIT_OPTIONS)
        return !arg.startsWith("-") || (GIT_SHORT[sub!]?.test(arg) ?? true)
      })
    }
    if (name === "gh") return GH.has(args[0] ?? "") && !args.includes("--")
    if (name === "hf" || name === "huggingface-cli") return HF.has(args[0] ?? "")
    if (name === "rsync")
      return args.every((arg, index) => {
        if (arg.startsWith("--")) return long(arg, RSYNC_OPTIONS)
        if (/^-[a-zA-Z0-9]*e$/.test(arg)) return /^ssh( -p ?\d+| -l ?\w+)*$/.test(args[index + 1] ?? "")
        return !arg.startsWith("-") || /^-[avzrlptgoDhnucxHAXPSqmWRdi0-9]+$/.test(arg)
      })
    // ssh and scp. ssh reads options after the host too, up to the command for the other computer.
    let host = false
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!
      if (!arg.startsWith("-")) {
        if (host && name === "ssh") return true
        host = true
        continue
      }
      if (["-i", "-l", name === "ssh" ? "-p" : "-P"].includes(arg)) index++
      else if (arg.startsWith("-o")) {
        if (!SSH_SETTINGS.test(arg.slice(2) || (args[++index] ?? ""))) return false
      } else if (!SSH_FLAGS[name]!.test(arg)) return false
    }
    return true
  }

  /**
   * Which logins of this computer an approved script may have. Its programs all
   * see them, so there are none when one of them could be, or run, code that
   * the user did not see: a project script, or the build of a package. That
   * holds for everything that is not recognized here as well.
   * `other` is what stood in the way, `folders` where its git commands may work.
   */
  export function logins(root: Node) {
    const all = (type: string) => root.descendantsOfType(type).filter((node) => !!node)
    const known = (name: string) => path.basename(name) in LOGINS
    const programs: string[] = []
    const folders: string[] = []
    const others: string[] = []
    const cloned: string[] = []
    let rewritten = false
    let fetches = false
    const enter = (folder: string) => {
      if (rewritten && !folders.includes(folder)) others.push("a folder that git may just have changed")
      folders.push(folder)
    }
    for (const node of all("command")) {
      const name = node.childForFieldName("name")?.text ?? ""
      const args = read(node)?.slice(1)
      if (known(name)) {
        programs.push(name)
        const base = path.basename(name)
        if (!args || !["git", "gh", "ssh"].includes(base) || (base === "gh" && args.includes("download")))
          fetches = true
        if (args?.includes("clone")) cloned.push(path.basename(args.at(-1)!, ".git"))
        if (!args || !safe(path.basename(name), args)) others.push(node.text)
        for (const [index, arg] of (args ?? []).entries()) if (arg === "-C") enter(args![index + 1] ?? "")
        // These change files of the project, so also what a folder name leads to.
        if (args?.some((arg) => REWRITES.has(arg))) rewritten = true
        continue
      }
      if (!PLAIN.has(name)) others.push(node.text)
      if (name === "cd") enter(args?.length === 1 ? args[0]! : "~")
      if (name === "printf" && (!args || args[0]?.startsWith("-"))) others.push(node.text)
      if (name === "set" && !args?.every((arg) => /^([-+][euxo]+|pipefail)$/.test(arg))) others.push(node.text)
    }

    // The folder that the shell goes to must be the one that is examined.
    const plainPath = (folder: string) =>
      /^[\w./@+][\w./@+-]*$/.test(folder) &&
      !folder
        .replace(/^(\.\.?\/)+/, "")
        .split("/")
        .slice(1)
        .includes("..")
    if (!folders.every(plainPath)) others.push("a folder that is not a plain path")
    const repeated = ["for_statement", "while_statement"].flatMap(all)
    if (repeated.some((node) => /\bcd\b|\s-C\b/.test(node.text))) others.push("a loop that changes its folder")
    // git, which gh starts too, must not meet settings that this same script has just written.
    const git = programs.some((name) => ["git", "gh"].includes(path.basename(name)))
    const files = all("file_redirect").filter(
      (node) => !/^\d*(>>?|&>)\s*\/dev\/null$|^\d*>&\d$/.test(node.text) && !/^\d*<[^>]/.test(node.text),
    )
    // The answer of one gh command may go to a file.
    const writer = files[0]?.parent?.childForFieldName("body")
    const answer =
      programs.length === 1 &&
      files.length === 1 &&
      repeated.length === 0 &&
      writer?.type === "command" &&
      writer.childForFieldName("name")?.text === "gh" &&
      !files[0]!.text.includes(".git")
    if (git && files.length > 0 && !answer) others.push(files[0]!.text)
    if (git && programs.length > 1 && fetches) others.push("a download")

    const loops = ["for_statement", "c_style_for_statement", "select_statement"].flatMap(all)
    const names = [
      ...all("variable_assignment").map((node) => node.child(0)?.text.split("[")[0] ?? ""),
      ...loops.flatMap((node) => node.children.filter((child) => child?.type === "variable_name").map((n) => n!.text)),
    ]
    const handed = all("variable_assignment")
      .filter((node) => ["command", "declaration_command"].includes(node.parent?.type ?? ""))
      .map((node) => node.child(0)?.text ?? "")
    const plain = new Set(["export", "variable_name", "variable_assignment"])
    // The shell runs commands in the text of an index, a number or some ${...}.
    const unread =
      root.hasError ||
      ["function_definition", "unset_command", "arithmetic_expansion", "c_style_for_statement", "subscript"].some(
        (type) => all(type).length > 0,
      ) ||
      all("expansion").some((node) => !/^\$\{\w+(:?[-+]\w*)?\}$/.test(node.text)) ||
      all("test_command").some(
        (node) => node.text.startsWith("((") || /\s-(v|R|eq|ne|lt|le|gt|ge)\s/.test(node.text),
      ) ||
      all("declaration_command").some((node) => node.children.some((child) => child && !plain.has(child.type)))
    const other = unread
      ? "shell syntax that can change its programs"
      : (handed.find((name) => !HARMLESS.test(name)) ??
        names.find((name) => STEERING.test(name) && !HARMLESS.test(name)) ??
        others[0]?.slice(0, 80))
    return { programs, services: new Set(programs.map((name) => LOGINS[path.basename(name)]!)), folders, cloned, other }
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
