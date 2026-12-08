import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { GlobalWindow } from "happy-dom"
import { FOCUS_KIND, GESTURE_MS, createPersonSites } from "../../../../frontend/desktop/src/visual/person-sites.mjs"

const LISTS = { origins: ["https://approved.org"], domains: ["https://*.wiki.org"], blocked: ["bad.org"] }

class Contents extends EventEmitter {
  click(button = "left") {
    this.emit("before-mouse-event", {}, { type: "mouseDown", button })
    this.emit("before-mouse-event", {}, { type: "mouseUp", button })
  }
  /** A key, then a moment for the shell's look at where the focus is (well before any commit). */
  async key(key = "Enter", code = key) {
    this.emit("before-input-event", {}, { type: "keyDown", key, code })
    for (let i = 0; i < 3; i++) await Promise.resolve()
  }
  /** One main-frame navigation as Electron 44 reports it: start, redirects, commit. */
  navigate(url: string, redirects: string[] = []) {
    this.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false }, url, false, true)
    for (const to of redirects) this.emit("did-redirect-navigation", { url: to, isMainFrame: true }, to)
    this.emit("did-navigate", {}, redirects.at(-1) ?? url, 200, "OK")
  }
}

function setup() {
  let time = 1_000_000
  let agent = false
  // Where the page's focus is when a key comes: a link or nothing, a single-line text input,
  // another editable field (a text area, an editable area), or unreadable.
  let focus: "none" | "line" | "editable" | "error" = "none"
  const focusKind = async () => {
    if (focus === "error") throw new Error("the page did not answer")
    return focus
  }
  const sites = createPersonSites({ driving: () => agent, now: () => time, focusKind })
  const tab = new Contents()
  sites.attach("s1", "w1", tab)
  return {
    sites,
    tab,
    advance: (ms: number) => (time += ms),
    drive: (on: boolean) => (agent = on),
    focusIn: (where: "none" | "line" | "editable" | "error") => (focus = where),
  }
}

test("an address the person entered in the pane, and a link they clicked (with its server redirects), are theirs", async () => {
  const { sites, tab, advance } = setup()
  sites.paneLoad("s1", "w1", "https://mail.example.com")
  tab.navigate("https://mail.example.com/")
  expect(sites.of("s1")).toEqual(["https://mail.example.com"])
  advance(5_000)
  tab.click()
  advance(40)
  tab.navigate("https://clicked.example/x")
  // A search result's redirect: the origin it lands on is the one the person followed.
  advance(5_000)
  await tab.key()
  tab.navigate("https://hop.example/r", ["https://landed.example/paper"])
  expect(sites.of("s1")).toEqual(["https://mail.example.com", "https://clicked.example", "https://landed.example"])
  expect(sites.of("s2")).toEqual([])
})

test("only a primary-button click or Enter/Space is a gesture: other buttons and keys are not", async () => {
  const { sites, tab, advance } = setup()
  const tries: [() => unknown, string][] = [
    [() => tab.click("right"), "https://right.example/"],
    [() => tab.click("middle"), "https://middle.example/"],
    [() => tab.emit("before-mouse-event", {}, { type: "mouseDown", button: "left" }), "https://down-only.example/"],
    [() => tab.key("Tab"), "https://tab.example/"],
    [() => tab.key("ArrowDown"), "https://arrow.example/"],
    [() => tab.key("c"), "https://letter.example/"],
  ]
  for (const [gesture, url] of tries) {
    await gesture()
    tab.navigate(url)
    advance(GESTURE_MS + 1)
  }
  expect(sites.of("s1")).toEqual([])
  await tab.key(" ", "Space")
  tab.navigate("https://space.example/")
  expect(sites.of("s1")).toEqual(["https://space.example"])
})

test("cleanup 7: Enter in a single-line text input or on a link is a gesture; Space in a field, and Enter in a text area or editable area, are not", async () => {
  const { sites, tab, advance, focusIn } = setup()
  const tryKey = async (where: "none" | "line" | "editable" | "error", key: string, url: string) => {
    focusIn(where)
    await tab.key(key, key === " " ? "Space" : key)
    tab.navigate(url)
    advance(GESTURE_MS + 1)
  }
  // Typing a space in a text box, or Enter in a text area or an editable area: not the person's move.
  await tryKey("line", " ", "https://space-in-input.example/")
  await tryKey("editable", " ", "https://space-in-textarea.example/")
  await tryKey("editable", "Enter", "https://enter-in-textarea.example/")
  // The focus could not be read: not counted either.
  await tryKey("error", "Enter", "https://unknown-focus.example/")
  expect(sites.of("s1")).toEqual([])
  // Enter in a site's search box (a single-line input) sends the search: the person's.
  await tryKey("line", "Enter", "https://search-results.example/")
  // Enter or Space on a focused link or button: the person's.
  await tryKey("none", "Enter", "https://link.example/")
  await tryKey("none", " ", "https://button.example/")
  // A left click counts wherever the focus is.
  focusIn("editable")
  tab.click()
  tab.navigate("https://clicked.example/")
  expect(sites.of("s1")).toEqual([
    "https://search-results.example",
    "https://link.example",
    "https://button.example",
    "https://clicked.example",
  ])
})

