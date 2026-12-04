import { afterEach, expect, test } from "bun:test"
import { GlobalWindow } from "happy-dom"
import { findAll } from "../../../../frontend/desktop/src/visual/cdp-page.mjs"
import { extractExpression, EXTRACT_CAPS } from "../../../../frontend/desktop/src/visual/web-page.mjs"

// The selector forms a model writes: CSS, Playwright-style text selectors. The
// finder runs as source inside the page, so it is evaluated that way here.
const opened: GlobalWindow[] = []
afterEach(async () => {
  for (const window of opened.splice(0)) await window.happyDOM.close()
})

function page(html: string) {
  const window = new GlobalWindow({ url: "https://example.org/" })
  opened.push(window)
  window.document.body.innerHTML = html
  const find = (selector: string) =>
    new Function("window", "document", `return (${findAll})(${JSON.stringify(selector)})`)(window, window.document)
  const ids = (selector: string) => find(selector).map((el: any) => el.id || el.localName)
  return {
    window,
    find,
    ids,
    run: (expr: string) => new Function("window", "document", `return (${expr})`)(window, window.document),
  }
}

const HTML = `
  <nav><a id="home" href="/">Home</a></nav>
  <a id="g" href="/auth/google"><span id="inner">Log  in with\n Google</span></a>
  <a id="g2" href="/auth/github">Log in with GitHub</a>
  <button id="b">Log in with google (button)</button>
  <div id="hidden" style="display:none">Log in with Google hidden</div>`

test("plain CSS goes straight to querySelectorAll", () => {
  const { ids } = page(HTML)
  expect(ids('a[href*="auth/google"]')).toEqual(["g"])
  expect(ids("a")).toEqual(["home", "g", "g2"])
  expect(ids("#nothing")).toEqual([])
})

test("css:has-text matches visible elements containing the text, case-insensitive and whitespace-collapsed", () => {
  const { ids } = page(HTML)
  expect(ids('a:has-text("log in with google")')).toEqual(["g"])
  expect(ids("a:has-text('LOG IN WITH')")).toEqual(["g", "g2"])
  expect(ids('button:has-text("Log in")')).toEqual(["b"])
  expect(ids('a:has-text("nope")')).toEqual([])
})

test("text= matches like *:has-text, quoted or bare", () => {
  const { ids } = page(HTML)
  expect(ids('text="Log in with GitHub"')).toEqual(["g2"])
  expect(ids("text=log in with github")).toEqual(["g2"])
  expect(ids("text=Home")).toEqual(["home"])
})

test("the innermost visible element wins, first in document order on ties; hidden text never matches", () => {
  const { ids, find } = page(HTML)
  // The span holds the text, not the <a> or <body> around it; the hidden div is skipped.
  expect(ids('text="in with google"')).toEqual(["inner", "b"])
  expect(ids(':has-text("Log in with google")')).toEqual(["inner", "b"])
  expect(find('text="in with google"')[0].id).toBe("inner")
})

test("extract and other callers take the same forms", () => {
  const { run } = page(`<ul id="l"><li>x</li></ul><div><a href="/a">Alpha</a><a href="/b">Beta</a></div>`)
  expect(run(extractExpression('div:has-text("Beta")', "links", EXTRACT_CAPS)).items).toEqual([
    { text: "Alpha", href: "https://example.org/a" },
    { text: "Beta", href: "https://example.org/b" },
  ])
})

test("an invalid selector says so, with the supported forms", () => {
  const { find } = page(HTML)
  const message = 'Not a valid selector: a[[. Use CSS (e.g. a[href*="login"]) or text="Log in" / a:has-text("Log in").'
  expect(() => find("a[[")).toThrow(message)
  expect(() => find('a[[:has-text("x")')).toThrow("Not a valid selector: a[[:has-text")
})
