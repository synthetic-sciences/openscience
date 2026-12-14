import { afterEach, expect, test } from "bun:test"
import { GlobalWindow } from "happy-dom"
import { readingExpression } from "../../../../frontend/desktop/src/visual/web-reading.mjs"
import { copyRegion } from "../../../../frontend/desktop/src/visual/web-region.mjs"
import {
  EXTRACT_CAPS,
  PASSWORD_TRACKER,
  READ_CAPS,
  SUBMIT_WATCH,
  extractExpression,
  guardExpression,
  readExpression,
  refuseExpression,
} from "../../../../frontend/desktop/src/visual/web-page.mjs"

// Each script runs in one frame's isolated world: `window` and `document` are
// that world's. A happy-dom window stands in for it, and the expression is
// evaluated the way the executor sends it: as source, not as a function value.
const opened: GlobalWindow[] = []

function page(html: string, url = "https://example.org/dir/page") {
  const window = new GlobalWindow({ url })
  opened.push(window)
  window.document.body.innerHTML = html
  const run = (expression: string) =>
    new Function("window", "document", `return (${expression})`)(window, window.document)
  return { window, document: window.document, run }
}

afterEach(async () => {
  for (const window of opened.splice(0)) await window.happyDOM.close()
})

const words = (n: number, word: string) => Array.from({ length: n }, () => word).join(" ")

test("reading tools extract bounded text without links, markup or field content only on request", () => {
  const { document, run } = page(
    '<nav>Top bar</nav><article><h2>Abstract</h2><strong>First observation</strong><input type="search" value="private"></article>',
  )
  document.title = "The results"
  expect(run(readingExpression(false))).toEqual({ title: "The results" })
  expect(run(readingExpression(true))).toEqual({
    title: "The results",
    text: "Abstract\nFirst observation",
    truncated: false,
  })
  document.body.textContent = "z".repeat(105_000)
  const long = run(readingExpression(true))
  expect(long.truncated).toBe(true)
  expect(long.text.length).toBe(100_000)
})

test("reader and region checks fail closed for credentials, hidden forms and embedded frames", () => {
  for (const source of [
    "<h1>Sign in</h1>",
    '<input type="email">',
    '<input autocomplete="one-time-code" type="search">',
    "<input type=password hidden>",
    '<input type="text" autocomplete="cc-number">',
    "<iframe></iframe>",
    "<p contenteditable>Draft</p>",
  ]) {
    const { run } = page("<p>Private</p>" + source)
    expect(run(readingExpression(true))).toBeUndefined()
    expect(run(readingExpression(false))).toBeUndefined()
  }
  const { document, run } = page("<article>Private</article>")
  const shadow = document.querySelector("article")!.attachShadow({ mode: "open" })
  shadow.innerHTML = "<input type=password>"
  expect(run(readingExpression(false))).toBeUndefined()
  shadow.replaceChildren()
  document.title = "Log In"
  expect(run(readingExpression(false))).toBeUndefined()
})

test("the desktop captures only the confirmed rectangle and rechecks page access before copying", async () => {
  const box = { width: 600, height: 400 }
  const rect = { x: 10, y: 30, width: 250, height: 120 }
  const captures: unknown[] = []
  const copies: unknown[] = []
  const image = { isEmpty: () => false }
  const contents = {
    capturePage: async (region: unknown) => {
      captures.push(region)
      return image
    },
  }
  const write = async (value: unknown) => void copies.push(value)
  for (const invalid of [
    { x: -1 },
    { y: 300 },
    { width: 0 },
    { height: 1 },
    { width: 601 },
    { height: 5.5 },
    { x: NaN },
  ]) {
    expect(await copyRegion(contents, { ...rect, ...invalid }, box, () => true, write)).toBe(false)
  }
  expect(await copyRegion(contents, rect, box, () => false, write)).toBe(false)
  expect(captures).toEqual([])
  expect(await copyRegion(contents, rect, box, () => captures.length === 0, write)).toBe(false)
  expect(captures).toEqual([rect])
  expect(copies).toEqual([])
  expect(await copyRegion(contents, rect, box, () => true, write)).toBe(true)
  expect(captures).toEqual([rect, rect])
  expect(copies).toEqual([image])
})

