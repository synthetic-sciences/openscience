import { Show, createResource, createSignal, onCleanup, onMount } from "solid-js"
import { Button } from "@synsci/ui/button"
import { Icon } from "@synsci/ui/icon"
import { useLanguage } from "@/context/language"
import { useGlobalSDK } from "@/context/global-sdk"
import { useSettingsNav } from "./nav"

export function SearchConnections() {
  const sdk = useGlobalSDK()
  const language = useLanguage()
  const navigate = useSettingsNav()
  const [status, { refetch }] = createResource(
    () => sdk.url,
    async () => {
      const response = await sdk.client.settings.search()
      if (!response.data) throw new Error("Search status unavailable")
      return response.data
    },
  )
  const [choosing, setChoosing] = createSignal(false)
  const [choiceError, setChoiceError] = createSignal("")
  const [expanded, setExpanded] = createSignal(false)
  const [confirming, setConfirming] = createSignal<string>()
  const [checking, setChecking] = createSignal(false)
  const [outcome, setOutcome] = createSignal<{ binding: string; message: string; checkedAt: number }>()
  let revision = 0
  const refresh = () => {
    revision++
    setChoiceError("")
    setConfirming(undefined)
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
    const binding = confirming()
    if (!binding || binding !== current()?.binding || disabled()) return
    const attempt = ++revision
    const url = sdk.url
    setConfirming(undefined)
    setChecking(true)
    const answer = await sdk.client.settings
      .verifySearch({ binding })
      .then((result) => result.data)
      .catch(() => undefined)
    if (attempt !== revision || sdk.url !== url) return
    setChecking(false)
    setOutcome({
      binding,
      message: answer?.message ?? language.t("settings.search.testError"),
      checkedAt: answer?.checkedAt ?? Date.now(),
    })
  }
  const current = () => (status.error || status.state === "pending" ? undefined : status.latest)
  const route = () => current()?.route
  const provider = () => (route() === "exa" ? "Exa" : "Firecrawl")
  const choose = async (field: HTMLSelectElement) => {
    const value = field.value
    if (value !== "auto" && value !== "firecrawl" && value !== "exa" && value !== "off") return
    const url = sdk.url
    setChoosing(true)
    setChoiceError("")
    setConfirming(undefined)
    setOutcome(undefined)
    try {
      const result = await sdk.client.settings.updateSearchRoute({ preference: value })
      if (!result.data) throw new Error("Route update failed")
      if (sdk.url === url) await refetch()
    } catch {
      if (sdk.url === url) {
        setChoiceError(language.t("settings.search.saveError"))
        field.value = current()?.preference ?? "auto"
      }
    } finally {
      setChoosing(false)
    }
  }
  const disabled = () => status.loading || choosing() || checking()
  const description = () => {
    if (status.loading || choosing()) return language.t("settings.search.loading")
    if (status.error) return language.t("settings.search.error")
    if (current()?.problem === "unreadable") return language.t("settings.search.unreadable")
    if (current()?.preference === "off") return language.t("settings.search.disabled")
    if (route() !== "firecrawl" && route() !== "exa") return language.t("settings.search.missing")
    return current()?.configured
      ? language.t("settings.search.configured", { provider: provider() })
      : language.t("settings.search.required", { provider: provider() })
  }

  return (
    <section id="research-search" tabIndex={-1} class="models-search-access" aria-labelledby="research-search-title">
      <div class="models-search-heading">
        <span class="settings-row-logo" aria-hidden="true">
          <Icon name="globe" size="medium" />
        </span>
        <h4 id="research-search-title" class="text-14-medium text-text-strong">
          {language.t("settings.search.title")}
        </h4>
        <div class="models-search-provider">
          <select
            aria-label={language.t("settings.search.provider")}
            aria-describedby="search-provider-status"
            value={current() ? (current()?.preference ?? "auto") : ""}
            disabled={!current() || disabled()}
            onChange={(event) => void choose(event.currentTarget)}
          >
            <option value="" disabled hidden>
              —
            </option>
            <option value="auto">{language.t("settings.search.auto")}</option>
            <option value="firecrawl">Firecrawl</option>
            <option value="exa">Exa</option>
            <option value="off">{language.t("settings.search.off")}</option>
          </select>
          <Icon name="chevron-down" size="small" />
        </div>
        <div class="models-search-description">
          <span id="search-provider-status" role="status">
            {description()}
          </span>
          <button
            type="button"
            class="models-search-toggle"
            aria-expanded={expanded()}
            aria-controls="search-provider-options"
            onClick={() => {
              setConfirming(undefined)
              setExpanded(!expanded())
            }}
          >
            {current()?.binding || current()?.preference === "off" || status.error
              ? language.t("settings.search.manage")
              : language.t("settings.search.setup")}
            <Icon name="chevron-down" size="small" />
          </button>
        </div>
      </div>
      <Show when={choiceError()}>
        <p role="alert">{choiceError()}</p>
      </Show>
      <div id="search-provider-options" class="models-search-options" hidden={!expanded()}>
        <Show when={current()?.preference === "auto"}>
          <p>{language.t("settings.search.priority")}</p>
        </Show>
        <div class="models-search-actions">
          <Show when={route() !== "exa"}>
            <Button size="small" variant="secondary" onClick={() => navigate("credentials", "firecrawl-credential")}>
              {language.t("settings.search.key", { provider: "Firecrawl" })}
            </Button>
          </Show>
          <Show when={route() !== "firecrawl"}>
            <Button size="small" variant="secondary" onClick={() => navigate("credentials", "exa-credential")}>
              {language.t("settings.search.key", { provider: "Exa" })}
            </Button>
          </Show>
          <Show when={current()?.binding && !confirming()}>
            <Button
              size="small"
              variant="ghost"
              disabled={disabled()}
              onClick={() => setConfirming(current()?.binding)}
            >
              {checking() ? language.t("settings.search.testing") : language.t("settings.search.test")}
            </Button>
          </Show>
          <Button size="small" variant="ghost" disabled={disabled()} onClick={refresh}>
            <Icon name="refresh" size="small" />
            {language.t("settings.search.refresh")}
          </Button>
        </div>
        <Show when={confirming() && confirming() === current()?.binding}>
          <div class="models-search-confirm">
            <p>{language.t("settings.search.cost", { provider: provider() })}</p>
            <div class="models-search-actions">
              <Button size="small" variant="secondary" disabled={disabled()} onClick={() => void verify()}>
                {language.t("settings.search.verify")}
              </Button>
              <Button size="small" variant="ghost" onClick={() => setConfirming(undefined)}>
                {language.t("common.cancel")}
              </Button>
            </div>
          </div>
        </Show>
        <Show when={outcome() && outcome()!.binding === current()?.binding}>
          <p role="status">
            {outcome()!.message} · {new Date(outcome()!.checkedAt).toLocaleTimeString()}
          </p>
        </Show>
        <p>{language.t("settings.search.builtin")}</p>
      </div>
    </section>
  )
}
