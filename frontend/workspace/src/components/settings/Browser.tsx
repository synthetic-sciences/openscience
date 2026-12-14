import { For, Show, createMemo, createSignal, onCleanup, onMount, type ParentProps } from "solid-js"
import { Icon } from "@synsci/ui/icon"
import { Switch } from "@synsci/ui/switch"
import { useDialog } from "@synsci/ui/context/dialog"
import { confirmDialog } from "@/atlas/dialogs"
import {
  BROWSER_PROFILES,
  bridgeError,
  profileLabel,
  type BrowserProfile,
  type BrowserProfileID,
  type VisualBridge,
} from "@/atlas/visual/bridge"
import {
  BROWSER_PRIVACY as PRIVACY,
  updateBrowserSettings,
  type BrowserSettingsState,
} from "@/atlas/visual/browser-settings"
import { useGlobalSDK } from "@/context/global-sdk"
import { usePlatform } from "@/context/platform"
import { PanelBody, PanelHeader, PanelScroll, Section } from "./_shared"
import "./preference-panels.css"
import "./Browser.css"

// Settings > Browser: what the agent's browser may do and which sites it may
// use. The server replaces the settings whole, so every edit goes through
// updateBrowserSettings, which reads them just before it writes, and edits run
// one after another: two quick clicks never both read the state before either
// writes.

type Client = ReturnType<typeof useGlobalSDK>["client"]
type Services = {
  client: Pick<Client, "settings">
  bridge?: Pick<VisualBridge, "signOut" | "profile" | "selectProfile" | "websitesOnly">
  confirm?: (title: string, message: string, confirmLabel: string) => Promise<boolean>
}

const KEPT = "Sign-ins are kept, encrypted by your system keyring."
const NOT_KEPT =
  "No system keyring found, so sign-ins last until OpenScience closes. To keep them, run gnome-keyring, or start KWallet's service and launch OpenScience with `--password-store=kwallet6`."

function Options(props: ParentProps<{ title: string; status?: string }>) {
  return (
    <details class="browser-options">
      <summary>
        <strong>{props.title}</strong>
        <Show when={props.status}>{(status) => <span>{status()}</span>}</Show>
        <Icon name="chevron-right" size="small" />
      </summary>
      <div class="browser-options-body">{props.children}</div>
    </details>
  )
}

