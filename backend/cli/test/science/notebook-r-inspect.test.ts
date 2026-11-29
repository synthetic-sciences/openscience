import { expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { rInspectReply } from "../../src/science/notebook/variables"

// Runs the R kernel's real inspector under Rscript, so its output format is checked
// against R itself rather than a hand-written fixture.
const rscript = Bun.which("Rscript")

function inspector() {
  const src = fs.readFileSync(path.join(import.meta.dir, "../../src/tool/rkernel.ts"), "utf8")
  const marker = "const KERNEL_SCRIPT = `"
  const start = src.indexOf(marker) + marker.length
  const script = new Function("return `" + src.slice(start, src.indexOf("`", start)) + "`")() as string
  return script.slice(script.indexOf(".openscience_inspect <- function"), script.indexOf('con <- file("stdin")'))
}

test.skipIf(!rscript)("the R inspector reports scalars, vectors, factors and S4 objects, not only data frames", () => {
  const code = [
    inspector(),
    'df <- data.frame(group = c("a", "b", "c"), height = c(3.1, 4.2, 5.0))',
    "cutoff <- 4",
    'f <- factor(c("x", "y"))',
    'setClass("P", representation(x = "numeric")); p <- new("P", x = 1)',
    "g <- function() 1",
    ".openscience_inspect('t')",
  ].join("\n")
  const out = Bun.spawnSync([rscript!, "-e", code]).stdout.toString()
  const body = out.split("__OPENSCIENCE_R_INSPECT_START__\n")[1]!.split("\n__OPENSCIENCE_R_INSPECT_END__")[0]!
  expect(rInspectReply(body)).toEqual({
    df: "data.frame 3×2",
    cutoff: "numeric len 1",
    f: "factor len 2",
    p: "P",
  })
})
