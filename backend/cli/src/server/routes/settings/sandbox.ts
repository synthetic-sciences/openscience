import { Hono } from "hono"
import { validator } from "hono-openapi"
import z from "zod"
import { lazy } from "@synsci/util/lazy"
import { Log } from "../../../util/log"
import { Config } from "../../../config/config"
import { Sandbox } from "../../../sandbox/sandbox"
import { GitBash } from "../../../shell/git-bash"

const log = Log.create({ service: "settings-sandbox" })

const PatchSchema = z.object({
  enabled: z.boolean().optional(),
  network: z.enum(["allow", "deny", "allowlist"]).optional(),
  allowWrite: z.array(z.string().trim().min(1).max(4096)).max(64).optional(),
  onUnavailable: z.enum(["warn", "error", "allow"]).optional(),
  requireProjectTrust: z.boolean().optional(),
})

async function currentConfig() {
  // Read the trusted (global + managed) policy directly — the same source the
  // bash tool enforces — rather than Config.get(), which needs an Instance
  // context this route is mounted before and would otherwise always throw → {}.
  return (await Config.trustedSandbox().catch(() => undefined)) ?? {}
}

const payload = async () => ({
  config: await currentConfig(),
  status: Sandbox.describe(),
  shell: Sandbox.shell(),
  warning: Sandbox.warning(),
})

/**
 * Execution-sandbox settings for the workspace GUI. The SPA can neither detect
 * the OS backend nor spawn a probe itself, so the server — which runs the
 * commands — reports availability, persists the config, and runs the empirical
 * self-test on its behalf. Mirrors the `openscience sandbox` CLI.
 */
export const SandboxSettingsRoutes = lazy(() =>
  new Hono()
    // Current config + backend availability.
    .get("/", async (c) => c.json(await payload()))

    // Persist a partial config patch (machine-wide / global).
    .put("/", validator("json", PatchSchema), async (c) => {
      const patch = c.req.valid("json")
      const roots = patch.allowWrite?.map((value) => ({ value, canonical: Sandbox.writableGrant(value) }))
      const invalid = roots?.find((value) => !value.canonical)
      if (invalid) return c.json({ error: `Writable sandbox path is invalid or over-broad: ${invalid.value}` }, 400)
      const next = {
        ...patch,
        ...(roots ? { allowWrite: [...new Set(roots.map((value) => value.canonical!))] } : {}),
      }
      log.info("updating sandbox config", { keys: Object.keys(patch) })
      await Config.setSandbox(next)
      return c.json(await payload())
    })

    // Windows: install a Git Bash that works in the sandbox.
    .post("/setup", async (c) => {
      if (Sandbox.backend() !== "mxc") return c.json({ error: "The sandbox of this computer needs no setup" }, 400)
      try {
        if (!Sandbox.shell()?.ok) await GitBash.install()
      } catch (error) {
        log.error("could not install Git Bash", { error })
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 502)
      }
      return c.json(await payload())
    })

    // Run the empirical containment self-test.
    .post("/test", async (c) => c.json(await Sandbox.selfTest())),
)
