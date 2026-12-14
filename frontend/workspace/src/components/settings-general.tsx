import { Component, For, Show, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@synsci/ui/button"
import { Select } from "@synsci/ui/select"
import { Switch } from "@synsci/ui/switch"
import { useTheme, type ColorScheme } from "@synsci/ui/theme"
import { showToast } from "@synsci/ui/toast"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { systemNotification } from "@/utils/system-notification"
import { playSound, SOUND_OPTIONS } from "@/utils/sound"
import { URLS } from "@/config/urls"
import { updateController } from "./settings/update-controller"
import { updateNotice, updateNoticeLine } from "./settings/startup-update"
import { PanelBody, PanelHeader, PanelScroll, Section as SettingsSection } from "./settings/_shared"
import { SettingsRow } from "./settings/general-row"
import { CommandLineToolRow, createCommandLineClient } from "./settings/command-line-tool"
import "./settings-general.css"

let demoSoundState = {
  cleanup: undefined as (() => void) | undefined,
  timeout: undefined as NodeJS.Timeout | undefined,
}

// To prevent audio from overlapping/playing very quickly when navigating the settings menus,
// delay the playback by 100ms during quick selection changes and pause existing sounds.
const playDemoSound = (src: string, volume: number) => {
  if (demoSoundState.cleanup) {
    demoSoundState.cleanup()
  }

  clearTimeout(demoSoundState.timeout)

  demoSoundState.timeout = setTimeout(() => {
    demoSoundState.cleanup = playSound(src, volume)
  }, 100)
}

/** Lets a test mount `AppearanceSections` on a desktop platform without the
 * app's full GlobalSDK/event-stream context — the command-line row needs
 * only the base URL, the same seam `UsageLogging` and `ManagedInference` use. */
export type CommandLineServices = { sdk: Pick<ReturnType<typeof useGlobalSDK>, "url"> }

// The appearance / notification / sound / update controls, without any
// outer scroll wrapper or header — so the new General settings panel can compose
// them below its Account / Model / Licensing sections. `SettingsGeneral` below
// keeps the standalone panel (scroll + header) for any legacy mount.
export const AppearanceSections: Component<{ services?: CommandLineServices }> = (props) => {
  const theme = useTheme()
  const language = useLanguage()
  const platform = usePlatform()
  const settings = useSettings()

  onCleanup(() => {
    clearTimeout(demoSoundState.timeout)
    demoSoundState.cleanup?.()
    demoSoundState = { cleanup: undefined, timeout: undefined }
  })

  const updates = updateController(platform)
  const [store, setStore] = createStore<{
    releases: Array<{ version: string; name: string; notes: string; publishedAt?: string; url: string }>
    testing: boolean
    feedback: string
  }>({ releases: [], testing: false, feedback: "" })

  const testNotification = async () => {
    if (store.testing) return
    setStore({ testing: true, feedback: "" })
    const result = await systemNotification(
      "OpenScience",
      language.t("settings.general.notifications.sample"),
      undefined,
      true,
    )
    setStore({
      testing: false,
      feedback: language.t(
        result === "sent"
          ? "settings.general.notifications.sent"
          : result === "denied"
            ? "settings.general.notifications.denied"
            : "settings.general.notifications.unavailable",
      ),
    })
  }

  onMount(() => {
    updates.start()
    void platform
      .listUpdates?.()
      .then((releases) => setStore("releases", releases))
      .catch(() => undefined)
  })

  const check = () => {
    if (!platform.checkUpdate) return
    void updates
      .check()
      .then((result) => {
        if (!result?.updateAvailable) {
          showToast({
            variant: "success",
            icon: "circle-check",
            title: language.t("settings.updates.toast.latest.title"),
            description: language.t("settings.updates.toast.latest.description", { version: platform.version ?? "" }),
          })
          return
        }
        showToast({
          icon: "download",
          title: language.t("toast.update.title"),
          description: language.t("toast.update.description", { version: result.version ?? "" }),
        })
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        showToast({ title: language.t("common.requestFailed"), description: message })
      })
  }

  // The row says what this surface's press does: it downloads, and the restart
  // is a second press. An installation without in-app staging has neither, so
  // the copy and the button both point at the release page. The banner reads
  // the same notice, so the two surfaces cannot describe one update differently.
  const notice = createMemo(() => updateNotice(updates.state, platform.stageUpdate ? "download" : "installer"))
  const updateDescription = createMemo(() => {
    const current = notice()
    return current ? updateNoticeLine(current) : language.t("settings.updates.row.check.description")
  })

  const updateAction = () => {
    if (!platform.stageUpdate) return platform.openLink(URLS.releases)
    const run =
      updates.state.phase === "ready" || updates.state.phase === "restart_blocked" ? updates.apply : updates.stage
    void run().catch((error: unknown) => {
      showToast({
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : String(error),
      })
    })
  }

  const cancelUpdate = () => {
    void updates.cancel().catch((error: unknown) => {
      showToast({
        title: "OpenScience kept the update",
        description: error instanceof Error ? error.message : String(error),
      })
    })
  }

  const languageOptions = createMemo(() =>
    language.locales.map((locale) => ({
      value: locale,
      label: language.label(locale),
    })),
  )

  const colorSchemeOptions = createMemo((): { value: ColorScheme; label: string }[] => [
    { value: "system", label: language.t("theme.scheme.system") },
    { value: "light", label: language.t("theme.scheme.light") },
    { value: "dark", label: language.t("theme.scheme.dark") },
  ])

  const themeOptions = createMemo(() =>
    Object.values(theme.themes())
      .map((item) => ({ value: item.id, label: item.name }))
      .sort((a, b) =>
        a.value === "openscience" ? -1 : b.value === "openscience" ? 1 : a.label.localeCompare(b.label),
      ),
  )

  const soundOptions = [...SOUND_OPTIONS]

  return (
    <>
      <SettingsSection id="appearance" title={language.t("settings.general.section.appearance")}>
        <div class="settings-card">
          <SettingsRow title="Theme" description="Choose a complete color system for the workspace.">
            <Select
              aria-label="Theme"
              options={themeOptions()}
              current={themeOptions().find((option) => option.value === theme.themeId())}
              value={(option) => option.value}
              label={(option) => option.label}
              onSelect={(option) => option && theme.setTheme(option.value)}
              variant="secondary"
              size="small"
              triggerVariant="settings"
            />
          </SettingsRow>

          <SettingsRow
            title={language.t("settings.general.row.appearance.title")}
            description={language.t("settings.general.row.appearance.description")}
          >
            <div
              role="group"
              aria-label={language.t("settings.general.row.appearance.title")}
              class="settings-segmented-control"
            >
              <For each={colorSchemeOptions()}>
                {(option) => (
                  <button
                    type="button"
                    aria-pressed={theme.colorScheme() === option.value}
                    class="settings-segmented-control__option"
                    data-selected={theme.colorScheme() === option.value ? "true" : undefined}
                    onClick={() => theme.setColorScheme(option.value)}
                  >
                    {option.label}
                  </button>
                )}
              </For>
            </div>
          </SettingsRow>

          <SettingsRow title="Workspace spacing" description="Adjust the space between projects, chats and replies.">
            <div role="group" aria-label="Workspace spacing" class="settings-segmented-control">
              <For each={["comfortable", "compact"] as const}>
                {(density) => (
                  <button
                    type="button"
                    aria-pressed={settings.appearance.density() === density}
                    class="settings-segmented-control__option"
                    data-selected={settings.appearance.density() === density ? "true" : undefined}
                    onClick={() => settings.appearance.setDensity(density)}
                  >
                    {density === "compact" ? "Compact" : "Comfortable"}
                  </button>
                )}
              </For>
            </div>
          </SettingsRow>
          <SettingsRow
            title={language.t("settings.general.row.language.title")}
            description={language.t("settings.general.row.language.description")}
          >
            <Select
              aria-label={language.t("settings.general.row.language.title")}
              options={languageOptions()}
              current={languageOptions().find((o) => o.value === language.locale())}
              value={(o) => o.value}
              label={(o) => o.label}
              onSelect={(option) => option && language.setLocale(option.value)}
              variant="secondary"
              size="small"
              triggerVariant="settings"
            />
          </SettingsRow>
        </div>
      </SettingsSection>

      <SettingsSection id="notifications" title={language.t("settings.general.section.notifications")}>
        <div class="settings-card">
          <SettingsRow
            title={language.t("settings.general.notifications.agent.title")}
            description={language.t("settings.general.notifications.agent.description")}
          >
            <Switch
              hideLabel
              checked={settings.notifications.agent()}
              onChange={(checked) => settings.notifications.setAgent(checked)}
            >
              {language.t("settings.general.notifications.agent.title")}
            </Switch>
          </SettingsRow>

          <SettingsRow
            title={language.t("settings.general.notifications.permissions.title")}
            description={language.t("settings.general.notifications.permissions.description")}
          >
            <Switch
              hideLabel
              checked={settings.notifications.permissions()}
              onChange={(checked) => settings.notifications.setPermissions(checked)}
            >
              {language.t("settings.general.notifications.permissions.title")}
            </Switch>
          </SettingsRow>

          <SettingsRow
            title={language.t("settings.general.notifications.errors.title")}
            description={language.t("settings.general.notifications.errors.description")}
          >
            <Switch
              hideLabel
              checked={settings.notifications.errors()}
              onChange={(checked) => settings.notifications.setErrors(checked)}
            >
              {language.t("settings.general.notifications.errors.title")}
            </Switch>
          </SettingsRow>
          <SettingsRow
            title={language.t("settings.general.notifications.previews.title")}
            description={language.t("settings.general.notifications.previews.description")}
          >
            <Switch
              hideLabel
              checked={settings.notifications.previews()}
              onChange={(checked) => settings.notifications.setPreviews(checked)}
            >
              {language.t("settings.general.notifications.previews.title")}
            </Switch>
          </SettingsRow>
          <SettingsRow
            title={language.t("settings.general.notifications.test.title")}
            description={
              <span role="status">
                {store.feedback || language.t("settings.general.notifications.test.description")}
              </span>
            }
          >
            <Button
              type="button"
              variant="secondary"
              size="small"
              disabled={store.testing}
              onClick={() => void testNotification()}
            >
              {language.t("settings.general.notifications.test.action")}
            </Button>
          </SettingsRow>
        </div>
      </SettingsSection>

      <SettingsSection id="sounds" title={language.t("settings.general.section.sounds")}>
        <div class="settings-card">
          <SettingsRow
            title={language.t("settings.general.sounds.enabled.title")}
            description={language.t("settings.general.sounds.enabled.description")}
          >
            <Switch
              hideLabel
              checked={settings.sounds.enabled()}
              onChange={(checked) => settings.sounds.setEnabled(checked)}
            >
              {language.t("settings.general.sounds.enabled.title")}
            </Switch>
          </SettingsRow>

          <SettingsRow
            title={language.t("settings.general.sounds.volume.title")}
            description={language.t("settings.general.sounds.volume.description")}
          >
            <label class="settings-sound-volume">
              <span class="sr-only">{language.t("settings.general.sounds.volume.title")}</span>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={settings.sounds.volume()}
                disabled={!settings.sounds.enabled()}
                aria-valuetext={`${Math.round(settings.sounds.volume() * 100)}%`}
                onInput={(event) => settings.sounds.setVolume(Number(event.currentTarget.value))}
              />
              <output aria-live="polite">{Math.round(settings.sounds.volume() * 100)}%</output>
            </label>
          </SettingsRow>

          <SettingsRow
            title={language.t("settings.general.sounds.agent.title")}
            description={language.t("settings.general.sounds.agent.description")}
          >
            <Select
              aria-label={language.t("settings.general.sounds.agent.title")}
              disabled={!settings.sounds.enabled()}
              options={soundOptions}
              current={soundOptions.find((o) => o.id === settings.sounds.agent())}
              value={(o) => o.id}
              label={(o) => language.t(o.label)}
              onSelect={(option) => {
                if (!option) return
                settings.sounds.setAgent(option.id)
                playDemoSound(option.src, settings.sounds.volume())
              }}
              variant="secondary"
              size="small"
              triggerVariant="settings"
            />
          </SettingsRow>

          <SettingsRow
            title={language.t("settings.general.sounds.permissions.title")}
            description={language.t("settings.general.sounds.permissions.description")}
          >
            <Select
              aria-label={language.t("settings.general.sounds.permissions.title")}
              disabled={!settings.sounds.enabled()}
              options={soundOptions}
              current={soundOptions.find((o) => o.id === settings.sounds.permissions())}
              value={(o) => o.id}
              label={(o) => language.t(o.label)}
              onSelect={(option) => {
                if (!option) return
                settings.sounds.setPermissions(option.id)
                playDemoSound(option.src, settings.sounds.volume())
              }}
              variant="secondary"
              size="small"
              triggerVariant="settings"
            />
          </SettingsRow>

          <SettingsRow
            title={language.t("settings.general.sounds.errors.title")}
            description={language.t("settings.general.sounds.errors.description")}
          >
            <Select
              aria-label={language.t("settings.general.sounds.errors.title")}
              disabled={!settings.sounds.enabled()}
              options={soundOptions}
              current={soundOptions.find((o) => o.id === settings.sounds.errors())}
              value={(o) => o.id}
              label={(o) => language.t(o.label)}
              onSelect={(option) => {
                if (!option) return
                settings.sounds.setErrors(option.id)
                playDemoSound(option.src, settings.sounds.volume())
              }}
              variant="secondary"
              size="small"
              triggerVariant="settings"
            />
          </SettingsRow>
        </div>
      </SettingsSection>

      <SettingsSection id="updates" title={language.t("settings.general.section.updates")}>
        <div class="settings-card">
          <SettingsRow
            title={language.t("settings.updates.row.startup.title")}
            description={language.t("settings.updates.row.startup.description")}
          >
            <Switch
              hideLabel
              checked={settings.updates.startup()}
              disabled={!platform.checkUpdate}
              onChange={(checked) => settings.updates.setStartup(checked)}
            >
              {language.t("settings.updates.row.startup.title")}
            </Switch>
          </SettingsRow>

          <SettingsRow
            title={language.t("settings.general.row.releaseNotes.title")}
            description={language.t("settings.general.row.releaseNotes.description")}
          >
            <div class="flex max-w-full flex-wrap items-center justify-end gap-2">
              <Button size="small" variant="secondary" onClick={() => platform.openLink(URLS.releases)}>
                View notes
              </Button>
              <Switch
                hideLabel
                checked={settings.general.releaseNotes()}
                onChange={(checked) => settings.general.setReleaseNotes(checked)}
              >
                {language.t("settings.general.row.releaseNotes.title")}
              </Switch>
            </div>
          </SettingsRow>

          <SettingsRow title={language.t("settings.updates.row.check.title")} description={updateDescription()}>
            <div class="flex max-w-full flex-wrap items-center justify-end gap-2">
              <Show when={updates.state.available && notice()?.primary}>
                <Button size="small" variant="primary" disabled={notice()?.primary?.busy} onClick={updateAction}>
                  {notice()?.primary?.label}
                </Button>
              </Show>
              <Show
                when={
                  platform.cancelUpdate &&
                  ["downloading", "extracting", "verifying", "ready"].includes(updates.state.phase)
                }
              >
                <Button size="small" variant="secondary" disabled={updates.state.cancelling} onClick={cancelUpdate}>
                  {updates.state.cancelling
                    ? "Discarding…"
                    : updates.state.phase === "ready"
                      ? "Discard"
                      : "Cancel download"}
                </Button>
              </Show>
              <Button
                size="small"
                variant="secondary"
                disabled={updates.state.checking || !platform.checkUpdate}
                onClick={check}
              >
                {updates.state.checking
                  ? language.t("settings.updates.action.checking")
                  : language.t("settings.updates.action.checkNow")}
              </Button>
            </div>
          </SettingsRow>
        </div>
        <Show when={store.releases.length > 0}>
          <div class="settings-card settings-update-history" aria-label="Recent OpenScience releases">
            <For each={store.releases.slice(0, 3)}>
              {(release) => (
                <button
                  type="button"
                  class="settings-row"
                  data-interactive="true"
                  onClick={() => platform.openLink(release.url)}
                >
                  <span>
                    <strong>{release.name}</strong>
                    <small>
                      {release.notes
                        .split("\n")
                        .find((line) => line.trim())
                        ?.replace(/^#+\s*/, "")}
                    </small>
                  </span>
                  <time datetime={release.publishedAt}>
                    {release.publishedAt
                      ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
                          new Date(release.publishedAt),
                        )
                      : release.version}
                  </time>
                </button>
              )}
            </For>
          </div>
        </Show>
      </SettingsSection>

      <Show when={platform.platform === "desktop"}>
        <CommandLineSection services={props.services} />
      </Show>
    </>
  )
}

// Only the desktop app can own the link in ~/.openscience/bin, so the web
// build neither shows the row nor asks the server about it.
const CommandLineSection: Component<{ services?: CommandLineServices }> = (props) => {
  const sdk = props.services?.sdk ?? useGlobalSDK()
  const platform = usePlatform()
  const client = createCommandLineClient(sdk.url, platform.fetch ?? fetch)
  return (
    <SettingsSection title="Command line">
      <div class="settings-card">
        <CommandLineToolRow client={client} />
      </div>
    </SettingsSection>
  )
}

// Standalone General appearance panel (scroll + header). Retained for any legacy
// mount; the primary General settings panel composes AppearanceSections directly.
export const SettingsGeneral: Component = () => {
  const language = useLanguage()
  return (
    <PanelScroll>
      <PanelHeader title={language.t("settings.tab.general")} description="Appearance, notifications, and updates." />
      <PanelBody>
        <AppearanceSections />
      </PanelBody>
    </PanelScroll>
  )
}
