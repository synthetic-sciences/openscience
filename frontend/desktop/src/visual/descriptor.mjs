import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"

let helper
const queue = []
let active = 0

// The packaged CLI already contains the platform FFI. Send an inherited
// descriptor, not a path for a second open. Bound work even for a visual
// which requests hundreds of assets at once.
async function inspect(binary, fd) {
  if (queue.length >= 64) throw new Error("Too many pending file checks")
  if (active >= 4) await new Promise((resume) => queue.push(resume))
  else active++
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(binary, ["__openscience_desktop_file_path__"], {
        stdio: [fd, "pipe", "ignore"],
        windowsHide: true,
        timeout: 5000,
        killSignal: "SIGKILL",
        cwd: path.dirname(binary),
        env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      })
      let output = ""
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk) => {
        output += chunk
        if (output.length > 131072) child.kill("SIGKILL")
      })
      child.on("error", reject)
      child.on("close", (code) => {
        if (code === 0) {
          try {
            const name = JSON.parse(output)
            if (typeof name === "string" && path.isAbsolute(name)) return resolve(name)
          } catch {}
        }
        reject(new Error("The open file could not be verified"))
      })
    })
  } finally {
    const next = queue.shift()
    if (next) next()
    else active--
  }
}

export async function enableFileChecks(binary) {
  if (process.platform === "linux") return true
  if (!binary || !["darwin", "win32"].includes(process.platform)) return false
  const real = await fs.realpath(binary)
  const file = await fs.open(real, "r")
  try {
    if ((await inspect(real, file.fd)) !== real) return false
    helper = real
    return true
  } finally {
    await file.close()
  }
}

export function nativeFileChecks() {
  return process.platform !== "linux" && Boolean(helper)
}

export async function fdPath(handle) {
  if (process.platform === "linux") return fs.readlink("/proc/self/fd/" + handle.fd)
  if (!helper) throw new Error("File verification unavailable")
  return inspect(helper, handle.fd)
}

// Windows treats device names, trailing dots and alternate streams specially.
// Refuse ambiguous components before asking the OS to open anything.
export function regularName(name) {
  return !(
    /[<>:"|?*\x00-\x1f]|[ .]$/.test(name) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)
  )
}
