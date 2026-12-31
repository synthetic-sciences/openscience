import type { Argv } from "yargs"
import { cmd } from "./cmd"
import { UI } from "../ui"
import { Instance } from "../../project/instance"
import { Config } from "../../config/config"
import { Sandbox } from "../../sandbox/sandbox"
import { GitBash } from "../../shell/git-bash"

const S = UI.Style

/** The trusted (global + managed) sandbox policy that actually gets enforced. */
async function effectiveSandbox(): Promise<Config.Sandbox | undefined> {
  return Config.trustedSandbox()
}

/** The sandbox closes the network for `allow` and `deny` alike: only an approved
 * command gets it. */
export function networkStatus(network?: Config.Sandbox["network"]) {
  return network === "allowlist"
    ? "only the hosts in Settings → Network (another host asks you first)"
    : "closed (a command that needs it asks you first)"
}

function printStatus(config?: Config.Sandbox) {
  const d = Sandbox.describe()
  const enabled = config?.enabled === true

  UI.println(`${S.TEXT_NORMAL_BOLD}Execution sandbox${S.TEXT_NORMAL}`)
  UI.println(
    `  status    ${enabled ? `${S.TEXT_SUCCESS_BOLD}enabled` : `${S.TEXT_DIM}disabled`}${S.TEXT_NORMAL}` +
      `${S.TEXT_DIM}  (agent shell commands${
        enabled ? " are confined to approved paths" : " require project trust before using full user authority"
      })${S.TEXT_NORMAL}`,
  )
  UI.println(`  platform  ${d.platform}`)
  UI.println(
    `  backend   ${
      d.available
        ? `${S.TEXT_SUCCESS}${d.backend}${S.TEXT_NORMAL} ${S.TEXT_DIM}(${d.tool})${S.TEXT_NORMAL}`
        : `${S.TEXT_WARNING}unavailable${S.TEXT_NORMAL} ${S.TEXT_DIM}— ${d.reason}${S.TEXT_NORMAL}`
    }`,
  )
  if (enabled) {
    UI.println(`  network   ${networkStatus(config?.network)}`)
    UI.println(
      `  project trust   ${config?.requireProjectTrust ? "required for all execution" : "routine sandboxed work allowed"}`,
    )
    UI.println(`  on missing backend   ${config?.onUnavailable ?? "error"}`)
    if (config?.allowWrite?.length) UI.println(`  extra writable   ${config.allowWrite.join(", ")}`)
  }
  const shell = Sandbox.shell()
  if (shell && !shell.ok) UI.println(`  shell     ${S.TEXT_WARNING}${shell.reason}${S.TEXT_NORMAL}`)
  const warning = Sandbox.warning()
  if (warning) UI.println(`  ${S.TEXT_WARNING}${warning}${S.TEXT_NORMAL}`)
  if (enabled && !d.available) {
    UI.println("")
    UI.println(
      `  ${S.TEXT_WARNING_BOLD}Note:${S.TEXT_NORMAL} sandbox is on but no backend exists here — ` +
        `execution follows the "${config?.onUnavailable ?? "error"}" fallback policy. It takes effect on machines with a backend.`,
    )
  }
}

async function showStatus() {
  await Instance.provide({
    directory: process.cwd(),
    async fn() {
      printStatus(await effectiveSandbox())
    },
  })
}

const StatusCommand = cmd({
  command: ["status", "$0"],
  describe: "show sandbox status (backend + current config)",
  handler: async () => {
    UI.empty()
    await showStatus()
  },
})

const EnableCommand = cmd({
  command: "enable",
  describe: "turn the execution sandbox on",
  builder: (yargs: Argv) =>
    yargs
      .option("network", {
        choices: ["allow", "deny", "allowlist"] as const,
        describe:
          "network of sandboxed commands: deny (default), or allowlist for only the hosts on the Network settings page",
      })
      .option("allow", {
        type: "string",
        array: true,
        describe: "extra absolute path the sandbox may write to (repeatable)",
      })
      .option("on-unavailable", {
        choices: ["warn", "error", "allow"] as const,
        describe: "what to do when no backend exists on a machine (default: error)",
      })
      .option("require-project-trust", {
        type: "boolean",
        describe: "require explicit project trust even for routine sandboxed commands",
      }),
  handler: async (args) => {
    await Instance.provide({
      directory: process.cwd(),
      async fn() {
        const patch: Partial<Config.Sandbox> = { enabled: true }
        if (args.network) patch.network = args.network as "allow" | "deny" | "allowlist"
        if (args["on-unavailable"]) patch.onUnavailable = args["on-unavailable"] as "warn" | "error" | "allow"
        if (typeof args["require-project-trust"] === "boolean") {
          patch.requireProjectTrust = args["require-project-trust"]
        }
        const allow = args.allow as string[] | undefined
        if (allow?.length) {
          patch.allowWrite = allow.map((value) => {
            const canonical = Sandbox.writableGrant(value)
            if (!canonical) throw new Error(`Writable sandbox path is invalid or over-broad: ${value}`)
            return canonical
          })
        }
        await Config.setSandbox(patch)
        UI.empty()
        UI.println(`${S.TEXT_SUCCESS_BOLD}Sandbox enabled${S.TEXT_NORMAL} ${S.TEXT_DIM}(global config)${S.TEXT_NORMAL}`)
        const d = Sandbox.describe()
        if (!d.available) {
          UI.println(
            `${S.TEXT_WARNING}No sandbox backend on this machine (${d.reason}).${S.TEXT_NORMAL} ` +
              `It will apply where one is available.`,
          )
        }
        UI.empty()
      },
    })
    await showStatus()
    UI.empty()
    UI.println(`${S.TEXT_DIM}Verify it holds:  openscience sandbox test${S.TEXT_NORMAL}`)
  },
})

