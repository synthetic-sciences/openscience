import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { marked, Renderer } from "marked"
import z from "zod"
import { Config } from "../config/config"
import { OpenScience } from "../openscience"
import { AuthoritySignal } from "../project/authority-signal"
import { Instance } from "../project/instance"
import { ProjectTrust } from "../project/trust"
import { ExecutionAuthority } from "../project/execution"
import { Sandbox } from "../sandbox/sandbox"
import { CommandRuntime } from "../science/command/registry"
import { Shell } from "../shell/shell"
import { Filesystem } from "../util/filesystem"
import { escapeHtml } from "../util/html"
import { NativeTex } from "./native-tex"
import { PublicationReview } from "./review"
import { SafeFileIO } from "./safe-io"
import { Log } from "../util/log"
import { HostPrograms } from "@/process/host-programs"

export namespace PublicationFile {
  const log = Log.create({ service: "file.publication" })

  type TestHooks = {
    timeoutMs?: number
    job?: (path: string) => void
    afterForcedTermination?: () => void | Promise<void>
  }

  const hooks = { value: undefined as TestHooks | undefined }

  /** Deterministic process-lifecycle barriers for publication tests. */
  export function testing(input: TestHooks) {
    if (!process.env.OPENSCIENCE_TEST_HOME) throw new Error("PublicationFile test hooks are disabled outside tests")
    const prior = hooks.value
    hooks.value = input
    return {
      [Symbol.dispose]() {
        if (hooks.value === input) hooks.value = prior
      },
    }
  }

  export type Authority = PublicationReview.Authority & {
    write(file: string): Promise<string>
  }

  export const Format = z.enum(["html", "pdf", "docx", "latex", "pptx"])
  export type Format = z.infer<typeof Format>

  export const Input = z
    .object({
      path: z.string().trim().min(1).max(4_000),
      format: Format,
      readiness: z.enum(["draft", "reviewed"]).default("draft"),
      review_id: z.string().startsWith("review_").optional(),
    })
    .superRefine((input, context) => {
      if (input.readiness !== "reviewed" || input.review_id) return
      context.addIssue({
        code: "custom",
        path: ["review_id"],
        message: "Exporting preflight-checked bytes requires a finalized publication preflight report",
      })
    })
  export type Input = z.input<typeof Input>

  export const Capabilities = z.object({
    pandoc: z.boolean(),
    native_tex: z.object({ available: z.boolean(), message: z.string().optional() }).optional(),
    pdf_engine: z.string().optional(),
    formats: z.record(Format, z.boolean()),
  })
  export type Capabilities = z.infer<typeof Capabilities>

  export const Result = z.object({
    path: z.string(),
    format: Format,
    size: z.number().int().nonnegative(),
    created_at: z.string(),
    engine: z.string(),
    readiness: z.enum(["draft", "reviewed"]),
    review_id: z.string().optional(),
  })
  export type Result = z.infer<typeof Result>

  const extensions: Record<Format, string> = {
    html: "html",
    pdf: "pdf",
    docx: "docx",
    latex: "tex",
    pptx: "pptx",
  }

  const exportTimeoutMs = 120_000
  const diagnosticLimit = 64 * 1024
  const sourceLimit = 32 * 1024 * 1024
  const outputLimit = 256 * 1024 * 1024

  export async function capabilities(): Promise<Capabilities> {
    const options = { PATH: HostPrograms.userPath() }
    const pandoc = Boolean(Bun.which("pandoc", options))
    const pdf =
      Bun.which("xelatex", options) ?? Bun.which("pdflatex", options) ?? Bun.which("typst", options) ?? undefined
    const reason = NativeTex.unavailable()
    return Capabilities.parse({
      native_tex: { available: !reason, message: reason },
      pandoc,
      pdf_engine: pdf ? path.basename(pdf) : undefined,
      formats: {
        html: true,
        pdf: pandoc && Boolean(pdf),
        docx: pandoc,
        latex: pandoc,
        pptx: pandoc,
      },
    })
  }

