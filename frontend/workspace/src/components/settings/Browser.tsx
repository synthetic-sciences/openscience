import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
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
        <PanelHeader
          title="Browser"
          description="Choose what the built-in browser may do and which sites it may use."
        />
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
                <Show when={bridge()?.selectProfile && active()}>
                  {(currentProfile) => (
                    <Section
                      title="Browser profile"
                      description="Sign-ins and saved pages stay separate. All projects use the active profile."
                    >
                      <div class="settings-card settings-preferences-card">
                        <div class="settings-row settings-preference-row" data-row="browser-profile">
                          <div class="settings-row-copy">
                            <strong>{profileLabel(currentProfile())} is active</strong>
                            <span id="browser-profile-status" role="status">
                              {next() && next() !== currentProfile()
                                ? `Quit and reopen OpenScience to use ${profileLabel(next()!)}.`
                                : currentProfile() === "temporary"
                                  ? "Could not read your saved choice. This session is temporary. Choose a profile for next time."
                                  : "Choose the profile to use when you next open the desktop app."}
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
                      </div>
                    </Section>
                  )}
                </Show>
                <Show when={profileError()}>
                  <div class="settings-alert" data-tone="critical" role="alert">
                    {profileError()}
                  </div>
                </Show>
                <Section
                  title="Browser"
                  description="Turning web browsing off removes the browser tool from the agent."
                >
                  <p class="settings-card-empty" data-slot="browser-privacy">
                    {PRIVACY}
                  </p>
                  <div class="settings-card settings-preferences-card">
                    <div class="settings-row settings-preference-row" data-row="web">
                      <div class="settings-row-copy">
                        <strong>Web browsing</strong>
                        <span>Let the agent open, read and use websites in the Browser pane.</span>
                        <Show when={bridge()?.websitesOnly}>
                          <span>
                            Use your system browser for downloads. This desktop supports websites only, without agent
                            file transfers or local HTML pages.
                          </span>
                        </Show>
                      </div>
                      <Switch hideLabel checked={current().web} onChange={toggle("web")}>
                        Web browsing
                      </Switch>
                    </div>
                    <Show when={!bridge()?.websitesOnly}>
                      <div class="settings-row settings-preference-row" data-row="visuals">
                        <div class="settings-row-copy">
                          <strong>Visuals</strong>
                          <span>Let the agent show its own pages and figures in the Browser pane.</span>
                        </div>
                        <Switch hideLabel checked={current().visuals} onChange={toggle("visuals")}>
                          Visuals
                        </Switch>
                      </div>
                    </Show>
                  </div>
                </Section>

                <Section title="Approved sites" description="The agent may use these sites without asking.">
                  <div class="settings-card settings-preferences-card">
                    <For
                      each={current().sites}
                      fallback={
                        <p class="settings-card-empty" role="status">
                          No approved sites.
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

                <Section
                  title="Research sites"
                  description="Approved by default over https, with their subdomains where shown. A site you remove is asked about again, and is not added back."
                >
                  <div class="settings-card settings-preferences-card" data-section="research">
                    <For
                      each={research().filter((site) => !(current().researchRemoved ?? []).includes(site.origin))}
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

                <Show when={!bridge()?.websitesOnly}>
                  <Section
                    title="Opened from visuals without asking"
                    description="Links in the agent's visuals to these sites open without asking. Remove one to be asked again."
                  >
                    <div class="settings-card settings-preferences-card">
                      <For
                        each={current().linkSites}
                        fallback={
                          <p class="settings-card-empty" role="status">
                            No sites.
                          </p>
                        }
                      >
                        {(site) => (
                          <div class="settings-row settings-preference-row group">
                            <strong class="break-all min-w-0">{site}</strong>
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
                <Section
                  title="Blocked sites"
                  description="The agent cannot use these sites, and web fetch honours the list too. Remove one to unblock it."
                >
                  <div class="settings-card settings-preferences-card">
                    <For
                      each={blocked()}
                      fallback={
                        <p class="settings-card-empty" role="status">
                          No blocked sites.
                        </p>
                      }
                    >
                      {(host) => (
                        <div class="settings-row settings-preference-row group">
                          <strong class="break-all min-w-0">{host}</strong>
                          <button
                            type="button"
                            class="settings-preference-action shrink-0"
                            aria-label={`Unblock ${host}`}
                            onClick={() => void unblock(host)}
                          >
                            Remove
                          </button>
                        </div>
                      )}
                    </For>
                  </div>
                </Section>

                <Section
                  title="Publishers"
                  description="Sites for reading papers and signing in through your institution."
                >
                  <div class="settings-card settings-preferences-card">
                    <div class="settings-list-item">
                      <div class="settings-row settings-preference-row" data-row="scholarly">
                        <div class="settings-row-copy">
                          <strong>Scholarly publishers and university sign-in</strong>
                          <span>
                            Approve a maintained set of publisher and institution sign-in sites.{" "}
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
                </Section>

                <Show when={bridge()}>
                  <Section title="Sign-ins" description="Sites you signed in to in the Browser pane.">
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
                          <strong>Sign out of all sites</strong>
                          <Show when={active()}>
                            {(name) => <span>Clears site data and saved pages in {profileLabel(name())} only.</span>}
                          </Show>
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
              </>
            )}
          </Show>
        </PanelBody>
      </div>
    </PanelScroll>
  )
}