test("read puts main content first, drops nav and hidden text, and caps text at 20 000 chars", () => {
  const story = words(40, "mainword")
  const { document, run } = page(`
    <header><a href="/home">Site banner</a></header>
    <nav>NAVTEXT <a href="/menu">Menu link</a></nav>
    <div>Intro before main</div>
    <main><h1>Heading</h1><p>${story}</p><a href="story/next">Next part</a></main>
    <aside>ASIDETEXT</aside>
    <div hidden>HIDDENATTR</div>
    <div aria-hidden="true">ARIAHIDDEN</div>
    <div style="display:none">DISPLAYNONE</div>
    <div style="visibility:hidden">INVISIBLE</div>
    <script>var SCRIPTTEXT = 1</script><style>.STYLETEXT{}</style>
    <template><p>TEMPLATETEXT</p></template>
    <footer>FOOTTEXT</footer>
    <p>Closing words</p>`)
  document.title = "A page"
  const result = run(readExpression(READ_CAPS))
  expect(result.title).toBe("A page")
  expect(result.text.startsWith("Heading")).toBe(true)
  expect(result.text.indexOf("mainword")).toBeLessThan(result.text.indexOf("Intro before main"))
  expect(result.text).toContain("Closing words")
  for (const dropped of [
    "NAVTEXT",
    "Site banner",
    "ASIDETEXT",
    "HIDDENATTR",
    "ARIAHIDDEN",
    "DISPLAYNONE",
    "INVISIBLE",
    "SCRIPTTEXT",
    "STYLETEXT",
    "TEMPLATETEXT",
    "FOOTTEXT",
  ])
    expect(result.text).not.toContain(dropped)
  // Links from the main content come first; navigation links are still listed after.
  expect(result.links[0]).toEqual({ text: "Next part", href: "https://example.org/dir/story/next" })
  expect(result.links.map((l: { text: string }) => l.text)).toContain("Menu link")
  expect(result.truncated).toBe(false)

  // Short main content (under 200 chars) is read in document order.
  const short = page(`<p>First paragraph</p><main>Tiny main</main>`).run(readExpression(READ_CAPS))
  expect(short.text.indexOf("First paragraph")).toBeLessThan(short.text.indexOf("Tiny main"))

  // Indentation does not count toward the 200 chars that make content "main".
  const indent = " ".repeat(300)
  const indented = page(`<p>Before</p><main>${indent}<div>${indent}</div>${words(50, "body")}</main>`).run(
    readExpression(READ_CAPS),
  )
  expect(indented.text.startsWith("body")).toBe(true)

  // The cap holds for many paragraphs and for one enormous text node.
  const many = page(Array.from({ length: 40 }, () => `<p>${words(200, "word")}</p>`).join("")).run(
    readExpression(READ_CAPS),
  )
  expect(many.text.length).toBeLessThanOrEqual(20_000)
  expect(many.text.length).toBeGreaterThan(19_000)
  expect(many.truncated).toBe(true)
  const huge = page(`<p>${"x".repeat(2_000_000)}</p>`).run(readExpression(READ_CAPS))
  expect(huge.text.length).toBe(20_000)
  expect(huge.truncated).toBe(true)
  expect(READ_CAPS).toEqual({ text: 20_000, links: 200, fields: 100 })
})

