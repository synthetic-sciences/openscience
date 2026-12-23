import path from "node:path"
import z from "zod"
import { GitOutput } from "@/util/git-output"
import type { Experiments } from "."

/** The replay recipe contains only source identities and explicitly declared inputs.
 * Each execution still goes through the study's normal compute and budget checks. */
export namespace StudyReplay {
  const sha = z.string().regex(/^[a-f0-9]{64}$/)
  const relative = z
    .string()
    .min(1)
    .max(2_000)
    .refine(
      (value) =>
        !path.isAbsolute(value) &&
        !path.win32.isAbsolute(value) &&
        !value.split(/[\\/]/).includes("..") &&
        !value.includes("\0"),
      "Use a path relative to the command's working directory",
    )
  export const Input = z.object({ path: relative, role: z.enum(["code", "data", "environment"]) })
  const recorded = Input.extend({ sha256: sha, size: z.number().int().nonnegative() })
  const settings = z.object({
    command: z.string().min(1).max(20_000),
    target: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("local") }),
      z.object({ kind: z.literal("ssh"), host_id: z.string() }),
      z.object({ kind: z.literal("modal"), gpu: z.string().optional() }),
    ]),
    image: z.string().optional(),
    packages: z.array(z.string()).optional(),
    gpu: z.string().optional(),
    artifacts: z.array(z.string()).optional(),
    uploads: z.array(z.string()).optional(),
    model: z.string().optional(),
  })
  export const Recipe = z.object({
    settings,
    inputs: recorded.array().max(100),
    git: z
      .object({
        commit: z.string().regex(/^[a-f0-9]{40,64}$/),
        trackedDiffSha256: sha,
        changedFiles: z.array(z.string()).optional(),
      })
      .optional(),
    config: z.record(z.string(), z.unknown()),
    missing: z.array(z.string()),
  })
  export type Recipe = z.infer<typeof Recipe>
  const outcome = z.object({
    metrics: z.record(z.string(), z.number()),
    outputs: z.array(z.object({ label: z.string(), sha256: sha })),
  })
  export const Manifest = z.object({
    format: z.literal("openscience.study-replay.v1"),
    runID: z.string().min(1),
    replayOf: z.string().optional(),
    recipe: Recipe,
    outcome,
  })
  export type Manifest = z.infer<typeof Manifest>

  async function git(cwd: string) {
    const commit = await GitOutput.text(["rev-parse", "--verify", "HEAD"], cwd)
    if (!commit) return
    // A project's own fsmonitor command never runs for this read.
    const diff = await GitOutput.run(
      [
        "-c",
        "core.fsmonitor=false",
        "diff",
        "--ignore-submodules=dirty",
        "--submodule=short",
        "--no-ext-diff",
        "--binary",
        "HEAD",
        "--",
        ".",
      ],
      cwd,
      {
        maxBytes: 4 * 1024 * 1024,
      },
    )
    if (diff.code !== 0 || diff.timedOut || diff.truncated) return
    const names = await GitOutput.run(
      [
        "-c",
        "core.fsmonitor=false",
        "diff",
        "--ignore-submodules=dirty",
        "--name-only",
        "--relative",
        "-z",
        "HEAD",
        "--",
        ".",
      ],
      cwd,
    )
    return {
      commit,
      trackedDiffSha256: new Bun.CryptoHasher("sha256").update(diff.bytes).digest("hex"),
      changedFiles:
        names.code === 0 && !names.timedOut && !names.truncated
          ? names.bytes.toString().split("\0").filter(Boolean)
          : undefined,
    }
  }

  async function fingerprint(cwd: string, input: z.infer<typeof Input>, sessionID: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const { File } = await import("@/file")
    const source = await File.rawSource(path.resolve(cwd, relative.parse(input.path)), { sessionID })
    const digest = new Bun.CryptoHasher("sha256")
    try {
      for await (const chunk of source.stream()) {
        signal.throwIfAborted()
        digest.update(chunk)
      }
      return { ...input, size: source.size, sha256: digest.digest("hex") }
    } finally {
      await source.close()
    }
  }

  export async function capture(input: {
    cwd: string
    sessionID: string
    signal: AbortSignal
    settings: z.infer<typeof settings>
    config: Record<string, unknown>
    inputs: z.infer<typeof Input>[]
  }): Promise<Recipe> {
    const files: Recipe["inputs"] = []
    for (const file of input.inputs) files.push(await fingerprint(input.cwd, file, input.sessionID, input.signal))
    const code = await git(input.cwd)
    return {
      settings: input.settings,
      config: input.config,
      inputs: files,
      git: code,
      missing: [
        ...(!code ? ["Git revision and tracked changes were unavailable in the execution directory."] : []),
        ...(!files.some((x) => x.role === "data") ? ["No dataset files were declared."] : []),
        ...(!files.some((x) => x.role === "code") ? ["No individual code files were declared."] : []),
        ...(!files.some((x) => x.role === "environment") && !input.settings.image
          ? ["No environment lockfile or runtime image was declared."]
          : []),
        ...(!input.settings.model ? ["The experiment did not declare a model version."] : []),
        ...(input.config.seed === undefined ? ["The experiment did not declare a seed."] : []),
      ],
    }
  }

  export async function preflight(manifest: Manifest, cwd: string, sessionID: string, signal: AbortSignal) {
    const issues: string[] = []
    const recipe = manifest.recipe
    if (!recipe.git && !recipe.inputs.some((x) => x.role === "code"))
      issues.push("The original run has no verifiable code input.")
    if (recipe.git) {
      const current = await git(cwd)
      if (current?.commit !== recipe.git.commit)
        issues.push(`Expected Git revision ${recipe.git.commit}, found ${current?.commit ?? "unavailable"}.`)
      if (current?.trackedDiffSha256 !== recipe.git.trackedDiffSha256)
        issues.push("Tracked changes differ from the original run.")
    }
    for (const file of recipe.inputs) {
      const checked = await fingerprint(cwd, { path: file.path, role: file.role }, sessionID, signal).catch(
        (cause: unknown) => {
          signal.throwIfAborted()
          issues.push(`${file.path}: ${cause instanceof Error ? cause.message : "unavailable"}`)
        },
      )
      if (checked && checked.sha256 !== file.sha256) issues.push(`${file.path}: content differs from the original run.`)
    }
    return { ready: issues.length === 0, issues, missing: recipe.missing }
  }

  export function outcomeOf(run: Experiments.Run): z.infer<typeof outcome> {
    return {
      metrics: Object.fromEntries(
        Object.entries(run.summary).filter(
          (item): item is [string, number] => typeof item[1] === "number" && Number.isFinite(item[1]),
        ),
      ),
      outputs:
        run.provenance?.outputs.items
          .filter((item) => item.kind === "artifact" || item.kind === "checkpoint")
          .map((item) => ({ label: item.label, sha256: item.sha256 })) ?? [],
    }
  }

  export function compare(original: z.infer<typeof outcome>, current: z.infer<typeof outcome>) {
    const left = new Map(original.outputs.map((x) => [x.label, x.sha256]))
    const right = new Map(current.outputs.map((x) => [x.label, x.sha256]))
    return {
      metrics: [...new Set([...Object.keys(original.metrics), ...Object.keys(current.metrics)])].map((key) => ({
        key,
        original: original.metrics[key] ?? null,
        replay: current.metrics[key] ?? null,
        delta:
          original.metrics[key] !== undefined && current.metrics[key] !== undefined
            ? current.metrics[key] - original.metrics[key]
            : null,
      })),
      outputs: [...new Set([...left.keys(), ...right.keys()])].map((label) => ({
        label,
        original: left.get(label) ?? null,
        replay: right.get(label) ?? null,
        match: left.has(label) && left.get(label) === right.get(label),
      })),
    }
  }
}
