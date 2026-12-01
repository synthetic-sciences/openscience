import { Global } from "../../../global"
import { bootstrap } from "../../bootstrap"
import { cmd } from "../cmd"
import { ConfigCommand } from "./config"
import { FileCommand } from "./file"
import { LSPCommand } from "./lsp"
import { RipgrepCommand } from "./ripgrep"
import { ScrapCommand } from "./scrap"
import { SkillCommand, SkillUsageCommand } from "./skill"
import { SnapshotCommand } from "./snapshot"
import { AgentCommand } from "./agent"
import { CapabilityCanaryCommand } from "./capability-canary"
import { AuditCommand } from "./audit"
import { LegacyImportCommand } from "./legacy-import"

export const DebugCommand = cmd({
  command: "debug",
  describe: "debugging and troubleshooting tools",
  builder: (yargs) =>
    yargs
      .command(ConfigCommand)
      .command(LSPCommand)
      .command(RipgrepCommand)
      .command(FileCommand)
      .command(ScrapCommand)
      .command(SkillCommand)
      .command(SkillUsageCommand)
      .command(SnapshotCommand)
      .command(AgentCommand)
      .command(CapabilityCanaryCommand)
      .command(AuditCommand)
      .command(LegacyImportCommand)
      .command(PathsCommand)
      .command(
        cmd({
          command: "wait",
          describe: "wait indefinitely (for debugging)",
          async handler() {
            await bootstrap(process.cwd(), async () => {
              await new Promise((resolve) => setTimeout(resolve, 1_000 * 60 * 60 * 24))
            })
          },
        }),
      )
      .demandCommand(),
  async handler() {},
})

const PathsCommand = cmd({
  command: "paths",
  describe: "show global paths (data, config, cache, state)",
  async handler() {
    // dataTarget resolves the managed data-root link; print the path, not the promise.
    for (const [key, value] of Object.entries(Global.Path)) {
      console.log(key.padEnd(10), await value)
    }
  },
})
