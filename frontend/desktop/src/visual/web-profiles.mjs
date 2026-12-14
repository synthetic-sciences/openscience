// A profile is a fixed identifier. No credentials, browser imports or paths
// cross the renderer bridge. The legacy profile keeps its original names.
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const profiles = ["default", "personal", "work", "institution"]

export function partitionName(profile) {
  if (profile === "temporary") return "openscience-web-temporary"
  if (!profiles.includes(profile)) throw new Error("Unknown browser profile.")
  return profile === "default" ? "openscience-web" : "openscience-web-" + profile
}

function selection(file) {
  // A damaged selection must never silently open another identity's cookies.
  let fd
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return "default"
    if (!stat.isFile() || stat.size > 32) return "temporary"
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const name = fs.readFileSync(fd, "utf8")
    return profiles.includes(name) ? name : "temporary"
  } catch {
    return "temporary"
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** Called once per process, after prepareWebProfile secures the parent folders. */
export function browserProfiles(userData) {
  const root = path.join(userData, "web-state")
  const file = path.join(root, "selected-profile")
  const active = selection(file)
  const state = (profile) => (profile === "default" ? root : path.join(root, "profile-" + profile))
  const directory = state(active)
  const partition = path.join(userData, "Partitions", partitionName(active))
  for (const folder of [directory, partition]) {
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error("Browser profile storage is unavailable.")
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.chmodSync(directory, 0o700)
  const signIns = path.join(directory, "signins.json")
  const record = fs.lstatSync(signIns, { throwIfNoEntry: false })
  if (record && !record.isFile()) throw new Error("Browser profile sign-ins are unavailable.")

  let next = active === "temporary" ? undefined : active
  return {
    userData,
    active,
    signIns,
    get next() {
      return next
    },
    select(name) {
      if (!profiles.includes(name)) throw new Error("Unknown browser profile.")
      const temp = file + "." + randomUUID()
      try {
        fs.writeFileSync(temp, name, { flag: "wx", mode: 0o600 })
        fs.renameSync(temp, file)
        next = name
      } catch {
        throw new Error("Could not save the browser profile. Check that OpenScience can write its settings.")
      } finally {
        fs.rmSync(temp, { force: true })
      }
    },
    // Conversation deletion must remove its saved links even in inactive
    // profiles. Never open their sign-in records or follow directory links.
    otherDirectories() {
      return profiles
        .filter((name) => name !== active)
        .map(state)
        .filter((dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    },
  }
}
