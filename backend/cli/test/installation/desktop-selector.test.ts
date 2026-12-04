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

test("a form's named controls cannot shadow the walk: no endless loop, no throw", () => {
  // A <form>'s controls named parentElement / textContent override those
  // properties on the form (HTMLFormElement is [LegacyOverrideBuiltIns]); here
  // the override is put on the form directly, which is what the page sees.
  const { window, ids } = page(
    `<form id="f1"><input id="pe" name="parentElement"><button id="login">Log in</button></form>
     <form id="f2"><input id="tc" name="textContent"><button id="next">Next step</button></form>`,
  )
  const f1 = window.document.getElementById("f1")!
  const f2 = window.document.getElementById("f2")!
  // form.parentElement -> its input, whose parentElement is the form: a cycle.
  Object.defineProperty(f1, "parentElement", { get: () => window.document.getElementById("pe") })
  Object.defineProperty(f2, "textContent", { get: () => window.document.getElementById("tc") })
  for (const el of [f1, f2]) Object.defineProperty(el, "nodeType", { get: () => 1 })
  expect(ids('text="Log in"')).toEqual(["login"])
  expect(ids('button:has-text("Next step")')).toEqual(["next"])
  expect(ids('text="Next step"')).toEqual(["next"])
})

test("text found only where it is not drawn matches nothing, never <body>; a hidden part of an element does not count", () => {
  const { ids } = page(`<main><p id="p">Shown text</p>
    <div style="display:none"><span>Hidden one</span></div>
    <a id="del" href="#"><span style="display:none">Delete</span>Edit</a>
    <span style="visibility:hidden">Ghost</span>
    <button id="sv"><b>Sa</b>ve</button></main>`)
  expect(ids('text="Hidden one"')).toEqual([])
  expect(ids('*:has-text("Hidden one")')).toEqual([])
  expect(ids("text=Delete")).toEqual([])
  expect(ids("text=Edit")).toEqual(["del"])
  expect(ids("text=Ghost")).toEqual([])
  // Inline parts join as drawn.
  expect(ids("text=Save")).toEqual(["sv"])
  expect(ids("text=Shown text")).toEqual(["p"])
})

test("a text selector on a large page reads each element's style once (no walk up from every element)", () => {
  // 300 chains 8 deep, one target: the old walk styled every ancestor of every element.
  const chain = (i: number) => `${"<div><section>".repeat(4)}<p id="p${i}">row ${i}</p>${"</section></div>".repeat(4)}`
  const { window, ids } = page(
    Array.from({ length: 300 }, (_, i) => chain(i)).join("") + `<button id="target">Download PDF</button>`,
  )
  const elements = window.document.querySelectorAll("*").length
  const original = window.getComputedStyle.bind(window)
  let calls = 0
  window.getComputedStyle = ((element: any) => (calls++, original(element))) as typeof window.getComputedStyle
  expect(ids('text="Download PDF"')).toEqual(["target"])
  expect(calls).toBeLessThanOrEqual(elements)
  // Text that is nowhere: as cheap.
  calls = 0
  expect(ids('text="not on this page"')).toEqual([])
  expect(calls).toBeLessThanOrEqual(elements)
})
