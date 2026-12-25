import { $ } from "bun"
import * as fs from "fs/promises"
import os from "os"
import path from "path"
import { Config } from "../../src/config/config"
import { HostPrograms } from "../../src/process/host-programs"
import { Instance } from "../../src/project/instance"
import { ProjectTrust } from "../../src/project/trust"
import { Session } from "../../src/session"
import { Storage } from "../../src/storage/storage"

// Strip null bytes from paths (defensive fix for CI environment issues)
function sanitizePath(p: string): string {
  return p.replace(/\0/g, "")
}

type TmpDirOptions<T> = {
  git?: boolean
  config?: Partial<Config.Info>
  init?: (dir: string) => Promise<T>
  dispose?: (dir: string) => Promise<T>
}
export async function tmpdir<T>(options?: TmpDirOptions<T>) {
  const dirpath = sanitizePath(path.join(os.tmpdir(), "openscience-test-" + Math.random().toString(36).slice(2)))
  await fs.mkdir(dirpath, { recursive: true })
  if (options?.git) {
    await $`git init`.cwd(dirpath).quiet()
    // The runtime deliberately ignores the host's global Git config. Keep
    // synthetic repositories hermetic so commits still have an identity in
    // that sanitized environment and on runners without global Git settings.
    await $`git config user.name OpenScience`.cwd(dirpath).quiet()
    await $`git config user.email test@openscience.local`.cwd(dirpath).quiet()
    await $`git commit --allow-empty -m "root commit ${dirpath}"`.cwd(dirpath).quiet()
  }
  if (options?.config) {
    await Bun.write(
      path.join(dirpath, "openscience.json"),
      JSON.stringify({
        $schema: "https://syntheticsciences.ai/config.json",
        ...options.config,
      }),
    )
  }
  const extra = await options?.init?.(dirpath)
  const realpath = sanitizePath(await fs.realpath(dirpath))
  const result = {
    [Symbol.asyncDispose]: async () => {
      await options?.dispose?.(dirpath)
      await fs.rm(dirpath, { recursive: true, force: true })
    },
    path: realpath,
    extra: extra as T,
  }
  return result
}

/** Forget every project opened so far. OpenScience starts no program from a known
 * project, so after a test that opens /tmp, no program in a tmpdir would start. */
export async function forgetProjects() {
  for (const key of await Storage.list(["project"])) await Storage.remove(key)
  HostPrograms.reset()
}

export async function trustProject() {
  const status = await ProjectTrust.status(Instance.project)
  if (status.canExecuteProjectCode) return status
  return ProjectTrust.update(Instance.project, {
    trusted: true,
    root: status.root,
  })
}

export async function executionSession() {
  await trustProject()
  return Session.create({})
}

/** Explicitly opt a containment test into the machine-wide sandbox and restore
 * the prior policy afterward. */
export async function sandboxedExecution() {
  const previous = await Config.trustedSandbox()
  await Config.setSandbox({ enabled: true, onUnavailable: "error" })
  return {
    async [Symbol.asyncDispose]() {
      await Config.setSandbox(previous)
    },
  }
}

/** Lifecycle fixtures still exercise durable OS ownership on hosts without a
 * filesystem sandbox, after explicitly selecting the supported Full access mode. */
export async function fullAccessExecution() {
  const previous = (await Config.getGlobal()).sandbox
  await Config.setSandbox({ enabled: false })
  return {
    async [Symbol.asyncDispose]() {
      await Config.unsetGlobal(["sandbox"])
      if (previous !== undefined) await Config.setSandbox(previous)
    },
  }
}