test("read caps links at 200 and fields at 100, and lists fields by name, type and label", () => {
  const links = page(Array.from({ length: 250 }, (_, i) => `<a href="/p${i}">L${i}</a>`).join(" ")).run(
    readExpression(READ_CAPS),
  )
  expect(links.links).toHaveLength(200)
  expect(links.truncated).toBe(true)

  const fields = page(
    `<input type="hidden" name="csrf" value="tok">` +
      Array.from({ length: 120 }, (_, i) => `<input name="f${i}" value="v${i}">`).join(""),
  ).run(readExpression(READ_CAPS))
  expect(fields.fields).toHaveLength(100)
  expect(fields.truncated).toBe(true)
  expect(fields.fields.some((f: { name: string }) => f.name === "csrf")).toBe(false)

  const { run } = page(`
    <label for="q">Search articles</label><input id="q" name="query" type="search" value="typed words">
    <input name="email" type="email" aria-label="Email address">
    <input name="city" placeholder="Your city">
    <select name="year"><option>2024</option></select>
    <textarea name="note">draft note</textarea>`)
  const result = run(readExpression(READ_CAPS))
  expect(result.fields).toEqual([
    { name: "query", type: "search", label: "Search articles" },
    { name: "email", type: "email", label: "Email address" },
    { name: "city", type: "text", label: "Your city" },
    { name: "year", type: "select-one", label: "" },
    { name: "note", type: "textarea", label: "" },
  ])
  expect(JSON.stringify(result)).not.toContain("typed words")
  expect(JSON.stringify(result)).not.toContain("draft note")
})

test("read never returns a password value, including one revealed as type=text", () => {
  const { document, run } = page(`<form><label for="pw">Password</label>
    <input id="pw" name="pw" type="password" value="hunter2"></form>`)
  run(PASSWORD_TRACKER)
  const input = document.querySelector("input") as unknown as {
    value: string
    setAttribute(n: string, v: string): void
  }
  input.value = "hunter2-typed"
  input.setAttribute("type", "text")
  const result = run(readExpression(READ_CAPS))
  const json = JSON.stringify(result)
  expect(json).not.toContain("hunter2")
  expect(result.fields).toEqual([{ name: "pw", type: "password", label: "Password" }])
  expect(result.signIn.password).toBe(true)
  expect(run(refuseExpression({ selector: "input" }))).toBe(true)

  // Extract over the same form never carries the value either.
  const table = page(`<table><tr><th>Field</th></tr><tr><td><input type="password" value="hunter2"></td></tr></table>`)
  table.run(PASSWORD_TRACKER)
  expect(JSON.stringify(table.run(extractExpression("table", "table", EXTRACT_CAPS)))).not.toContain("hunter2")
})

test("a password field created and retyped before the observer runs is still tracked", () => {
  const { document, run } = page(`<form id="f"></form>`)
  run(PASSWORD_TRACKER)
  const late = document.createElement("input")
  late.id = "late"
  late.setAttribute("type", "password")
  document.querySelector("#f")!.appendChild(late)
  late.setAttribute("type", "text")
  // Same task: the observer's callback has not run yet.
  expect(run(refuseExpression({ selector: "#late" }))).toBe(true)

  // A field marked by autocomplete alone counts as a password field.
  const auto = page(`<input id="n" autocomplete="username new-password">`)
  expect(auto.run(refuseExpression({ selector: "#n" }))).toBe(true)

  // An ordinary field is not refused, and neither is a missing one.
  const plain = page(`<input id="t" name="q">`)
  expect(plain.run(refuseExpression({ selector: "#t" }))).toBe(false)
  expect(plain.run(refuseExpression({ selector: "#missing" }))).toBe(false)
})

test("a password field the observer cannot see is tracked when it is focused or typed in", () => {
  const { document, run } = page(`<div id="host"></div>`)
  run(PASSWORD_TRACKER)
  // A shadow root is outside the document observer's reach.
  const root = (document.querySelector("#host") as unknown as { attachShadow(o: object): ShadowRootLike }).attachShadow(
    {
      mode: "open",
    },
  )
  root.innerHTML = `<input id="inner" type="password">`
  const inner = root.querySelector("#inner")!
  inner.dispatchEvent(
    new (document.defaultView as unknown as typeof globalThis).Event("input", { bubbles: true, composed: true }),
  )
  inner.setAttribute("type", "text")
  inner.focus()
  // No target: the focused element (through open shadow roots) is checked.
  expect(run(refuseExpression({}))).toBe(true)
})