export default function Browser(props: { services?: Services } = {}) {
  const sdk = props.services ? undefined : useGlobalSDK()
  const platform = props.services ? undefined : usePlatform()
  const dialog = props.services ? undefined : useDialog()
  const client = () => props.services?.client ?? sdk!.client
  const bridge = () => (props.services ? props.services.bridge : platform!.visual)
  const settings = () => client().settings.browser

  const [state, setState] = createSignal<BrowserSettingsState>()
  const [blocked, setBlocked] = createSignal<string[]>([])
  const [scholarly, setScholarly] = createSignal<string[]>([])
  const [research, setResearch] = createSignal<{ origin: string; subdomains: boolean }[]>([])
  const defaults = createMemo(() => research().filter((site) => !state()?.researchRemoved?.includes(site.origin)))
  const links = () => (bridge()?.websitesOnly ? [] : (state()?.linkSites ?? []))
  const custom = () => Boolean(state()?.sites.length || blocked().length || links().length)
  const [profile, setProfile] = createSignal<BrowserProfile>()
  const active = () => profile()?.active
  const next = () => profile()?.next
  const [profileError, setProfileError] = createSignal<string>()
  const [open, setOpen] = createSignal(false)
  const [loading, setLoading] = createSignal(true)
  const [pending, setPending] = createSignal(0)
  const saving = () => pending() > 0
  const [error, setError] = createSignal<string>()
  const [notice, setNotice] = createSignal<string>()

  async function load(keepError = false) {
    setLoading(true)
    if (!keepError) setError(undefined)
    try {
      const result = await settings().get()
      if (!result.data) throw new Error("The browser settings could not be read")
      setState(result.data.state)
      setBlocked(result.data.blocked)
      setScholarly(result.data.scholarly)
      setResearch(result.data.research ?? [])
    } catch (e) {
      setError(bridgeError(e))
    } finally {
      setLoading(false)
    }
    void readProfile()
  }

  let revision = 0
  async function readProfile() {
    const desktop = bridge()
    if (!desktop || saving()) return
    const current = ++revision
    await desktop
      .profile()
      .then((value) => {
        if (current !== revision) return
        setProfileError(undefined)
        setProfile(value)
      })
      .catch(() => {
        if (current === revision) setProfileError("Could not read the current browser profile.")
      })
  }

  function chooseProfile(target: HTMLSelectElement) {
    const select = bridge()?.selectProfile
    const name = target.value as BrowserProfileID
    target.value = next() ?? ""
    if (!select || name === next() || !Object.hasOwn(BROWSER_PROFILES, name)) return
    revision++
    return serial(async () => {
      setProfileError(undefined)
      await select(name)
        .then(setProfile)
        .catch((err) => setProfileError(bridgeError(err)))
    })
  }

  let queue: Promise<void> = Promise.resolve()
  /** Runs after every earlier edit has settled. */
  function serial(task: () => Promise<void>) {
    setPending((n) => n + 1)
    const run = queue.then(task).finally(() => setPending((n) => n - 1))
    queue = run.catch(() => {})
    return run
  }

  function edit(change: (state: BrowserSettingsState) => BrowserSettingsState | undefined) {
    return serial(async () => {
      setError(undefined)
      try {
        setState(await updateBrowserSettings(settings, change))
      } catch (e) {
        setError(bridgeError(e))
        // Show what the server has, not the edit that failed; the message stays.
        await load(true)
      }
    })
  }

  function unblock(host: string) {
    return serial(() => unblocking(host))
  }

  async function unblocking(host: string) {
    setError(undefined)
    try {
      const result = await settings().unblock({ host })
      if (!result.data) {
        const message = result.error?.errors?.[0]?.message
        throw new Error(typeof message === "string" ? message : "This site could not be unblocked")
      }
      setBlocked(result.data.blocked)
    } catch (e) {
      setError(bridgeError(e))
    }
  }

  const confirm = (title: string, message: string, confirmLabel: string) =>
    props.services?.confirm?.(title, message, confirmLabel) ??
    confirmDialog(dialog!, { title, message, confirmLabel, danger: true })

  async function signOut() {
    const ok = await confirm(
      "Sign out of all sites?",
      `This removes cookies, site data, project bookmarks, saved tabs and saved pages from all conversations in ${active() ? "the " + profileLabel(active()!) + " profile" : "this browser"} on this device. You will need to sign in again.`,
      "Sign out",
    )
    if (!ok) return
    setNotice(undefined)
    try {
      await bridge()!.signOut()
      setNotice("Signed out of all sites.")
    } catch (e) {
      setError(bridgeError(e))
    }
  }

  onMount(() => {
    void load()
    if (!bridge()?.selectProfile) return
    window.addEventListener("focus", readProfile)
    onCleanup(() => window.removeEventListener("focus", readProfile))
  })

  const toggle = (key: "web" | "visuals" | "scholarly") => (on: boolean) =>
    void edit((current) => ({ ...current, [key]: on }))

  return (
    <PanelScroll>
      <div class="settings-preferences-panel" aria-busy={saving() ? "true" : undefined}>
        <PanelHeader title="Browser" description="Choose what the agent can open across your projects." />
        <PanelBody>
          <Show when={error()}>
            <div class="settings-alert" data-tone="critical" role="alert">
              <span>{error()}</span>
            </div>
          </Show>
          <Show
            when={state()}
            fallback={
              <Show when={loading()}>
                <p class="settings-card-empty" role="status">
                  Loading browser settings
                </p>
              </Show>
            }
          >
            {(current) => (
              <>
                <div class="settings-card settings-preferences-card">
                  <Show when={bridge()?.selectProfile && active()}>
                    {(currentProfile) => (
                      <div class="settings-row settings-preference-row" data-row="browser-profile">
                        <div class="settings-row-copy">
                          <strong>Profile</strong>
                          <span id="browser-profile-status" role="status">
                            <span>{profileLabel(currentProfile())} is active</span>.{" "}
                            {next() && next() !== currentProfile()
                              ? `Quit and reopen OpenScience to use ${profileLabel(next()!)}.`
                              : currentProfile() === "temporary"
                                ? "Could not load your saved choice. Select a profile for next time."
                                : "Changes apply after restart."}
                          </span>
                        </div>
                        <select
                          class="settings-preference-action shrink-0"
                          aria-label="Browser profile on next launch"
                          aria-describedby="browser-profile-status"
                          value={next() ?? ""}
                          disabled={saving()}
                          onChange={(event) => void chooseProfile(event.currentTarget)}
                        >
                          <option value="" disabled hidden>
                            Choose…
                          </option>
                          <For each={Object.entries(BROWSER_PROFILES)}>
                            {([id, label]) => <option value={id}>{label}</option>}
                          </For>
                        </select>
                      </div>
                    )}
                  </Show>
                  <Show when={profileError()}>
                    <div class="settings-alert" data-tone="critical" role="alert">
                      {profileError()}
                    </div>
                  </Show>
                  <div class="settings-row settings-preference-row" data-row="web">
                    <div class="settings-row-copy">
                      <strong>Web browsing</strong>
                      <span>The agent sends page content to your model, even on sites where you’re signed in.</span>
                    </div>
                    <Switch hideLabel checked={current().web} onChange={toggle("web")}>
                      Web browsing
                    </Switch>
                  </div>
                  <Show when={!bridge()?.websitesOnly}>
                    <div class="settings-row settings-preference-row" data-row="visuals">
                      <div class="settings-row-copy">
                        <strong>Visuals</strong>
                        <span>Let the agent display local pages and figures.</span>
                      </div>
                      <Switch hideLabel checked={current().visuals} onChange={toggle("visuals")}>
                        Visuals
                      </Switch>
                    </div>
                  </Show>
                </div>
                <div class="browser-options-group">
                  <Options
                    title="Site permissions"
                    status={
                      custom()
                        ? `${current().sites.length} approved · ${blocked().length} blocked${links().length ? " · " + links().length + " from visuals" : ""}`
                        : "No custom rules"
                    }
                  >
                    <Show when={!custom()}>
                      <p>Sites you approve or block while browsing appear here.</p>
                    </Show>
                    <Show when={current().sites.length > 0}>
                      <Section title="Approved sites" description="The agent can open these sites without asking.">
                        <div class="settings-card settings-preferences-card">
                          <For each={current().sites}>
                            {(site) => (
                              <div class="settings-row settings-preference-row group">
                                <div class="settings-row-copy min-w-0">
                                  <strong class="break-all">{site.origin}</strong>
                                  <Show when={site.subdomains}>
                                    <span>and subdomains</span>
                                  </Show>
                                </div>
                                <button
                                  type="button"
                                  class="settings-preference-action shrink-0"
                                  aria-label={`Remove ${site.origin}`}
                                  onClick={() =>
                                    void edit((s) => ({ ...s, sites: s.sites.filter((x) => x.origin !== site.origin) }))
                                  }
                                >
                                  Remove
                                </button>
                              </div>
                            )}
                          </For>
                        </div>
                      </Section>
                    </Show>
                    <Show when={blocked().length > 0}>
                      <Section title="Blocked sites" description="Applies to browsing and web fetch.">
                        <div class="settings-card settings-preferences-card">
                          <For each={blocked()}>
                            {(host) => (
                              <div class="settings-row settings-preference-row group">
                                <div class="settings-row-copy min-w-0">
                                  <strong class="break-all">{host}</strong>
                                </div>
                                <button
                                  type="button"
                                  class="settings-preference-action shrink-0"
                                  aria-label={`Unblock ${host}`}
                                  onClick={() => void unblock(host)}
                                >
                                  Unblock
                                </button>
                              </div>
                            )}
                          </For>
                        </div>
                      </Section>
                    </Show>
                    <Show when={links().length > 0}>
                      <Section
                        title="Links from visuals"
                        description="These links open from local visuals without asking."
                      >
                        <div class="settings-card settings-preferences-card">
                          <For each={current().linkSites}>
                            {(site) => (
                              <div class="settings-row settings-preference-row group">
                                <div class="settings-row-copy min-w-0">
                                  <strong class="break-all">{site}</strong>
                                </div>
                                <button
                                  type="button"
                                  class="settings-preference-action shrink-0"
                                  aria-label={`Ask again for ${site}`}
                                  onClick={() =>
                                    void edit((s) => ({ ...s, linkSites: s.linkSites.filter((x) => x !== site) }))
                                  }
                                >
                                  Remove
                                </button>
                              </div>
                            )}
                          </For>
                        </div>
                      </Section>
                    </Show>
                  </Options>
                  <Options
                    title="Research sites"
                    status={`${defaults().length} by default · Publishers ${current().scholarly ? "on" : "off"}`}
                  >
                    <div class="settings-card settings-preferences-card">
                      <div class="settings-list-item">
                        <div class="settings-row settings-preference-row" data-row="scholarly">
                          <div class="settings-row-copy">
                            <strong>Scholarly publishers and university sign-in</strong>
                            <span>
                              Let the agent open these sites without asking.{" "}
                              <button
                                type="button"
                                class="settings-inline-link"
                                aria-expanded={open()}
                                aria-controls="browser-scholarly-domains"
                                onClick={() => setOpen(!open())}
                              >
                                {open() ? "Hide" : "Show"} {scholarly().length}{" "}
                                {scholarly().length === 1 ? "domain" : "domains"}
                              </button>
                            </span>
                          </div>
                          <Switch hideLabel checked={current().scholarly} onChange={toggle("scholarly")}>
                            Scholarly publishers and university sign-in
                          </Switch>
                        </div>
                        <Show when={open()}>
                          <div id="browser-scholarly-domains" class="settings-preference-disclosure">
                            <ul class="settings-preference-domain-list" aria-label="Scholarly domains">
                              <For each={scholarly()}>{(domain) => <li>{domain}</li>}</For>
                            </ul>
                          </div>
                        </Show>
                      </div>
                    </div>
                    <Section
                      title="Approved by default"
                      description="HTTPS only. Remove a site to require approval again."
                    >
                      <div class="settings-card settings-preferences-card" data-section="research">
                        <For
                          each={defaults()}
                          fallback={
                            <p class="settings-card-empty" role="status">
                              No research sites.
                            </p>
                          }
                        >
                          {(site) => (
                            <div class="settings-row settings-preference-row group">
                              <div class="settings-row-copy min-w-0">
                                <strong class="break-all">{site.origin}</strong>
                                <Show when={site.subdomains}>
                                  <span>and subdomains</span>
                                </Show>
                              </div>
                              <button
                                type="button"
                                class="settings-preference-action shrink-0"
                                aria-label={`Remove ${site.origin} from research sites`}
                                onClick={() =>
                                  void edit((s) =>
                                    (s.researchRemoved ?? []).includes(site.origin)
                                      ? undefined
                                      : { ...s, researchRemoved: [...(s.researchRemoved ?? []), site.origin] },
                                  )
                                }
                              >
                                Remove
                              </button>
                            </div>
                          )}
                        </For>
                      </div>
                    </Section>
                  </Options>
                  <Options
                    title={bridge() ? "Privacy and sign-ins" : "Privacy"}
                    status={
                      profile() ? (profile()?.persistent ? "Encrypted sign-ins" : "This session only") : undefined
                    }
                  >
                    <p data-slot="browser-privacy">{PRIVACY}</p>
                    <p>Turn off web browsing to remove the agent’s browser tool.</p>
                    <Show when={bridge()?.websitesOnly}>
                      <p>
                        Use your system browser for downloads. Local pages and agent file transfers are unavailable
                        here.
                      </p>
                    </Show>

                    <Show when={active()}>
                      <p>
                        All projects use the active profile. Each profile has separate sign-ins, bookmarks and saved
                        pages.
                      </p>
                    </Show>
                    <Show when={bridge()}>
                      <Section title="Sign-ins">
                        <div class="settings-card settings-preferences-card">
                          <Show when={profile() && active() !== "temporary"}>
                            <p class="settings-card-empty" role="status">
                              {profile()?.persistent
                                ? KEPT
                                : bridge()?.websitesOnly
                                  ? "Secure storage is unavailable. Sign-ins last until OpenScience closes."
                                  : NOT_KEPT}
                            </p>
                          </Show>
                          <div class="settings-row settings-preference-row">
                            <div class="settings-row-copy">
                              <span>Clears site data, bookmarks, saved tabs and pages in the active profile.</span>
                              <Show when={notice()}>
                                <span role="status">{notice()}</span>
                              </Show>
                            </div>
                            <button
                              type="button"
                              class="settings-preference-action shrink-0"
                              onClick={() => void signOut()}
                            >
                              Sign out of all sites
                            </button>
                          </div>
                        </div>
                      </Section>
                    </Show>
                  </Options>
                </div>
              </>
            )}
          </Show>
        </PanelBody>
      </div>
    </PanelScroll>
  )
}
