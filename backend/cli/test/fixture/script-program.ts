import fs from "node:fs/promises"
import path from "node:path"

const windows = process.platform === "win32"

/** The program for a script outside the project. Bun asks for write access to the folder of a script,
 * which the Windows sandbox refuses for a folder that is only readable. */
export const scriptRuntime = (windows && Bun.which("node")) || process.execPath

/**
 * Writes a language server that a test can start by the path it returns. The server records what it
 * sees (`environment`: the variables, or "absent"; `pid`; `escaped`: a write outside the project),
 * then answers as the fake server. Windows starts a .cmd file, not a file with a "#!" line.
 */
export async function lspProgram(
  file: string,
  record: { environment: { file: string; names: string[] }; escaped?: string; pid?: string },
) {
  const script = path.join(path.dirname(file), "fake-lsp-server.js")
  const probe = `const record = ${JSON.stringify(record)}
const write = (file, text) => {
  try {
    if (file) require("node:fs").writeFileSync(file, text)
  } catch {}
}
write(record.escaped, "escaped")
write(record.pid, String(process.pid))
write(record.environment.file, record.environment.names.map((name) => process.env[name] || "absent").join("|"))
`
  await fs.writeFile(
    script,
    probe + (await fs.readFile(path.join(import.meta.dir, "lsp", "fake-lsp-server.js"), "utf8")),
  )
  const program = windows ? `${file}.cmd` : file
  await fs.writeFile(
    program,
    windows ? `@"${scriptRuntime}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${scriptRuntime}" "${script}" "$@"\n`,
    { mode: 0o700 },
  )
  return program
}
