import { UI } from "../ui"
import { cmd } from "./cmd"
import { Instance } from "@/project/instance"
import { $ } from "@/process/host-shell"
import { fileURLToPath } from "node:url"
import { HostPrograms } from "@/process/host-programs"
import { isSourceRuntime } from "@/process/source-runtime"

export const PrCommand = cmd({
  command: "pr <number>",
  describe: "fetch and checkout a GitHub PR branch, then run openscience",
  builder: (yargs) =>
    yargs.positional("number", {
      type: "number",
      describe: "PR number to checkout",
      demandOption: true,
    }),
  async handler(args) {
    await Instance.provide({
      directory: process.cwd(),
      async fn() {
        const project = Instance.project
        if (project.vcs !== "git") {
          UI.error("Could not find git repository. Please run this command from a git repository.")
          process.exit(1)
        }

        const prNumber = args.number
        const localBranchName = `pr/${prNumber}`
        UI.println(`Fetching and checking out PR #${prNumber}...`)

        // Use gh pr checkout with custom branch name
        const result = await $`gh pr checkout ${prNumber} --branch ${localBranchName} --force`.nothrow()

        if (result.exitCode !== 0) {
          UI.error(`Failed to checkout PR #${prNumber}. Make sure you have gh CLI installed and authenticated.`)
          process.exit(1)
        }

        // Fetch PR info for fork handling and session link detection
        const prInfoResult =
          await $`gh pr view ${prNumber} --json headRepository,headRepositoryOwner,isCrossRepository,headRefName`.nothrow()

        if (prInfoResult.exitCode === 0) {
          const prInfoText = prInfoResult.text()
          if (prInfoText.trim()) {
            const prInfo = JSON.parse(prInfoText)

            // Handle fork PRs
            if (prInfo && prInfo.isCrossRepository && prInfo.headRepository && prInfo.headRepositoryOwner) {
              const forkOwner = prInfo.headRepositoryOwner.login
              const forkName = prInfo.headRepository.name
              const remoteName = forkOwner

              // Check if remote already exists
              const remotes = (await $`git remote`.nothrow().text()).trim()
              if (!remotes.split("\n").includes(remoteName)) {
                await $`git remote add ${remoteName} https://github.com/${forkOwner}/${forkName}.git`.nothrow()
                UI.println(`Added fork remote: ${remoteName}`)
              }

              // Set upstream to the fork so pushes go there
              const headRefName = prInfo.headRefName
              await $`git branch --set-upstream-to=${remoteName}/${headRefName} ${localBranchName}`.nothrow()
            }
          }
        }

        UI.println(`Successfully checked out PR #${prNumber} as branch '${localBranchName}'`)
        UI.println()
        UI.println("Starting openscience...")
        UI.println()

        const { spawn } = await import("child_process")
        // This same program, not the `openscience` on PATH: that one is a script
        // that looks for `node` on the user's PATH, where the project may be first.
        // From source, Bun would also run what the pull request's bunfig.toml names.
        const source = (file: string) => fileURLToPath(new URL(file, import.meta.url))
        const entry = isSourceRuntime()
          ? [
              ...process.execArgv,
              `--config=${source("../../../bunfig.toml")}`,
              "--no-env-file",
              source("../../bootstrap.ts"),
            ]
          : []
        const openscienceProcess = spawn(process.execPath, entry, {
          stdio: "inherit",
          cwd: process.cwd(),
          env: HostPrograms.environment(process.env),
        })

        await new Promise<void>((resolve, reject) => {
          openscienceProcess.on("exit", (code) => {
            if (code === 0) resolve()
            else reject(new Error(`openscience exited with code ${code}`))
          })
          openscienceProcess.on("error", reject)
        })
      },
    })
  },
})
