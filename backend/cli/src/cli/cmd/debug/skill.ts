import z from "zod"
import { skillActivity } from "../../../skill/activity"
import { EOL } from "os"
import { Skill } from "../../../skill"
import { bootstrap } from "../../bootstrap"
import { cmd } from "../cmd"

export const SkillCommand = cmd({
  command: "skill",
  describe: "list all available skills",
  builder: (yargs) => yargs,
  async handler() {
    await bootstrap(process.cwd(), async () => {
      const skills = await Skill.all()
      process.stdout.write(JSON.stringify(skills, null, 2) + EOL)
    })
  },
})

export const SkillUsageCommand = cmd({
  command: "skill-usage <sessions..>",
  describe: "summarize skill loads, repeated loads and task outcomes from selected local task trees",
  builder: (yargs) =>
    yargs
      .positional("sessions", { type: "string", array: true, demandOption: true })
      .option("grades", {
        type: "string",
        description: "Optional JSON map from the selected root IDs to passed or failed",
      }),
  async handler(args) {
    const grades = args.grades
      ? z.record(z.string(), z.enum(["passed", "failed"])).parse(await Bun.file(args.grades).json())
      : {}
    await bootstrap(process.cwd(), async () => {
      const report = await skillActivity(args.sessions, grades)
      process.stdout.write(JSON.stringify(report, null, 2) + EOL)
    })
  },
})