  export async function render(root: string, input: Input, authority?: Authority): Promise<Result> {
    const parsed = Input.parse(input)
    const requested = resolve(root, parsed.path)
    const source = authority ? await authority.read(requested) : requested
    const extension = path.extname(source).toLowerCase()
    const native = extension === ".tex" || extension === ".latex"
    if (native && (parsed.format !== "pdf" || parsed.readiness !== "draft")) {
      throw new Error("Native TeX documents support draft PDF builds")
    }
    if (!native && ![".md", ".markdown"].includes(extension)) {
      throw new Error("Publication export currently requires a Markdown report")
    }
    if (!(await Filesystem.containsCanonical(root, source))) {
      throw new Error("Publication path escapes the project directory")
    }
    const snapshot = await SafeFileIO.optional(source, { maxBytes: sourceLimit })
    if (!snapshot) throw new Error(`Report not found: ${parsed.path}`)
    const markdown = snapshot.bytes.toString("utf8")
    const artifactHash = hash(snapshot.bytes)
    const review =
      parsed.readiness === "reviewed"
        ? await PublicationReview.assertReady(source, parsed.review_id!, artifactHash, authority)
        : undefined
    const support = await capabilities()
    if (native && !support.native_tex?.available)
      throw new NativeTex.BuildError({ message: support.native_tex?.message ?? "Native TeX builds are unavailable" })
    if (!native && !support.formats[parsed.format]) {
      throw new Error(
        parsed.format === "pdf"
          ? "PDF export requires Pandoc and a local TeX or Typst engine"
          : `${parsed.format.toUpperCase()} export requires Pandoc`,
      )
    }
    // Tool-backed publication runs project-controlled Markdown, TeX and local
    // resource bytes through host executables. Do not create even the export
    // directory until the user has explicitly trusted that project.
    if (parsed.format !== "html") {
      await ProjectTrust.require(Instance.project, "publication_export")
    }

    const folder = path.join(root, "exports")
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 17)
    const nonce = crypto.randomUUID().slice(0, 8)
    const stem =
      path
        .basename(source, path.extname(source))
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "report"
    const relative = path.join(
      "exports",
      `${stem}-${stamp.slice(0, 8)}-${stamp.slice(8)}-${nonce}.${extensions[parsed.format]}`,
    )
    const requestedTarget = path.join(root, relative)
    const target = authority ? await authority.write(requestedTarget) : requestedTarget
    if (target !== requestedTarget) throw new Error("Publication output path changed during authorization")
    const verify = async () => {
      if (!authority) return
      const [currentSource, currentTarget] = await Promise.all([authority.read(source), authority.write(target)])
      if (currentSource !== source || currentTarget !== target) {
        throw new Error("Publication filesystem authority changed while the export was running")
      }
    }
    const resultPath =
      authority && !Filesystem.contains(Instance.directory, target) ? target : relative.split(path.sep).join("/")
    if (parsed.format === "html") {
      const renderer = new Renderer()
      renderer.html = ({ text }) => escapeHtml(text)
      renderer.link = ({ href, title, tokens }) => {
        const content = renderer.parser.parseInline(tokens)
        const target = safe(href, false)
        if (!target) return content
        const hint = title ? ` title="${escapeHtml(title)}"` : ""
        return `<a href="${escapeHtml(target)}"${hint}>${content}</a>`
      }
      renderer.image = ({ href, title, text }) => {
        const target = safe(href, true)
        if (!target) return escapeHtml(text)
        const hint = title ? ` title="${escapeHtml(title)}"` : ""
        return `<img src="${escapeHtml(target)}" alt="${escapeHtml(text)}"${hint}>`
      }
      const body = await marked.parse(markdown, { gfm: true, renderer })
      const base = `${path.relative(folder, path.dirname(source)).split(path.sep).join("/") || "."}/`
      const title = path.basename(source, path.extname(source))
      const document = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: https: http:; style-src 'unsafe-inline'; font-src 'self' data:">
  <base href="${escapeHtml(base)}">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; line-height: 1.65; }
    body { max-width: 860px; margin: 0 auto; padding: 48px 28px 80px; color: #20211f; background: #fbfbf8; }
    h1, h2, h3 { line-height: 1.2; letter-spacing: -0.02em; }
    h1 { font-size: 2.25rem; margin-bottom: 1.5rem; }
    h2 { margin-top: 2.5rem; border-bottom: 1px solid #d8d8d0; padding-bottom: .35rem; }
    a { color: #315f8c; }
    img { display: block; max-width: 100%; height: auto; margin: 1.5rem auto; }
    table { width: 100%; border-collapse: collapse; margin: 1.5rem 0; }
    th, td { border: 1px solid #d8d8d0; padding: .55rem .7rem; text-align: left; }
    pre, code { font-family: ui-monospace, SFMono-Regular, monospace; background: #efefe9; border-radius: 4px; }
    pre { overflow: auto; padding: 1rem; }
    code { padding: .12rem .28rem; }
    pre code { padding: 0; }
    blockquote { margin-left: 0; padding-left: 1rem; border-left: 3px solid #a8aaa2; color: #555750; }
    @media print { body { max-width: none; padding: 0; background: #fff; } a { color: inherit; } }
    @media (prefers-color-scheme: dark) {
      body { color: #e6e6df; background: #191a18; }
      h2, th, td { border-color: #41433e; }
      pre, code { background: #292b27; }
      a { color: #8bb8e3; }
    }
  </style>
</head>
<body>
${body}
</body>
      </html>
`
      if (authority) {
        await AuthoritySignal.exclusive(async () => {
          await verify()
          await SafeFileIO.write(target, document)
        })
      } else {
        await SafeFileIO.write(target, document)
      }
      return Result.parse({
        path: resultPath,
        format: parsed.format,
        size: Buffer.byteLength(document),
        created_at: new Date().toISOString(),
        engine: "OpenScience Markdown",
        readiness: parsed.readiness,
        ...(review ? { review_id: review.id } : {}),
      })
    }
    // Keep both the immutable input snapshot and untrusted converter output in
    // a private, one-run directory. The sandbox sees the project read-only and
    // can write only here; host-side SafeFileIO performs the final no-follow,
    // no-overwrite install into exports after the child exits successfully.
    // macOS commonly exposes the temporary root through `/var` while its
    // physical spelling is `/private/var`. Keep every later no-follow check,
    // sandbox grant, and converter argument on the same canonical path.
    const job = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openscience-publication-")))
    hooks.value?.job?.(job)
    const snapshotFile = path.join(job, "source.md")
    const generatedFile = path.join(job, `result.${extensions[parsed.format]}`)
    let lifecycle:
      | {
          child: ChildProcess
          sandbox: ReturnType<typeof Sandbox.wrapArgv>
          command: string
          closed: boolean
          reaped: boolean
          reaping?: Promise<void>
        }
      | undefined
    let releaseRequested = false
    let releasePromise: Promise<void> | undefined
    const release = () =>
      (releasePromise ??= Promise.resolve().then(async () => {
        if (lifecycle) Sandbox.cleanup(lifecycle.sandbox)
        await fs.rm(job, { recursive: true, force: true })
      }))
    const requestRelease = async () => {
      releaseRequested = true
      if (!lifecycle || (lifecycle.closed && lifecycle.reaped)) await release()
    }

    try {
      await fs.chmod(job, 0o700)
      if (!native) await fs.writeFile(snapshotFile, snapshot.bytes, { flag: "wx", mode: 0o600 })
      const prepared = authority?.sessionID
        ? await ExecutionAuthority.require({
            projectID: Instance.project.id,
            sessionID: authority.sessionID,
            capability: "publication_export",
          })
        : undefined
      const launched = await AuthoritySignal.exclusive(async () => {
        // This final check shares the same interprocess lease as trust
        // revocation. Once spawn wins, the child is durably registered before
        // revocation can be acknowledged; if revocation wins, no child starts.
        await ProjectTrust.require(Instance.project, "publication_export")
        await verify()
        const current = authority?.sessionID
          ? await ExecutionAuthority.require({
              projectID: Instance.project.id,
              sessionID: authority.sessionID,
              capability: "publication_export",
            })
          : undefined
        if (prepared && current?.generation !== prepared.generation) {
          throw new Error("Publication execution authority changed while the converter was being prepared; retry it")
        }
        const toolPath = HostPrograms.userPath()
        const converter = native ? NativeTex.compiler() : Bun.which("pandoc", { PATH: toolPath })
        const pdfEngine =
          !native && parsed.format === "pdf"
            ? (Bun.which("xelatex", { PATH: toolPath }) ??
              Bun.which("pdflatex", { PATH: toolPath }) ??
              Bun.which("typst", { PATH: toolPath }))
            : undefined
        if (!converter)
          throw new Error(
            native
              ? "Install latexmk and pdfLaTeX to build a paper"
              : `${parsed.format.toUpperCase()} export requires Pandoc`,
          )
        if (!native && parsed.format === "pdf" && !pdfEngine) {
          throw new Error("PDF export requires Pandoc and a local TeX or Typst engine")
        }

        const args = native
          ? [
              "-norc",
              "-pdf",
              "-no-shell-escape",
              "-interaction=nonstopmode",
              "-halt-on-error",
              "-file-line-error",
              "-jobname=result",
              `-outdir=${job}`,
              "./" + path.basename(source),
            ]
          : [
              snapshotFile,
              "--standalone",
              `--resource-path=${path.dirname(source)}${path.delimiter}${root}`,
              "--output",
              generatedFile,
              ...(pdfEngine ? [`--pdf-engine=${pdfEngine}`] : []),
            ]
        const options = await Config.trustedSandbox()
        const sandbox = Sandbox.wrapArgv({
          file: converter,
          args,
          // Publication converters only need to read the manuscript and its
          // resources. They never receive write authority to the project.
          workspace: [],
          readable: [
            ...(authority?.scan === false ? [source] : [root]),
            ...(native && process.platform === "darwin" ? ["/usr/local/texlive", "/Library/TeX"] : []),
            ...(native && process.platform === "linux" ? ["/etc/texmf", "/var/lib/texmf", "/usr/local/texlive"] : []),
          ],
          extraWritable: [job],
          unreadable: OpenScience.kernelSensitivePaths(),
          options: native ? { enabled: true, onUnavailable: "error", network: "deny" } : options,
        })
        const wrapped = await CommandRuntime.wrap({
          file: sandbox.file,
          args: sandbox.args,
        })
        const detached = process.platform !== "win32"
        let child: ChildProcess
        try {
          child = spawn(wrapped.file, wrapped.args, {
            cwd: native ? path.dirname(source) : root,
            env: {
              ...OpenScience.kernelEnv(process.env),
              ...(native
                ? {
                    openin_any: "p",
                    openout_any: "p",
                    TEXMFVAR: path.join(job, "texmf-var"),
                    TEXMFCONFIG: path.join(job, "texmf-config"),
                  }
                : {}),
              HOME: job,
              XDG_CACHE_HOME: path.join(job, "cache"),
              XDG_CONFIG_HOME: path.join(job, "config"),
              XDG_DATA_HOME: path.join(job, "data"),
            },
            stdio: ["ignore", "pipe", "pipe"],
            detached,
          })
        } catch (error) {
          Sandbox.cleanup(sandbox)
          throw error
        }

        const output = completion(child, native)
        const stop = async () => {
          await Shell.killTree(child, { exited: () => stopped(child), detached })
          await hooks.value?.afterForcedTermination?.()
        }
        const registered = await CommandRuntime.start(
          {
            projectID: Instance.project.id,
            sessionID: authority?.sessionID ?? "publication",
            messageID: "publication",
            description: `Export ${path.basename(source)} as ${parsed.format.toUpperCase()}`,
            command: native ? "latexmk PDF build" : `pandoc ${parsed.format} export`,
          },
          child,
          stop,
          { authorityGeneration: current?.generation, windowsRelease: wrapped.release },
        ).catch(async (error) => {
          void output.catch(() => undefined)
          if (!stopped(child)) await stop()
          Sandbox.cleanup(sandbox)
          throw error
        })
        const safeStop = async () => {
          await CommandRuntime.stop(registered.id, registered.projectID, registered.sessionID)
        }
        return { child, output, registered, sandbox, stop: safeStop, pdfEngine, generation: current?.generation }
      })
      lifecycle = {
        child: launched.child,
        sandbox: launched.sandbox,
        command: launched.registered.id,
        closed: stopped(launched.child),
        reaped: false,
      }
      const reap = () => {
        const current = lifecycle
        if (!current || current.reaped) return Promise.resolve()
        if (current.reaping) return current.reaping
        current.reaping = CommandRuntime.settle(current.command)
          .then(async () => {
            current.reaped = true
            if (releaseRequested && current.closed) await release()
          })
          .finally(() => {
            if (!current.reaped) current.reaping = undefined
          })
        return current.reaping
      }
      const closed = () => {
        if (!lifecycle) return
        lifecycle.closed = true
        void reap().catch((error) => {
          log.error("late publication child reaping failed", {
            command: lifecycle?.command,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }
      launched.child.once("close", closed)
      launched.child.once("error", closed)
      if (stopped(launched.child)) {
        lifecycle.closed = true
        await reap()
      }

      const stop = async () => {
        await launched.stop()
        await reap()
      }
      const timeout = timeoutAfter(
        launched.child,
        stop,
        hooks.value?.timeoutMs ?? exportTimeoutMs,
        native ? "LaTeX" : "Pandoc",
      )
      const outcome = await Promise.race([launched.output, timeout.promise])
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        )
        .finally(timeout.cancel)
      if (stopped(launched.child) && !lifecycle.reaped) {
        await reap()
      }
      if ("error" in outcome) throw outcome.error
      const result = outcome.result
      if (result.code !== 0) {
        if (native)
          throw new NativeTex.BuildError(NativeTex.diagnostic(result.stdout + "\n" + result.stderr, source, root))
        throw new Error(result.stderr.trim() || result.stdout.trim() || `Pandoc exited with code ${result.code}`)
      }

      // Serialize the final artifact acceptance with trust mutation as well.
      // A converter result cannot be acknowledged after the project has been
      // revoked while it was running.
      const size = await AuthoritySignal.exclusive(async () => {
        await ProjectTrust.require(Instance.project, "publication_export")
        await verify()
        if (authority?.sessionID) {
          const current = await ExecutionAuthority.require({
            projectID: Instance.project.id,
            sessionID: authority.sessionID,
            capability: "publication_export",
          })
          if (current.generation !== launched.generation) {
            throw new Error("Publication execution authority changed before the converted artifact was accepted")
          }
        }
        if (native && hash((await SafeFileIO.read(source, { maxBytes: sourceLimit })).bytes) !== artifactHash) {
          throw new NativeTex.BuildError({
            message: "The root document changed during compilation. Rebuild to use the latest source.",
          })
        }
        const generated = await SafeFileIO.read(generatedFile, { maxBytes: outputLimit })
        await SafeFileIO.write(target, generated.bytes)
        return generated.bytes.length
      })
      return Result.parse({
        path: resultPath,
        format: parsed.format,
        size,
        created_at: new Date().toISOString(),
        engine: native
          ? "latexmk + pdfLaTeX"
          : parsed.format === "pdf"
            ? `pandoc + ${path.basename(launched.pdfEngine!)}`
            : "pandoc",
        readiness: parsed.readiness,
        ...(review ? { review_id: review.id } : {}),
      })
    } finally {
      // A child that somehow survives forced termination stays registered and
      // retains its sandbox/job directory for later durable reaping. Releasing
      // those paths while it is still alive would turn a timeout into an
      // authority escape. Normal exits clean synchronously here.
      await requestRelease()
    }
  }

  function stopped(child: ChildProcess) {
    return child.exitCode !== null || child.signalCode !== null
  }

  function completion(child: ChildProcess, tail: boolean) {
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk) => {
      if (tail) stdout = (stdout + String(chunk)).slice(-diagnosticLimit)
      else if (stdout.length < diagnosticLimit) stdout += String(chunk).slice(0, diagnosticLimit - stdout.length)
    })
    child.stderr?.on("data", (chunk) => {
      if (tail) stderr = (stderr + String(chunk)).slice(-diagnosticLimit)
      else if (stderr.length < diagnosticLimit) stderr += String(chunk).slice(0, diagnosticLimit - stderr.length)
    })
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }))
    })
  }

  function timeoutAfter(child: ChildProcess, stop: () => Promise<void>, timeoutMs: number, engine: string) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const promise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        void stop()
          .then(() => waitForStop(child))
          .then(
            () => reject(new Error(`${engine} timed out after ${Math.round(timeoutMs / 1_000)} seconds`)),
            (error) => reject(new AggregateError([error], `${engine} timed out and could not be stopped`)),
          )
      }, timeoutMs)
      timer.unref()
    })
    return {
      promise,
      cancel() {
        if (timer) clearTimeout(timer)
      },
    }
  }

  async function waitForStop(child: ChildProcess) {
    if (stopped(child)) return
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer)
        child.off("close", finish)
        child.off("error", fail)
        resolve()
      }
      const fail = (error: Error) => {
        clearTimeout(timer)
        child.off("close", finish)
        child.off("error", fail)
        reject(error)
      }
      const timer = setTimeout(() => {
        child.off("close", finish)
        child.off("error", fail)
        reject(new Error("Pandoc remained alive after forced termination"))
      }, 2_000)
      timer.unref()
      child.once("close", finish)
      child.once("error", fail)
      if (stopped(child)) finish()
    })
  }

  function resolve(root: string, file: string): string {
    const target = path.resolve(root, file)
    const relative = path.relative(root, target)
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("Publication path escapes the project directory")
    }
    return target
  }

  function safe(value: string, image: boolean): string | undefined {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase()
    if (!scheme) return value
    if (scheme === "http" || scheme === "https") return value
    if (!image && scheme === "mailto") return value
    if (image && scheme === "data" && /^data:image\//i.test(value)) return value
    return undefined
  }

  function hash(value: Uint8Array) {
    const hasher = new Bun.CryptoHasher("sha256")
    hasher.update(value)
    return hasher.digest("hex")
  }
}