type ShadowRootLike = {
  innerHTML: string
  querySelector(s: string): (Element & { focus(): void }) | null
}

test("refusePassword at a point checks the element there, and a label pointing at a password field", () => {
  const { document, window, run } = page(`<label id="lab" for="pw">Password</label><input id="pw" type="password">
    <input id="name">`)
  run(PASSWORD_TRACKER)
  const at = (selector: string) => {
    ;(document.defaultView as any).Document.prototype.elementFromPoint = () => document.querySelector(selector)
  }
  at("#pw")
  expect(run(refuseExpression({ point: { x: 10, y: 10 } }))).toBe(true)
  at("#lab")
  expect(run(refuseExpression({ point: { x: 10, y: 10 } }))).toBe(true)
  expect(run(refuseExpression({ selector: "#lab" }))).toBe(true)
  at("#name")
  expect(run(refuseExpression({ point: { x: 10, y: 10 } }))).toBe(false)
  void window

  // The element at the point is often the label's inner text, for a label by `for` or one wrapping the field.
  const inner = page(`<label for="pw"><span id="s">Password</span></label><input id="pw" type="password">
    <label><b id="w">Secret</b> <input type="password"></label>`)
  inner.run(PASSWORD_TRACKER)
  const point = (selector: string) => {
    ;(inner.document.defaultView as any).Document.prototype.elementFromPoint = () =>
      inner.document.querySelector(selector)
  }
  point("#s")
  expect(inner.run(refuseExpression({ point: { x: 10, y: 10 } }))).toBe(true)
  expect(inner.run(refuseExpression({ selector: "#s" }))).toBe(true)
  point("#w")
  expect(inner.run(refuseExpression({ point: { x: 10, y: 10 } }))).toBe(true)
})

test("refusePassword holds for a target named by text: the label's text, and a wrapper of the field", () => {
  const { document, run } = page(`<label id="lab" for="pw">Password</label><input id="pw" type="password">
    <div id="wrap"><span>Your secret here</span><input id="pw2" type="password"></div>
    <label id="name-label" for="name">Name</label><input id="name">`)
  run(PASSWORD_TRACKER)
  expect(run(refuseExpression({ selector: 'label:has-text("Password")' }))).toBe(true)
  expect(run(refuseExpression({ selector: 'text="Password"' }))).toBe(true)
  // The wrapper's centre is the password field.
  ;(document.defaultView as any).Document.prototype.elementFromPoint = () => document.querySelector("#pw2")
  // Read through the prototype (a page cannot shadow it), so the box is given there.
  const proto = (document.defaultView as unknown as { Element: { prototype: any } }).Element.prototype
  const box = proto.getBoundingClientRect
  proto.getBoundingClientRect = function (this: Element) {
    return this.id === "wrap" ? { x: 0, y: 0, width: 200, height: 40 } : box.call(this)
  }
  expect(run(refuseExpression({ selector: 'div:has-text("Your secret here")' }))).toBe(true)
  // Not a password field: allowed.
  ;(document.defaultView as any).Document.prototype.elementFromPoint = () => document.querySelector("#name")
  expect(run(refuseExpression({ selector: 'text="Name"' }))).toBe(false)
})

test("a textarea marked for a password is tracked like a password field", () => {
  const { run } = page(`<textarea id="t" name="secret" autocomplete="current-password">hunter2</textarea>`)
  run(PASSWORD_TRACKER)
  expect(run(refuseExpression({ selector: "#t" }))).toBe(true)
  const result = run(readExpression(READ_CAPS))
  expect(result.fields).toEqual([{ name: "secret", type: "password", label: "" }])
  expect(result.signIn.password).toBe(true)
  expect(JSON.stringify(result)).not.toContain("hunter2")
})

