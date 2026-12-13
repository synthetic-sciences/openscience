import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import type { ProviderProfile, ProviderProfilesData } from "@synsci/sdk/v2/client"
import { useDialog } from "@synsci/ui/context/dialog"
import { Button } from "@synsci/ui/button"
import { confirmDialog } from "@/atlas/dialogs"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { ProfileLimits } from "../profile-limits"
import { ProviderLogo } from "./ProviderLogo"
import { credentialChange } from "./credential-change"
import { validBaseURL } from "./provider-endpoint"
import "./provider-profiles.css"

type Provider = ProviderProfilesData["path"]["providerID"]
type Editor = "profile" | "endpoint"
type Device = { instructions: string; url: string }

// A transport error can include the request body. Only display known messages,
// never the raw response to a credential write.
const messages = new Set([
  "This provider is disabled by configuration.",
  "Remove the configured provider credential before switching profiles.",
  "A profile with this name already exists.",
  "This connection is already saved.",
  "Enter a valid Anthropic API key.",
  "Choose a label that does not include your API key.",
  "This profile no longer exists. Refresh and try again.",
  "This connection is managed outside provider profiles.",
])

function failure(error: unknown, fallback: string) {
  const message = error && typeof error === "object" && "error" in error ? error.error : undefined
  return typeof message === "string" && messages.has(message) ? message : fallback
}