test("what the page does in response to the person's click within the window counts, as in Chrome: a timer or a script hop", async () => {
  const { sites, tab, advance } = setup()
  // The page's click handler sets a timer that navigates 300 ms later.
  tab.click()
  advance(300)
  tab.navigate("https://timer-after-click.example/")
  // A keypress handler that navigates at once.
  advance(5_000)
  await tab.key("Enter")
  tab.navigate("https://script-after-key.example/")
  expect(sites.of("s1")).toEqual(["https://timer-after-click.example", "https://script-after-key.example"])
})

test("navigations the page starts by itself are not the person's: script, meta refresh, a timer, pushState", () => {
  const { sites, tab, advance } = setup()
  // Script on load, or a meta refresh: no gesture at all.
  tab.navigate("https://script.example/")
  sites.paneLoad("s1", "w1", "https://typed.example/")
  tab.navigate("https://typed.example/")
  // The typed page refreshes itself to another site.
  tab.navigate("https://meta.example/")
  // A timer long after the person's click.
  tab.click()
  advance(GESTURE_MS + 2_000)
  tab.navigate("https://timer.example/")
  // One gesture starts one navigation: the page's own next hop is not the person's.
  tab.click()
  tab.navigate("https://clicked.example/")
  tab.navigate("https://chained.example/")
  // An in-page change.
  tab.click()
  tab.emit("did-start-navigation", { url: "https://pushed.example/#x", isMainFrame: true, isSameDocument: true })
  tab.emit("did-navigate-in-page", {}, "https://pushed.example/#x", true)
  advance(GESTURE_MS + 1)
  // A pane mark is for its own address only; a history step's mark waits briefly.
  sites.paneLoad("s1", "w1", "https://asked-for.example/")
  tab.navigate("https://somewhere-else.example/")
  sites.paneLoad("s1", "w1", undefined)
  advance(5_000)
  tab.navigate("https://late.example/")
  expect(sites.of("s1")).toEqual(["https://typed.example", "https://clicked.example"])
})

test("nothing counts while the agent drives the tab, and only https origins without credentials are kept", () => {
  const { sites, tab, drive, advance } = setup()
  drive(true)
  // The agent's input and loads.
  tab.click()
  tab.navigate("https://agent.example/")
  sites.paneLoad("s1", "w1", "https://agent-time.example/")
  tab.navigate("https://agent-time.example/")
  tab.click()
  drive(false)
  tab.navigate("https://after-agent.example/")
  advance(5_000)
  for (const url of ["http://insecure.example/", "https://user:pw@creds.example/"]) {
    sites.paneLoad("s1", "w1", url)
    tab.navigate(url)
  }
  expect(sites.of("s1")).toEqual([])
})

test("the person's origins join a command's lists, per conversation, until forgotten", () => {
  const { sites, tab } = setup()
  sites.paneLoad("s1", "w1", "https://mail.example.com/")
  tab.navigate("https://mail.example.com/")
  expect(sites.merge("s1", LISTS)).toEqual({ ...LISTS, origins: ["https://approved.org", "https://mail.example.com"] })
  expect(sites.merge("s2", LISTS)).toBe(LISTS)
  expect(sites.merge("s1", undefined)).toBeUndefined()
  sites.forget("s1")
  expect(sites.of("s1")).toEqual([])
})

test("cleanup 7: the page's focus kind: a single-line text input, another editable field, or neither", async () => {
  const cases: [string, string][] = [
    [`<input id="f">`, "line"],
    [`<input id="f" type="text">`, "line"],
    [`<input id="f" type="search">`, "line"],
    [`<input id="f" type="url">`, "line"],
    [`<input id="f" type="email">`, "line"],
    [`<input id="f" type="tel">`, "line"],
    [`<input id="f" type="number">`, "line"],
    // Not a single-line field the ruling counts: a password field, a date, a text area, an editable area.
    [`<input id="f" type="password">`, "editable"],
    [`<input id="f" type="date">`, "editable"],
    [`<textarea id="f"></textarea>`, "editable"],
    [`<div id="f" contenteditable="true" tabindex="0">x</div>`, "editable"],
    [`<a id="f" href="/next">Next</a>`, "none"],
    [`<button id="f">Go</button>`, "none"],
    [`<input id="f" type="submit">`, "none"],
    [`<input id="f" type="checkbox">`, "none"],
  ]
  const kind = (window: GlobalWindow) => new Function("document", `return ${FOCUS_KIND}`)(window.document)
  for (const [html, expected] of cases) {
    const window = new GlobalWindow({ url: "https://page.example/" })
    try {
      window.document.body.innerHTML = html
      ;(window.document.getElementById("f") as unknown as { focus(): void }).focus()
      expect([html, kind(window)]).toEqual([html, expected])
    } finally {
      await window.happyDOM.close()
    }
  }
  // Nothing focused: the body, not a field.
  const window = new GlobalWindow({ url: "https://page.example/" })
  expect(kind(window)).toBe("none")
  await window.happyDOM.close()
})
