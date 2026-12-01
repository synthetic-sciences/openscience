import { CurationQueue } from "./queue"
import { isDeepStrictEqual } from "node:util"

const help = `bun run eval:curate <private.sqlite> <command>

  add <candidate.json>
  list
  review <id> <revision> <approved|excluded|needs_changes> <reason> [--checked]
  withdraw <id> <grant>
  export
  verify <export.json>`

const [store, command, ...args] = process.argv.slice(2)
if (!store || !command || store === "--help" || command === "--help") {
  console.log(help)
} else {
  process.umask(0o077)
  const queue = new CurationQueue(store)
  try {
    if (command === "add" && args.length === 1) queue.add(await Bun.file(args[0]).json())
    else if (command === "list" && !args.length) console.log(JSON.stringify(queue.list(), null, 2))
    else if (command === "review" && (args.length === 4 || (args.length === 5 && args[4] === "--checked")))
      queue.decide(args[0], args[1], args[2], args[3], args[4] === "--checked")
    else if (command === "withdraw" && args.length === 2) queue.withdraw(args[0], args[1])
    else if (command === "export" && !args.length) console.log(JSON.stringify(queue.dataset(), null, 2))
    else if (command === "verify" && args.length === 1) {
      if (!isDeepStrictEqual(await Bun.file(args[0]).json(), queue.dataset()))
        throw new Error("The export is stale or was modified. Generate the current approved dataset.")
      console.log("Verified current approved dataset.")
    } else throw new Error(help)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    queue.close()
  }
}