test("signIn.password counts only visible password fields (a hidden header login does not)", () => {
  const hidden = page(`
    <header><form class="login" style="display:none"><input type="password" name="hp"></form></header>
    <div hidden><input type="password"></div>
    <div style="visibility:hidden"><input type="password"></div>
    <div style="opacity:0"><input type="password"></div>
    <main>${words(60, "article")}</main>`)
  hidden.run(PASSWORD_TRACKER)
  const quiet = hidden.run(readExpression(READ_CAPS))
  expect(quiet.signIn).toEqual({ password: false, otp: false })

  const shown = page(`<main>${words(60, "article")}</main><form><input type="password" name="pw"></form>`)
  shown.run(PASSWORD_TRACKER)
  expect(shown.run(readExpression(READ_CAPS)).signIn.password).toBe(true)

  // A visible header login is visible: it counts.
  const header = page(`<header><form><input type="password" name="pw"></form></header>`)
  expect(header.run(readExpression(READ_CAPS)).signIn.password).toBe(true)

  // aria-hidden hides text from reading, not a login the person can see.
  const aria = page(`<div aria-hidden="true">Behind a dialog <form><input type="password" name="apw"></form></div>`)
  const behind = aria.run(readExpression(READ_CAPS))
  expect(behind.signIn.password).toBe(true)
  expect(behind.fields).toEqual([{ name: "apw", type: "password", label: "" }])
  expect(behind.text).not.toContain("Behind a dialog")
})

test("signIn.otp detects one-time-code fields", () => {
  const otp = (html: string) => page(html).run(readExpression(READ_CAPS)).signIn.otp
  expect(otp(`<input autocomplete="one-time-code" name="x">`)).toBe(true)
  expect(otp(`<input inputmode="numeric" name="verification_code">`)).toBe(true)
  expect(otp(`<input inputmode="numeric" id="otp-input">`)).toBe(true)
  expect(otp(`<label for="c">Enter your 2FA code</label><input id="c" inputmode="numeric">`)).toBe(true)
  expect(otp(`<input inputmode="numeric" name="zip">`)).toBe(false)
  expect(otp(`<input name="verification_code">`)).toBe(false)
  expect(otp(`<div style="display:none"><input autocomplete="one-time-code"></div>`)).toBe(false)
  // Real prompts: Microsoft, Google, Shibboleth, Okta.
  expect(otp(`<input type="tel" name="otc" id="idTxtBx_SAOTCC_OTC" placeholder="Code">`)).toBe(true)
  expect(otp(`<input type="tel" name="totpPin" id="totpPin" pattern="[0-9 ]*">`)).toBe(true)
  expect(otp(`<input type="text" name="j_tokenNumber" maxlength="8">`)).toBe(true)
  expect(otp(`<input type="text" name="credentials.passcode" maxlength="10">`)).toBe(true)
  expect(otp(`<input type="number" name="pin">`)).toBe(true)
  expect(otp(`<input name="security_pin" pattern="\\d{4}">`)).toBe(true)
  // Not one-time codes: a word that merely contains "pin", a phone number, a long free-text field.
  expect(otp(`<input type="text" name="shipping" maxlength="10" inputmode="numeric">`)).toBe(false)
  expect(otp(`<input type="tel" name="spinner">`)).toBe(false)
  expect(otp(`<input type="tel" name="phone">`)).toBe(false)
  expect(otp(`<input type="text" name="promo_code" maxlength="40">`)).toBe(false)
})

