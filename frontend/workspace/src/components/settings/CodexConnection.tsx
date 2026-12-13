import { useLanguage } from "@/context/language"
import { Show, createMemo, type Component } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@synsci/ui/button"
import { useDialog } from "@synsci/ui/context/dialog"
import { confirmDialog } from "@/atlas/dialogs"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { usePlatform } from "@/context/platform"
import { useProviders } from "@/hooks/use-providers"
import { credentialChange } from "./credential-change"
import { ProviderLogo } from "./ProviderLogo"

type ConnectionProps = {
  onError?: (message: string | undefined) => void
  onConnected?: () => void
}

export const CodexConnection: Component<ConnectionProps> = (props) => (
  <SubscriptionConnection {...props} provider="openai-codex" />
)

export const GrokConnection: Component<ConnectionProps> = (props) => (
  <SubscriptionConnection {...props} provider="xai-subscription" />
)

const SubscriptionConnection: Component<
  ConnectionProps & {
    provider: "openai-codex" | "xai-subscription"
  }
> = (props) => {
  const grok = props.provider === "xai-subscription"
  const title = grok ? "Grok" : "ChatGPT / Codex"
  const [flow, update] = createStore<{ busy: boolean; instructions?: string }>({ busy: false })
  const language = useLanguage()
  const sdk = useGlobalSDK()
  const globalSync = useGlobalSync()
  const platform = usePlatform()
  const providers = useProviders()
  const dialog = useDialog()
  const connected = createMemo(() => providers.connected().some((provider) => provider.id === props.provider))

  const connect = async () => {
    if (flow.busy) return
    update("busy", true)
    props.onError?.(undefined)
    // The sign-in only shows up once the catalog is re-read; waiting on the
    // event stream to say so is how a completed sign-in looked like a failed
    // one. The re-read can fail on its own though, and that is not the sign-in
    // failing — credentialChange keeps the two outcomes apart.
    const outcome = await credentialChange({
      write: async () => {
        const result = await sdk.client.provider.oauth.authorize({ providerID: props.provider, method: 0 })
        if (!result.data?.url || result.data.method !== "auto") throw new Error("Could not start sign-in. Try again.")
        if (grok) update("instructions", result.data.instructions)
        platform.openLink(result.data.url)
        await sdk.client.provider.oauth.callback({ providerID: props.provider, method: 0 })
      },
      refresh: () => globalSync.refreshProviders(),
      reloadNotice: (done) => language.t("settings.models.credentialReload", { done }),
      done: grok ? "Signed in with Grok" : language.t("settings.models.codexSignedIn"),
    })
    update({ busy: false, instructions: undefined })
    props.onError?.(outcome.notice)
    if (outcome.ok) props.onConnected?.()
  }

  const disconnect = async () => {
    const confirmed = await confirmDialog(dialog, {
      cancelLabel: language.t("common.cancel"),
      title: grok ? "Disconnect Grok?" : language.t("settings.models.codexDisconnectTitle"),
      message: grok
        ? "Remove the Grok sign-in from this device? Your xAI API key stays connected."
        : language.t("settings.models.codexDisconnectMessage"),
      confirmLabel: language.t("settings.models.codexDisconnect"),
      danger: true,
    })
    if (!confirmed) return
    update("busy", true)
    props.onError?.(undefined)
    const outcome = await credentialChange({
      write: async () => {
        await sdk.client.auth.remove({ providerID: props.provider })
        await sdk.client.global.dispose()
      },
      refresh: () => globalSync.refreshProviders(),
      reloadNotice: (done) => language.t("settings.models.credentialReload", { done }),
      done: language.t("settings.models.codexDisconnected"),
    })
    update({ busy: false, instructions: undefined })
    props.onError?.(outcome.notice)
  }

  return (
    <div class="models-connection-card">
      <div class="settings-row models-compact-row models-connection-row">
        <div class="models-connection-identity">
          <span class="settings-row-logo" aria-hidden="true">
            <ProviderLogo id={grok ? "xai" : "openai-codex"} label={grok ? "xAI" : "OpenAI"} size="small" />
          </span>
          <div class="flex min-w-0 flex-col gap-0.5">
            <span class="text-14-medium text-text-strong">{title}</span>
            <span class="text-12-regular text-text-weak">
              {grok
                ? "Use an eligible Grok subscription separately from your xAI API key."
                : language.t("settings.models.codexDescription")}
            </span>
            <Show when={flow.instructions}>
              <span class="text-12-medium text-text-strong select-text" role="status">
                {flow.instructions}
              </span>
            </Show>
          </div>
        </div>
        <Show
          when={!connected()}
          fallback={
            <div class="models-connection-actions">
              <span class="settings-row-status">{language.t("settings.models.codexConnected")}</span>
              <Button
                class="settings-panel-action settings-panel-action--quiet models-secondary-action"
                size="small"
                variant="secondary"
                disabled={flow.busy}
                onClick={() => void disconnect()}
              >
                {language.t("settings.models.codexDisconnect")}
              </Button>
            </div>
          }
        >
          <span class="models-row-action">
            <Button
              class="settings-panel-action models-primary-action"
              type="button"
              size="small"
              variant="primary"
              disabled={flow.busy}
              onClick={() => void connect()}
            >
              {flow.busy
                ? grok
                  ? "Waiting for Grok…"
                  : "Waiting for ChatGPT…"
                : language.t("settings.models.codexSignIn")}
            </Button>
          </span>
        </Show>
      </div>
    </div>
  )
}