const DisableCommand = cmd({
  command: "disable",
  describe: "turn the execution sandbox off",
  handler: async () => {
    await Config.setSandbox({ enabled: false })
    UI.empty()
    UI.println(`${S.TEXT_NORMAL_BOLD}Sandbox disabled${S.TEXT_NORMAL} ${S.TEXT_DIM}(global config)${S.TEXT_NORMAL}`)
  },
})

const TestCommand = cmd({
  command: "test",
  describe: "prove the sandbox actually confines writes (and network) on this machine",
  handler: async () => {
    UI.empty()
    const result = await Sandbox.selfTest()
    if (!result.available) {
      const d = Sandbox.describe()
      UI.println(`${S.TEXT_WARNING}No sandbox backend available${S.TEXT_NORMAL} — ${d.reason}.`)
      UI.println(`${S.TEXT_DIM}Nothing to test here.${S.TEXT_NORMAL}`)
      return
    }
    UI.println(
      `${S.TEXT_NORMAL_BOLD}Sandbox self-test${S.TEXT_NORMAL} ${S.TEXT_DIM}(${result.backend})${S.TEXT_NORMAL}`,
    )
    for (const c of result.checks) {
      const mark = c.skipped ? `${S.TEXT_DIM}– skip` : c.pass ? `${S.TEXT_SUCCESS}✓ pass` : `${S.TEXT_DANGER}✗ FAIL`
      UI.println(`  ${mark}${S.TEXT_NORMAL}  ${c.name}${c.detail ? ` ${S.TEXT_DIM}(${c.detail})${S.TEXT_NORMAL}` : ""}`)
    }
    UI.empty()
    UI.println(
      result.ok
        ? `${S.TEXT_SUCCESS_BOLD}Containment verified.${S.TEXT_NORMAL}`
        : `${S.TEXT_DANGER_BOLD}Containment FAILED — do not rely on the sandbox until this passes.${S.TEXT_NORMAL}`,
    )
  },
})

const SetupCommand = cmd({
  command: "setup",
  describe: "Windows: install a Git Bash that works in the sandbox, for OpenScience alone",
  handler: async () => {
    UI.empty()
    if (Sandbox.backend() !== "mxc") {
      const { available, reason } = Sandbox.describe()
      UI.println(
        available ? "The sandbox of this computer needs no setup." : `No sandbox backend available — ${reason}.`,
      )
      if (!available) process.exitCode = 1
      return
    }
    const ready = Sandbox.shell()
    if (ready?.ok) {
      UI.println(
        `${S.TEXT_SUCCESS}Git Bash works in the sandbox${S.TEXT_NORMAL} ${S.TEXT_DIM}(${ready.file})${S.TEXT_NORMAL}`,
      )
      return
    }
    UI.println(`Downloading Git for Windows ${GitBash.RELEASE.version} (70 MB) for OpenScience alone…`)
    try {
      UI.println(
        `${S.TEXT_SUCCESS_BOLD}Installed.${S.TEXT_NORMAL} ${S.TEXT_DIM}${await GitBash.install()}${S.TEXT_NORMAL}`,
      )
    } catch (error) {
      UI.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  },
})

export const SandboxCommand = cmd({
  command: "sandbox",
  describe: "manage the agent execution sandbox (confine shell commands to the workspace)",
  builder: (yargs: Argv) =>
    yargs
      .command(StatusCommand)
      .command(EnableCommand)
      .command(DisableCommand)
      .command(TestCommand)
      .command(SetupCommand)
      .demandCommand(0),
  handler: async () => {
    UI.empty()
    await showStatus()
  },
})