test("extract returns tables with headers and rows, capped at 500 rows", () => {
  const rows = Array.from({ length: 600 }, (_, i) => `<tr><td>r${i}</td><td>${i * 2}</td></tr>`).join("")
  const { run } = page(`
    <table id="t"><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody>${rows}</tbody></table>
    <table id="u"><tr><th>A</th><th>B</th></tr><tr><td>1 <script>NOPE</script></td><td>2</td></tr>
      <tr><td><table><tr><td>nested</td></tr></table></td><td>3</td></tr></table>`)
  const big = run(extractExpression("#t", "table", EXTRACT_CAPS))
  expect(big.items).toHaveLength(1)
  expect(big.items[0].headers).toEqual(["Name", "Value"])
  expect(big.items[0].rows).toHaveLength(500)
  expect(big.items[0].rows[0]).toEqual(["r0", "0"])
  expect(big.truncated).toBe(true)

  // Headers from a first row of <th> cells; nested tables stay inside their cell.
  const small = run(extractExpression("#u", "table", EXTRACT_CAPS))
  expect(small.items).toEqual([
    {
      headers: ["A", "B"],
      rows: [
        ["1", "2"],
        ["nested", "3"],
      ],
    },
  ])
  expect(small.truncated).toBe(false)

  // The 50 000 character cap holds across cells.
  const wide = page(
    `<table>${Array.from({ length: 100 }, () => `<tr><td>${"y".repeat(1_000)}</td></tr>`).join("")}</table>`,
  ).run(extractExpression("table", "table", EXTRACT_CAPS))
  const chars = wide.items[0].rows.flat().join("").length
  expect(chars).toBeLessThanOrEqual(50_000)
  expect(wide.truncated).toBe(true)
  expect(EXTRACT_CAPS).toEqual({ rows: 500, chars: 50_000 })

  // Once the cap is full, the remaining cells are not mapped to empty strings.
  const row = page(
    `<table><tr>${Array.from({ length: 100 }, () => `<td>${"z".repeat(1_000)}</td>`).join("")}</tr></table>`,
  ).run(extractExpression("table", "table", EXTRACT_CAPS))
  expect(row.items[0].rows[0].length).toBeLessThanOrEqual(50)
  expect(row.truncated).toBe(true)
})

test("extract links resolves relative hrefs and keeps link text", () => {
  const { run } = page(`<ul id="l">
    <li><a href="../a">Alpha</a></li>
    <li><a href="https://x.org/b?q=1">Beta <b>bold</b></a></li>
    <li><a href="javascript:alert(1)">Script</a></li>
    <li>No link</li></ul>
    <ol id="o"><li>One</li><li>Two <ul><li>Inner</li></ul></li></ol>`)
  expect(run(extractExpression("#l", "links", EXTRACT_CAPS))).toEqual({
    items: [
      { text: "Alpha", href: "https://example.org/a" },
      { text: "Beta bold", href: "https://x.org/b?q=1" },
    ],
    truncated: false,
  })
  expect(run(extractExpression("#l", "list", EXTRACT_CAPS)).items).toEqual([
    ["Alpha", "Beta bold", "Script", "No link"],
  ])
  expect(run(extractExpression("#o", "list", EXTRACT_CAPS)).items).toEqual([["One", "Two Inner"]])
  expect(run(extractExpression("#o li", "list", EXTRACT_CAPS)).items).toEqual([["One", "Two Inner", "Inner"]])

  // A long link text is clipped to 200 chars; that is not the cap being hit.
  const long = page(`<a href="/x">${"w".repeat(300)}</a>`).run(extractExpression("a", "links", EXTRACT_CAPS))
  expect(long.items[0].text).toHaveLength(200)
  expect(long.truncated).toBe(false)
})

test("read counts text nodes toward its walk budget and caps aria-labelledby at 16 ids", () => {
  const { document, run } = page(`<div id="many"></div>`)
  const many = document.querySelector("#many")!
  for (let i = 0; i < 110_000; i++) many.appendChild(document.createTextNode(""))
  expect(run(readExpression(READ_CAPS)).truncated).toBe(true)

  const ids = Array.from({ length: 20 }, (_, i) => `l${i}`)
  const labelled = page(
    ids.map((id) => `<span id="${id}">${id.toUpperCase()}</span>`).join("") +
      `<input name="f" aria-labelledby="${ids.join(" ")}">`,
  ).run(readExpression(READ_CAPS))
  expect(labelled.fields[0].label).toContain("L15")
  expect(labelled.fields[0].label).not.toContain("L16")
})

