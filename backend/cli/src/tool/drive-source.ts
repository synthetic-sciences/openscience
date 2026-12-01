import z from "zod"
import { DriveVersion } from "@synsci/util/drive-source"
import { Drive } from "@/research/drive"
import { Tool } from "./tool"

export const DriveSourceTool = Tool.define("drive_source", {
  description:
    "List files a person selected for this project, or read a selected revision. A read rechecks the current Drive permission. Cite the returned version link when using the source.",
  parameters: z.object({
    action: z.enum(["list", "read"]),
    selection: z.string().uuid().optional(),
    version: DriveVersion.optional(),
  }),
  async execute(params, ctx) {
    if (params.action === "list") {
      const sources = await Drive.list()
      return {
        title: "Project Drive files",
        output: JSON.stringify(sources.map(({ title, selection, version }) => ({ title, selection, version }))),
        metadata: { truncated: false } as Record<string, unknown>,
      }
    }
    if (!params.selection || !params.version)
      throw new Error("Pass a selection and version from the project Drive file list.")
    await ctx.ask({
      permission: "drive_source",
      patterns: [params.selection],
      always: [params.selection],
      metadata: { selection: params.selection, version: params.version },
    })
    const result = await Drive.read(params.selection, params.version, ctx.abort)
    const text = /^(?:text\/|application\/(?:json|xml|yaml)\b)/.test(result.mime)
    const citation = "[Drive version " + params.version + "](#drive-" + params.selection + "-" + params.version + ")"
    const excerpt = text ? result.bytes.toString("utf8", 0, 24000) : undefined
    const truncated = text && result.bytes.length > 24000
    return {
      title: result.source.title,
      output: [
        result.source.title,
        citation,
        result.source.url,
        "SHA-256 " + result.sha256,
        excerpt ?? "Binary file. Open the version link to download the verified file.",
        truncated ? "Text clipped at 24,000 bytes." : "",
      ]
        .filter(Boolean)
        .join("\n"),
      metadata: { source: result.source, sha256: result.sha256, mime: result.mime, truncated } as Record<
        string,
        unknown
      >,
    }
  },
})
