import { describe, expect, test } from "bun:test"
import { NetworkCommands } from "../../src/tool/network-commands"
import { Sandbox } from "../../src/sandbox/sandbox"

describe("network command detection", () => {
  test("recognizes pushes, fetches and uploads and names their destination", () => {
    expect(NetworkCommands.detect([["git", "push", "origin", "main"]])).toEqual({
      hosts: [],
      remotes: ["origin"],
      commands: ["git push origin main"],
      direct: true,
    })
    expect(NetworkCommands.detect([["git", "-C", "repo", "push"]])?.remotes).toEqual(["origin"])
    expect(NetworkCommands.detect([["git", "clone", "https://github.com/acme/repo.git"]])?.hosts).toEqual([
      "github.com",
    ])
    expect(NetworkCommands.detect([["git", "push", "git@github.com:acme/repo.git", "main"]])?.hosts).toEqual([
      "github.com",
    ])
    expect(NetworkCommands.detect([["gh", "pr", "create"]])?.hosts).toEqual(["github.com"])
    expect(NetworkCommands.detect([["huggingface-cli", "upload", "acme/data", "."]])?.hosts).toEqual(["huggingface.co"])
    expect(NetworkCommands.detect([["hf", "upload", "acme/data"]])?.hosts).toEqual(["huggingface.co"])
    expect(NetworkCommands.detect([["HF_TOKEN=x", "hf", "whoami"]])?.hosts).toEqual(["huggingface.co"])
    expect(NetworkCommands.detect([["pip", "install", "numpy"]])?.hosts).toEqual(["pypi.org"])
    expect(NetworkCommands.detect([["uv", "pip", "install", "numpy"]])?.hosts).toEqual(["pypi.org"])
    expect(NetworkCommands.detect([["npm", "publish"]])?.hosts).toEqual(["registry.npmjs.org"])
    expect(NetworkCommands.detect([["twine", "upload", "dist/*"]])?.hosts).toEqual(["upload.pypi.org"])
    expect(NetworkCommands.detect([["curl", "-fsSL", "https://api.example.org/v1"]])?.hosts).toEqual([
      "api.example.org",
    ])
    expect(NetworkCommands.detect([["scp", "file", "me@lab.example.edu:/data"]])?.hosts).toEqual(["lab.example.edu"])
  })

  test("leaves local work alone", () => {
    expect(NetworkCommands.detect([["git", "status"]])).toBeUndefined()
    expect(NetworkCommands.detect([["git", "commit", "-m", "push the button"]])).toBeUndefined()
    expect(NetworkCommands.detect([["git", "remote", "-v"]])).toBeUndefined()
    expect(NetworkCommands.detect([["npm", "test"]])).toBeUndefined()
    expect(NetworkCommands.detect([["pip", "list"]])).toBeUndefined()
    expect(
      NetworkCommands.detect([
        ["ls", "-la"],
        ["cat", "README.md"],
      ]),
    ).toBeUndefined()
    expect(NetworkCommands.detect([["docker", "build", "."]])).toBeUndefined()
  })

  test("knows which commands a list of hosts is not enough for", () => {
    const direct = (command: string) => NetworkCommands.detect([command.split(" ")])?.direct
    for (const command of [
      "ssh me@lab.example.edu",
      "scp file me@lab.example.edu:/data",
      "sftp me@lab.example.edu",
      "rsync -a out/ me@lab.example.edu:/data",
      "git push https://github.com/acme/repo.git main",
      "git lfs push origin main",
      "git clone git@github.com:acme/repo.git",
      "git clone ssh://git@github.com/acme/repo.git",
      "git clone https://git.example.org:8443/repo.git",
      "gh pr list",
      "docker pull alpine",
      "podman pull alpine",
      "npm publish",
      "uv publish",
      "cargo publish",
      "twine upload dist/*",
      "hf upload acme/data .",
      "hf auth whoami",
      // Where these go is not known, so the list cannot answer for them.
      "curl $URL",
      "git clone $URL",
      "curl https://api.example.org:8443/v1",
      "curl ftp://ftp.example.org/file",
    ])
      expect(direct(command), command).toBe(true)
    for (const command of [
      "pip download numpy",
      "uv pip install numpy",
      "npm ci",
      "conda install numpy",
      "curl -fsSL https://api.example.org/v1",
      "curl https://api.example.org:443/v1",
      "wget http://data.example.org/set.csv",
      "git clone https://github.com/acme/repo.git",
      "git fetch origin",
      "hf download acme/data",
    ])
      expect(direct(command), command).toBe(false)
    expect(
      NetworkCommands.detect([
        ["pip", "install", "numpy"],
        ["git", "push"],
      ])?.direct,
    ).toBe(true)
  })

  test("believes a request for a login only from a program that can use one", () => {
    const text = "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
    const asks = (commands: string[], output = text) => NetworkCommands.wantsLogin(commands, output)
    expect(asks(["git fetch origin"])).toBe(true)
    expect(asks(["hf download acme/data"], "401 Client Error: Unauthorized")).toBe(true)
    expect(asks(["git fetch origin"], "fatal: not a git repository")).toBe(false)
    // A package's own script can print anything.
    expect(asks(["pip install acme"])).toBe(false)
    expect(asks(["git fetch origin", "npm ci"])).toBe(false)
  })

  test("merges several networked commands in one script", () => {
    const detected = NetworkCommands.detect([
      ["git", "push", "origin", "main"],
      ["gh", "release", "create", "v1"],
      ["curl", "https://huggingface.co/api"],
    ])
    expect(detected?.hosts).toEqual(["github.com", "huggingface.co"])
    expect(detected?.remotes).toEqual(["origin"])
    expect(detected?.commands).toHaveLength(3)
  })
})

describe("approved network escalation", () => {
  test("the seatbelt profile allows sockets only for an approved command, files stay confined", () => {
    const base = { writable: ["/w"], readable: ["/w"], readOnly: [], unreadable: ["/Users/me/.ssh"] }
    expect(Sandbox.seatbeltProfile({ ...base, network: false })).not.toContain("(allow network*)")
    expect(Sandbox.seatbeltProfile({ ...base, network: true })).not.toContain("(allow network*)")
    const escalated = Sandbox.seatbeltProfile({ ...base, network: true, escalatedNetwork: true })
    expect(escalated).toContain("(allow network*)")
    expect(escalated).toContain('(deny file-read* (literal "/Users/me/.ssh"))')
    expect(escalated).toContain('(allow file-write* (subpath "/w"))')
  })

  test("bubblewrap keeps the host network only for an approved command", () => {
    const base = { writable: ["/w"], readable: ["/w"], readOnly: [], unreadable: [] }
    expect(Sandbox.bubblewrapArgs({ ...base, network: true })).toContain("--unshare-net")
    expect(Sandbox.bubblewrapArgs({ ...base, network: true, escalatedNetwork: true })).not.toContain("--unshare-net")
  })
})
