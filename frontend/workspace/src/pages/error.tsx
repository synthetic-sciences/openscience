import { basePath } from "@/config/base-path"
import { type Component, Show, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { usePlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { IconAlertCircle, IconCopy, IconFolder, IconRefresh } from "@/atlas/shared/Icon"
import { updateController } from "@/components/settings/update-controller"

type InitError = {
  name: string
  data: Record<string, unknown>
}

type Translator = ReturnType<typeof useLanguage>["t"]

function isInitError(error: unknown): error is InitError {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    "data" in error &&
    error.data !== null &&
    typeof error.data === "object"
  )
}

function safeJson(value: unknown): string {
  const seen = new WeakSet<object>()
  const json = JSON.stringify(
    value,
    (_key, val) => {
      if (typeof val === "bigint") return val.toString()
      if (typeof val === "object" && val) {
        if (seen.has(val)) return "[Circular]"
        seen.add(val)
      }
      return val
    },
    2,
  )
  return json ?? String(value)
}

function formatInitError(error: InitError, t: Translator): string {
  const data = error.data
  switch (error.name) {
    case "MCPFailed": {
      const name = typeof data.name === "string" ? data.name : ""
      return t("error.chain.mcpFailed", { name })
    }
    case "APIError": {
      const message = typeof data.message === "string" ? data.message : t("error.chain.apiError")
      const lines: string[] = [message]

      if (typeof data.statusCode === "number") {
        lines.push(t("error.chain.status", { status: data.statusCode }))
      }

      if (typeof data.isRetryable === "boolean") {
        lines.push(t("error.chain.retryable", { retryable: data.isRetryable }))
      }

      if (typeof data.responseBody === "string" && data.responseBody) {
        lines.push(t("error.chain.responseBody", { body: data.responseBody }))
      }

      return lines.join("\n")
    }
    case "ProviderModelNotFoundError": {
      const { providerID, modelID, suggestions } = data as {
        providerID: string
        modelID: string
        suggestions?: string[]
      }

      const suggestionsLine =
        Array.isArray(suggestions) && suggestions.length
          ? [t("error.chain.didYouMean", { suggestions: suggestions.join(", ") })]
          : []

      return [
        t("error.chain.modelNotFound", { provider: providerID, model: modelID }),
        ...suggestionsLine,
        t("error.chain.checkConfig"),
      ].join("\n")
    }
    case "ProviderInitError": {
      const providerID = typeof data.providerID === "string" ? data.providerID : "unknown"
      return t("error.chain.providerInitFailed", { provider: providerID })
    }
    case "ConfigJsonError": {
      const path = typeof data.path === "string" ? data.path : safeJson(data.path)
      const message = typeof data.message === "string" ? data.message : ""
      if (message) return t("error.chain.configJsonInvalidWithMessage", { path, message })
      return t("error.chain.configJsonInvalid", { path })
    }
    case "ConfigDirectoryTypoError": {
      const path = typeof data.path === "string" ? data.path : safeJson(data.path)
      const dir = typeof data.dir === "string" ? data.dir : safeJson(data.dir)
      const suggestion = typeof data.suggestion === "string" ? data.suggestion : safeJson(data.suggestion)
      return t("error.chain.configDirectoryTypo", { dir, path, suggestion })
    }
    case "ConfigFrontmatterError": {
      const path = typeof data.path === "string" ? data.path : safeJson(data.path)
      const message = typeof data.message === "string" ? data.message : safeJson(data.message)
      return t("error.chain.configFrontmatterError", { path, message })
    }
    case "ConfigInvalidError": {
      const issues = Array.isArray(data.issues)
        ? data.issues.map((issue: { message: string; path: string[] }) => {
            const location = issue.path.join(".")
            return "↳ " + issue.message + (location ? " " + location : "")
          })
        : []
      const message = typeof data.message === "string" ? data.message : ""
      const path = typeof data.path === "string" ? data.path : safeJson(data.path)

      const line = message
        ? t("error.chain.configInvalidWithMessage", { path, message })
        : t("error.chain.configInvalid", { path })

      return [line, ...issues].join("\n")
    }
    case "ProjectMismatchError": {
      const directory = typeof data.directory === "string" ? data.directory : safeJson(data.directory)
      return `This link points at a project that does not match the folder the server resolved (${directory}). Open the project again from the Projects list.`
    }
    case "ProjectDirectoryError": {
      const directory = typeof data.directory === "string" ? data.directory : safeJson(data.directory)
      return `The project folder ${directory} could not be used as a project root. Choose the folder again from the Projects list.`
    }
    case "ProjectUnknownError":
      return "This project is no longer registered on this server. Open or create it again from the Projects list."
    case "ProjectStaleError": {
      const directory = typeof data.directory === "string" ? ` (${data.directory})` : ""
      return `This project's folder is missing or was moved${directory}. Reconnect it from the Projects list.`
    }
    case "SessionFilesystemInvalidPathError": {
      const path = typeof data.path === "string" ? data.path : safeJson(data.path)
      const message = typeof data.message === "string" ? data.message : ""
      return message || `The folder ${path} cannot be used by this session. Choose a different project folder.`
    }
    case "UnknownError":
      return typeof data.message === "string" ? data.message : safeJson(data)
    default:
      if (typeof data.message === "string") return data.message
      return safeJson(data)
  }
}

function formatErrorChain(error: unknown, t: Translator, depth = 0, parentMessage?: string): string {
  if (!error) return t("error.chain.unknown")

  if (isInitError(error)) {
    const message = formatInitError(error, t)
    if (depth > 0 && parentMessage === message) return ""
    const indent = depth > 0 ? `\n${"─".repeat(40)}\n${t("error.chain.causedBy")}\n` : ""
    return indent + `${error.name}\n${message}`
  }

  if (error instanceof Error) {
    const isDuplicate = depth > 0 && parentMessage === error.message
    const parts: string[] = []
    const indent = depth > 0 ? `\n${"─".repeat(40)}\n${t("error.chain.causedBy")}\n` : ""

    const header = `${error.name}${error.message ? `: ${error.message}` : ""}`
    const stack = error.stack?.trim()

    if (stack) {
      const startsWithHeader = stack.startsWith(header)

      if (isDuplicate && startsWithHeader) {
        const trace = stack.split("\n").slice(1).join("\n").trim()
        if (trace) {
          parts.push(indent + trace)
        }
      }

      if (isDuplicate && !startsWithHeader) {
        parts.push(indent + stack)
      }

      if (!isDuplicate && startsWithHeader) {
        parts.push(indent + stack)
      }

      if (!isDuplicate && !startsWithHeader) {
        parts.push(indent + `${header}\n${stack}`)
      }
    }

    if (!stack && !isDuplicate) {
      parts.push(indent + header)
    }

    if (error.cause) {
      const causeResult = formatErrorChain(error.cause, t, depth + 1, error.message)
      if (causeResult) {
        parts.push(causeResult)
      }
    }

    return parts.join("\n\n")
  }

  if (typeof error === "string") {
    if (depth > 0 && parentMessage === error) return ""
    const indent = depth > 0 ? `\n${"─".repeat(40)}\n${t("error.chain.causedBy")}\n` : ""
    return indent + error
  }

  const indent = depth > 0 ? `\n${"─".repeat(40)}\n${t("error.chain.causedBy")}\n` : ""
  return indent + safeJson(error)
}

export function formatError(error: unknown, t: Translator): string {
  return formatErrorChain(error, t, 0)
}

/** A project or folder the server refuses is bound to the current URL, so
 * reloading reproduces it; the Projects list is the way out. */
export function projectRecovery(detail: string): boolean {
  return /Project(?:Mismatch|Directory|Unknown|Stale)Error|SessionFilesystemInvalidPathError/.test(detail)
}

interface ErrorPageProps {
  error: unknown
}

export const ErrorPage: Component<ErrorPageProps> = (props) => {
  const platform = usePlatform()
  const updates = updateController(platform)
  updates.start()
  const language = useLanguage()
  const [store, setStore] = createStore({
    checking: false,
    copying: false,
    notice: "",
    restarting: false,
    updating: false,
    version: undefined as string | undefined,
    updateError: undefined as string | undefined,
  })

  async function checkForUpdates() {
    if (!platform.checkUpdate) return
    setStore({ checking: true, notice: "" })
    setStore("updateError", undefined)
    try {
      const result = await updates.check()
      setStore("version", result?.updateAvailable ? result.version : undefined)
      if (result && !result.updateAvailable) setStore("notice", "OpenScience is up to date.")
    } catch (error) {
      setStore("updateError", error instanceof Error ? error.message : String(error))
    } finally {
      setStore("checking", false)
    }
  }

  async function installUpdate() {
    if (store.updating) return
    setStore("updating", true)
    setStore("updateError", undefined)
    try {
      if (platform.stageUpdate && platform.applyUpdate) {
        if (staged()) await updates.apply()
        else await updates.stage()
        return
      }
      if (!platform.update || !platform.restart) return
      await platform.update()
      await platform.restart()
    } catch (error) {
      setStore("updateError", error instanceof Error ? error.message : String(error))
    } finally {
      setStore("updating", false)
    }
  }

  const detail = createMemo(() => formatError(props.error, language.t))
  const projectProblem = () => projectRecovery(detail())
  const staged = () => updates.state.phase === "ready" || updates.state.phase === "restart_blocked"
  const preparing = () => ["downloading", "extracting", "verifying", "restarting"].includes(updates.state.phase)
  const home = () => window.location.assign(basePath + "/")
  const problem = () => {
    if (projectProblem())
      return {
        title: "This project couldn’t open",
        hint: "Choose the project again from Projects. If you moved its folder, open it from the new location.",
      }
    const text = detail().split("\n", 2).join(" ").toLowerCase()
    if (/dynamically imported module|module script|loading chunk/.test(text))
      return {
        title: "Part of the workspace couldn’t load",
        hint: "Reload to get the latest files. If the problem returns, check your connection to the OpenScience server.",
      }
    if (/providerauth|unauthorized|\b401\b/.test(text))
      return {
        title: "Your provider couldn’t sign in",
        hint: "Reload the workspace. If the problem returns, reconnect the provider in Settings.",
      }
    if (/config|json/.test(text))
      return {
        title: "OpenScience couldn’t read its settings",
        hint: "Check the file named in the technical details, then reload the workspace.",
      }
    if (/fetch|network|connection/.test(text))
      return {
        title: "The workspace lost its connection",
        hint: "Check that the OpenScience server is running, then reload the workspace.",
      }
    return {
      title: "The workspace couldn’t load",
      hint: "Reload to try again, or return to Projects to open another conversation.",
    }
  }
  const restart = async () => {
    setStore({ restarting: true, notice: "" })
    await platform.restart().catch(() => setStore("notice", "Reload failed. Close this window and open it again."))
    setStore("restarting", false)
  }
  const copy = async () => {
    const diagnostics = [
      "OpenScience diagnostic",
      `time: ${new Date().toISOString()}`,
      `version: ${platform.version ?? "unknown"}`,
      `platform: ${platform.platform}${platform.os ? `/${platform.os}` : ""}`,
      `path: ${window.location.pathname}`,
      "",
      detail(),
    ].join("\n")
    setStore({ copying: true, notice: "" })
    const copied = await Promise.resolve()
      .then(() => navigator.clipboard.writeText(diagnostics))
      .then(
        () => true,
        () => false,
      )
    setStore({
      copying: false,
      notice: copied ? "Details copied." : "Select the technical details and copy them manually.",
    })
  }
  return (
    <main class="workspace-recovery" aria-labelledby="recovery-title">
      <div class="workspace-recovery__body">
        <div role="alert">
          <IconAlertCircle class="workspace-recovery__icon" strokeWidth={1.6} />
          <h1 id="recovery-title">{problem().title}</h1>
          <p>{problem().hint}</p>
        </div>
        <div class="workspace-recovery__actions">
          <Show when={projectProblem()}>
            <button type="button" class="workspace-recovery__action" onClick={home}>
              <IconFolder size={16} />
              Back to Projects
            </button>
          </Show>
          <button
            type="button"
            class="workspace-recovery__action"
            classList={{ "workspace-recovery__action--quiet": projectProblem() }}
            onClick={restart}
            disabled={store.restarting}
          >
            <IconRefresh size={16} />
            {store.restarting ? "Reloading…" : "Reload workspace"}
          </button>
          <Show when={!projectProblem()}>
            <button type="button" class="workspace-recovery__action workspace-recovery__action--quiet" onClick={home}>
              Back to Projects
            </button>
          </Show>
        </div>
        <details>
          <summary>Technical details</summary>
          <pre tabindex="0" aria-label="Workspace error">
            {detail()}
          </pre>
          <button
            type="button"
            class="workspace-recovery__action workspace-recovery__action--quiet"
            onClick={copy}
            disabled={store.copying}
          >
            <IconCopy size={16} />
            {store.copying ? "Copying…" : "Copy details"}
          </button>
        </details>
        <p role="status">{store.notice}</p>
        <Show when={store.updateError ?? updates.state.error}>{(message) => <p role="alert">{message()}</p>}</Show>
        <footer>
          <span>OpenScience {platform.version}</span>
          <Show when={platform.checkUpdate}>
            <Show
              when={store.version || staged() || preparing()}
              fallback={
                <button type="button" onClick={checkForUpdates} disabled={store.checking}>
                  {store.checking ? "Checking…" : "Check for updates"}
                </button>
              }
            >
              <button type="button" onClick={installUpdate} disabled={store.updating || preparing()}>
                {staged() ? "Restart to update" : preparing() ? "Preparing update…" : `Download ${store.version}`}
              </button>
            </Show>
          </Show>
          <button
            type="button"
            onClick={() => platform.openLink("https://github.com/synthetic-sciences/openscience/issues/new")}
          >
            Report an issue
          </button>
        </footer>
      </div>
    </main>
  )
}