test("submitWatch resolves with method, action and password/file flags on submit and can be re-armed", async () => {
  const { document, run } = page(`
    <form id="login" method="POST" action="/login">
      <input name="user"><input type="password" name="pw" value="hunter2">
      <input name="action" value="clobber"><input name="getAttribute" value="clobber">
      <button id="go">Go</button>
    </form>
    <form id="search" action="https://search.example.org/find">
      <input name="q"><button id="alt" formmethod="post" formaction="/alt">Alt</button>
    </form>
    <form id="upload" method="post" action="up"><input id="pick" type="file" name="f"></form>`)
  run(PASSWORD_TRACKER)
  type Form = HTMLFormElement & { requestSubmit(submitter?: unknown): void }
  const forms = new Map(
    ["#login", "#search", "#upload"].map((id) => [id, document.querySelector(id) as unknown as Form]),
  )
  const form = (id: string) => forms.get(id)!
  for (const f of forms.values()) f.addEventListener("submit", (e) => e.preventDefault())
  ;(document.querySelector("#login [name=pw]") as unknown as Element).setAttribute("type", "text")
  // A page cannot hide its form's attributes from the watcher by shadowing them.
  Object.defineProperty(form("#login"), "getAttribute", { value: () => "/fake" })

  const first = run(SUBMIT_WATCH)
  form("#login").requestSubmit()
  const login = await first
  expect(login).toEqual({
    method: "post",
    action: "https://example.org/login",
    password: true,
    file: false,
    at: expect.any(Number),
  })
  expect(JSON.stringify(login)).not.toContain("hunter2")

  // Re-armed: the next submit resolves the next watch.
  const second = run(SUBMIT_WATCH)
  form("#search").requestSubmit()
  expect(await second).toEqual({
    method: "get",
    action: "https://search.example.org/find",
    password: false,
    file: false,
    at: expect.any(Number),
  })

  // A submitter's formmethod and formaction win.
  const third = run(SUBMIT_WATCH)
  form("#search").requestSubmit(document.querySelector("#alt"))
  expect(await third).toEqual({
    method: "post",
    action: "https://example.org/alt",
    password: false,
    file: false,
    at: expect.any(Number),
  })

  // A file field counts only when a file is chosen.
  const empty = run(SUBMIT_WATCH)
  form("#upload").requestSubmit()
  expect((await empty).file).toBe(false)

  // A submit between two watches is not lost.
  Object.defineProperty(document.querySelector("#pick"), "files", { value: [new File(["x"], "x.txt")] })
  form("#upload").requestSubmit()
  expect(await run(SUBMIT_WATCH)).toEqual({
    method: "post",
    action: "https://example.org/dir/up",
    password: false,
    file: true,
    at: expect.any(Number),
  })
})

test("while an agent act types, keys and text bound for a password field are stopped in the page; never otherwise", () => {
  const { window, document, run } = page(`<input id="q"><input id="pw" type="password">`)
  run(PASSWORD_TRACKER)
  const fire = (id: string, type: string) => {
    const event =
      type === "keydown"
        ? new window.KeyboardEvent(type, { key: "a", cancelable: true, bubbles: true })
        : new window.InputEvent(type, { inputType: "insertText", data: "a", cancelable: true, bubbles: true })
    document.getElementById(id)!.dispatchEvent(event)
    return event.defaultPrevented
  }
  // The person types: nothing is stopped.
  expect(fire("pw", "beforeinput")).toBe(false)
  expect(fire("pw", "keydown")).toBe(false)
  expect(run(guardExpression(10_000))).toBe(true)
  expect(fire("pw", "beforeinput")).toBe(true)
  expect(fire("pw", "keydown")).toBe(true)
  expect(fire("q", "beforeinput")).toBe(false)
  // A field retyped from password still counts.
  document.getElementById("pw")!.setAttribute("type", "text")
  expect(fire("pw", "beforeinput")).toBe(true)
  // The act is done: the person's typing goes through again.
  run(guardExpression(0))
  expect(fire("pw", "beforeinput")).toBe(false)
  expect(fire("pw", "keydown")).toBe(false)
})
