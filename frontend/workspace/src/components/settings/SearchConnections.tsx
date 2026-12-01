import { Show, createResource, createSignal, onCleanup, onMount } from "solid-js"
import { Button } from "@synsci/ui/button"
import { useGlobalSDK } from "@/context/global-sdk"
import { useSettingsNav } from "./nav"

export function SearchConnections() {
  const sdk = useGlobalSDK()
  const navigate = useSettingsNav()
  const [status, { refetch }] = createResource(
    () => sdk.url,
    async () => {
      const response = await sdk.client.settings.search()
      if (!response.data) throw new Error("Search status unavailable")
      return response.data
    },
  )
  const [confirming, setConfirming] = createSignal(false)
  const [checking, setChecking] = createSignal(false)
  const [outcome, setOutcome] = createSignal<{ binding: string; message: string; checkedAt: number }>()
  let revision = 0
  const refresh = () => {
    revision++
    setConfirming(false)
    setChecking(false)
    setOutcome(undefined)
    void refetch()
  }
  onMount(() => {
    window.addEventListener("openscience:account-changed", refresh)
    window.addEventListener("openscience:credentials-changed", refresh)
    onCleanup(() => {
      revision++
      window.removeEventListener("openscience:account-changed", refresh)
      window.removeEventListener("openscience:credentials-changed", refresh)
    })
  })
  const verify = async () => {
    const binding = status.latest?.binding
    if (!binding || checking()) return
    const attempt = ++revision
    const url = sdk.url
    setConfirming(false)
    setChecking(true)
    const answer = await sdk.client.settings
      .verifySearch({ binding })
      .then((result) => result.data)
      .catch(() => undefined)
    if (attempt !== revision || sdk.url !== url) return
    setChecking(false)
    setOutcome({
      binding,
      message: answer?.message ?? "The live check could not complete.",
      checkedAt: answer?.checkedAt ?? Date.now(),
    })
  }
  const current = () => (status.error ? undefined : status.latest)
  const route = () => current()?.route
  return (
    <section id="research-search" tabIndex={-1} class="models-search-access" aria-labelledby="research-search-title">
      <div class="models-search-heading">
        <h4 id="research-search-title">Research and web search</h4>
        <Button size="small" variant="ghost" disabled={status.loading || checking()} onClick={refresh}>
          Refresh status
        </Button>
      </div>
      <p aria-live="polite">
        {status.loading
          ? "Checking configuration…"
          : status.error
            ? "Search configuration is unavailable."
            : route() === "firecrawl"
              ? "Firecrawl · Connected API key"
              : route() === "ace"
                ? `Ace · ${current()?.workspace ?? "Selected workspace"}`
                : current()?.configured
                  ? "Search configured on this server"
                  : "Connect a Firecrawl key or choose an Ace workspace."}
      </p>
      <div class="models-search-actions">
        <Button size="small" variant="secondary" onClick={() => navigate("credentials", "firecrawl-credential")}>
          Firecrawl credentials
        </Button>
        <Button size="small" variant="secondary" onClick={() => navigate("ace")}>
          Manage Ace
        </Button>
        <Show when={current()?.binding && !confirming()}>
          <Button size="small" variant="ghost" disabled={checking()} onClick={() => setConfirming(true)}>
            {checking() ? "Testing…" : "Test live access"}
          </Button>
        </Show>
      </div>
      <Show when={confirming()}>
        <div class="models-search-confirm">
          <p>
            {route() === "firecrawl"
              ? "One live search may use Firecrawl credits."
              : `One live search may charge the Ace Wallet for ${current()?.workspace ?? "this workspace"}.`}
          </p>
          <div class="models-search-actions">
            <Button size="small" variant="secondary" onClick={() => void verify()}>
              Run one search
            </Button>
            <Button size="small" variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </div>
      </Show>
      <Show when={outcome() && outcome()!.binding === current()?.binding}>
        <p role="status">
          {outcome()!.message} · {new Date(outcome()!.checkedAt).toLocaleTimeString()}
        </p>
      </Show>
      <details>
        <summary>Other search tools</summary>
        <p>Use Literature for papers, WebFetch for a known URL, or Scientific databases for structured records.</p>
        <Button size="small" variant="ghost" onClick={() => navigate("connectors")}>
          Open search connectors
        </Button>
      </details>
    </section>
  )
}