export function ProviderProfiles(props: { providerID: Provider }) {
  const sdk = useGlobalSDK()
  const sync = useGlobalSync()
  const dialog = useDialog()
  const platform = usePlatform()
  const language = useLanguage()
  const providerID = props.providerID
  const chat = providerID === "openai-codex"
  const title = chat ? "ChatGPT / Codex" : "Anthropic"
  const add = chat ? "Add account" : "Add API key"
  const endpoint = () => sync.data.config.provider?.anthropic?.options?.baseURL ?? ""
  const address = () => (validBaseURL(endpoint()) ? endpoint() : "")
  const [profiles, setProfiles] = createSignal<ProviderProfile[]>()
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [editor, setEditor] = createSignal<Editor>()
  const [device, setDevice] = createSignal<Device>()
  const [label, setLabel] = createSignal("")
  const [baseURL, setBaseURL] = createSignal("")
  const [hasKey, setHasKey] = createSignal(false)
  // A dismissed confirmation remains on the dialog stack during its exit.
  // Reopening it before Settings is active would replace the whole stack.
  const [host, setHost] = createSignal<string>()
  const confirming = () => !!host() && dialog.active?.id !== host()
  let key: HTMLInputElement | undefined
  let trigger: HTMLButtonElement | undefined
  let field: HTMLInputElement | undefined
  let revision = 0

  const load = async () => {
    const request = ++revision
    setFailed(false)
    const response = await sdk.client.provider.profiles({ providerID }).catch(() => undefined)
    if (request !== revision) return
    setProfiles(Array.isArray(response?.data) ? response.data : undefined)
    setFailed(!profiles())
  }
  onMount(() => void load())
  onCleanup(
    sync.onProvidersRefreshed(() => {
      if (!busy()) void load()
    }),
  )

  const edit = (next?: Editor) => {
    if (key) key.value = ""
    setError()
    setLabel("")
    setHasKey(false)
    setBaseURL(next === "endpoint" ? address() : "")
    setEditor(next)
    queueMicrotask(() => (next ? field : trigger)?.focus())
  }

  const change = async (
    write: () => Promise<{ data: boolean | undefined; error?: unknown }>,
    done: string,
    fallback: string,
  ) => {
    if (busy()) return
    setBusy(true)
    setError()
    const outcome = await credentialChange({
      write: async () => {
        const response = await write().catch((cause: unknown) => {
          throw new Error(failure(cause, fallback))
        })
        if (response.data !== true) throw new Error(failure(response.error, fallback))
        setDevice()
        setProfiles()
        setEditor()
        setLabel("")
      },
      refresh: () => Promise.all([load(), sync.refreshProviders()]),
      reloadNotice: (done) => language.t("settings.models.credentialReload", { done }),
      done,
    })
    setDevice()
    setBusy(false)
    setError(outcome.notice)
    if (outcome.ok && trigger?.closest("[data-settings-panel]:not([hidden])")) trigger.focus({ preventScroll: true })
  }

  const activate = (profile: ProviderProfile) =>
    change(
      () => sdk.client.provider.activateProfile({ providerID, profileID: profile.id }),
      "Profile activated",
      "Could not activate this profile. Refresh and try again.",
    )

  const remove = async (profile: ProviderProfile) => {
    if (busy() || confirming()) return
    setHost(dialog.active?.id)
    const confirmed = await confirmDialog(dialog, {
      title: `Remove “${profile.label}”?`,
      message: profile.active
        ? `This removes the active ${title} profile from this device. Other saved profiles stay inactive.`
        : `This removes the saved ${title} profile from this device. Your active profile stays the same.`,
      confirmLabel: "Remove profile",
      cancelLabel: language.t("common.cancel"),
      danger: true,
    })
    if (!confirmed) return
    await change(
      () => sdk.client.provider.removeProfile({ providerID, profileID: profile.id }),
      "Profile removed",
      "Could not remove this profile. Refresh and try again.",
    )
  }

  const save = async () => {
    if (!profiles() || busy()) return
    const name = label().trim()
    if (!name || name.length > 64 || /[\p{Cc}\p{Cf}]/u.test(name)) {
      return setError("Enter a profile name of up to 64 visible characters.")
    }
    if (profiles()?.some((profile) => profile.label.toLowerCase() === name.toLowerCase())) {
      return setError("A profile with this name already exists.")
    }
    if (providerID === "openai-codex") {
      await change(
        async () => {
          const { data } = await sdk.client.provider.oauth.authorize({ providerID, method: 1, label: name })
          if (
            !data?.flowID ||
            data.method !== "auto" ||
            !data.instructions ||
            data.url !== "https://auth.openai.com/codex/device"
          ) {
            throw new Error("Invalid device sign-in")
          }
          setDevice({ url: data.url, instructions: data.instructions })
          return sdk.client.provider.oauth.callback({ providerID, method: 1, flowID: data.flowID })
        },
        "Signed in with ChatGPT",
        "ChatGPT sign-in did not finish. Start again to get a new code.",
      )
      return
    }
    const value = key?.value.trim()
    if (!value || !key) return
    if (/^(?:osk_|thk_|thk-)/.test(value)) return setError(language.t("settings.providerKeys.aceKey"))
    if (name.includes(value)) return setError("Choose a label that does not include your API key.")
    key.value = ""
    setHasKey(false)
    await change(
      () => sdk.client.provider.addProfile({ providerID, label: name, key: value }),
      "API key saved",
      "Could not save this profile. Check the key and try again.",
    )
  }

  const saveEndpoint = async () => {
    if (providerID !== "anthropic") return
    const base = baseURL().trim()
    if (!validBaseURL(base)) return setError(language.t("settings.providerKeys.invalidURL"))
    await change(
      async () => {
        const result = await sdk.client.auth.connection({ providerID, baseURL: base })
        if (result.data) {
          const previous = sync.data.config.provider?.anthropic
          sync.set("config", "provider", {
            anthropic: {
              ...previous,
              options: { ...previous?.options, baseURL: base.replace(/\/+$/, "") || undefined },
            },
          })
        }
        return result
      },
      "Endpoint saved",
      "Could not save this endpoint. Check the address and try again.",
    )
  }

  return (
    <section
      id={chat ? "chatgpt-accounts" : "anthropic-keys"}
      class="provider-profiles"
      aria-label={chat ? "ChatGPT accounts" : "Anthropic API keys"}
    >
      <div class="settings-row models-connection-row">
        <div class="models-connection-identity">
          <span class="settings-row-logo" aria-hidden="true">
            <ProviderLogo id={providerID} label={title} size="small" />
          </span>
          <div class="models-provider-copy">
            <span class="text-14-medium text-text-strong">{title}</span>
            <span class="text-12-regular text-text-weak">
              {chat ? language.t("settings.models.codexDescription") : "Use a personal API key for Anthropic models."}
            </span>
            <Show when={!chat && endpoint()}>
              <span class="provider-profiles__endpoint">Endpoint: {address() || "Custom address"}</span>
            </Show>
          </div>
        </div>
        <div class="provider-profiles__actions">
          <Show when={!chat}>
            <Button
              variant="ghost"
              size="small"
              type="button"
              disabled={busy() || !profiles()}
              aria-expanded={editor() === "endpoint"}
              onClick={() => edit(editor() === "endpoint" ? undefined : "endpoint")}
            >
              Edit endpoint
            </Button>
          </Show>
          <Button
            ref={trigger}
            variant="secondary"
            size="small"
            type="button"
            disabled={busy() || !profiles()}
            aria-expanded={editor() === "profile"}
            onClick={() => edit(editor() === "profile" ? undefined : "profile")}
          >
            {add}
          </Button>
        </div>
      </div>
      <Show when={failed()}>
        <div class="provider-profiles__row" role="alert">
          Profiles could not be loaded. Check that the server supports saved profiles.
          <Button type="button" variant="secondary" size="small" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      </Show>
      <Show when={profiles()?.length}>
        <ul class="provider-profiles__list" aria-label={`Saved ${title} profiles`} aria-live="polite">
          <For each={profiles()}>
            {(profile) => (
              <li class="provider-profiles__row">
                <div class="provider-profiles__name">
                  <strong>{profile.label}</strong>
                  <Show when={profile.id === "default"}>
                    <span>Original {chat ? "sign-in" : "API key"}</span>
                  </Show>
                </div>
                <div class="provider-profiles__actions">
                  <Show
                    when={profile.active}
                    fallback={
                      <Button
                        type="button"
                        variant="secondary"
                        size="small"
                        disabled={busy() || !!editor()}
                        aria-label={`Use ${profile.label}`}
                        onClick={() => void activate(profile)}
                      >
                        Use
                      </Button>
                    }
                  >
                    <span class="provider-profiles__active">Active</span>
                  </Show>
                  <Button
                    type="button"
                    size="small"
                    variant="ghost"
                    disabled={busy() || confirming() || !!editor()}
                    aria-label={`Remove ${profile.label}`}
                    onClick={() => void remove(profile)}
                  >
                    Remove
                  </Button>
                </div>
                <ProfileLimits usage={profile.usage} mode="settings" />
              </li>
            )}
          </For>
        </ul>
        <Show when={!profiles()?.some((profile) => profile.active)}>
          <p role="status" class="provider-profiles__note">
            No active profile. Choose a saved profile to use it.
          </p>
        </Show>
      </Show>
      <Show when={editor() === "profile"}>
        <form
          class="provider-profiles__form"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <Show
            when={device()}
            fallback={
              <>
                <label class="models-key-field">
                  Profile name
                  <input
                    ref={field}
                    class="settings-field"
                    type="text"
                    placeholder="Personal or work"
                    autocomplete="off"
                    maxLength={64}
                    required
                    disabled={busy()}
                    value={label()}
                    onInput={(event) => setLabel(event.currentTarget.value)}
                  />
                </label>
                <Show when={!chat}>
                  <label class="models-key-field">
                    Anthropic API key
                    <input
                      ref={key}
                      type="password"
                      autocomplete="off"
                      spellcheck={false}
                      class="settings-field"
                      placeholder="sk-ant-…"
                      required
                      disabled={busy()}
                      onInput={(event) => setHasKey(!!event.currentTarget.value.trim())}
                    />
                  </label>
                </Show>
                <p class="provider-profiles__note">
                  Saving activates this profile on this device. Other saved profiles stay inactive.
                </p>
                <div class="provider-profiles__actions">
                  <Button type="button" variant="ghost" size="small" disabled={busy()} onClick={() => edit()}>
                    {language.t("common.cancel")}
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="small"
                    disabled={!label().trim() || (!chat && !hasKey()) || busy()}
                  >
                    {busy() ? "Connecting…" : chat ? "Sign in with ChatGPT" : "Save and activate"}
                  </Button>
                </div>
              </>
            }
          >
            {(device) => (
              <div class="provider-profiles__device" role="status">
                <strong>Finish signing in to ChatGPT</strong>
                <p class="select-text">{device().instructions}</p>
                <p>Only enter this code on the OpenAI sign-in page. This window will update after approval.</p>
                <Button type="button" size="small" variant="secondary" onClick={() => platform.openLink(device().url)}>
                  Open sign-in page
                </Button>
              </div>
            )}
          </Show>
        </form>
      </Show>
      <Show when={editor() === "endpoint"}>
        <form
          class="provider-profiles__form"
          onSubmit={(event) => {
            event.preventDefault()
            void saveEndpoint()
          }}
        >
          <label class="models-key-field">
            Anthropic base URL
            <input
              type="url"
              ref={field}
              class="settings-field"
              placeholder="https://api.anthropic.com/v1"
              autocomplete="off"
              spellcheck={false}
              disabled={busy()}
              value={baseURL()}
              onInput={(event) => setBaseURL(event.currentTarget.value)}
            />
          </label>
          <p class="provider-profiles__note">
            All Anthropic profiles send requests and keys to this address. Use a trusted endpoint ending in /v1. Leave
            blank for Anthropic.
          </p>
          <div class="provider-profiles__actions">
            <Button type="button" variant="ghost" size="small" disabled={busy()} onClick={() => edit()}>
              {language.t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" size="small" disabled={busy() || baseURL().trim() === endpoint()}>
              Save endpoint
            </Button>
          </div>
        </form>
      </Show>
      <Show when={error()}>
        <p class="provider-profiles__error" role="alert">
          {error()}
        </p>
      </Show>
    </section>
  )
}
