// Scripts the DevTools-Protocol executor runs inside a visual page, sent as
// source. The isolated-world functions cannot be changed by the page's own
// scripts, and each must be self-contained. No Electron import: tested from bun.

/**
 * @param {{ tagName: string, type?: string, value?: unknown, textContent?: string | null,
 *   rect: { x: number, y: number, width: number, height: number } }[]} elements
 */
export function describeElements(elements) {
  return elements.map((el) => {
    const tag = String(el.tagName).toLowerCase()
    const text = String(el.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500)
    const { x, y, width, height } = el.rect
    /** @type {{ tag: string, text: string, box: object, value?: string }} */
    const out = { tag, text, box: { x, y, width, height } }
    const password = tag === "input" && String(el.type ?? "").toLowerCase() === "password"
    if (el.value !== undefined && el.value !== null && !password) out.value = String(el.value).slice(0, 500)
    return out
  })
}

/** @param {string} selector */
function gatherElements(selector) {
  return Array.from(document.querySelectorAll(selector))
    .slice(0, 50)
    .map((el) => {
      const r = el.getBoundingClientRect()
      return {
        tagName: el.tagName,
        type: el.type,
        value: el.value,
        textContent: el.textContent,
        rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      }
    })
}

/** The viewport (selector null), or the box of the first match, scrolled into view when asked. */
function locate(selector, scroll) {
  const view = () => ({
    width: window.innerWidth,
    height: window.innerHeight,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    dpr: window.devicePixelRatio || 1,
  })
  if (selector === null) {
    const v = view()
    return { box: { x: 0, y: 0, width: v.width, height: v.height }, view: v }
  }
  const el = document.querySelector(selector)
  if (!el) return { box: null, view: view() }
  if (scroll) el.scrollIntoView({ block: "nearest", inline: "nearest" })
  const r = el.getBoundingClientRect()
  return { box: { x: r.x, y: r.y, width: r.width, height: r.height }, view: view() }
}

function focusElement() {
  this.focus()
}

export const FOCUS = focusElement.toString()

// Two animation frames, waited for here because the page cannot replace this
// world's requestAnimationFrame (a time-control harness often does in its own).
// Bounded, so a page that never paints is still captured instead of timing out.
// True when both frames came, false when the limit ran out first.
function twoFrames(limitMs) {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(false), limitMs)
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => {
        window.clearTimeout(timer)
        resolve(true)
      }),
    )
  })
}

export const FRAME_WAIT_MS = 1_000
export const TWO_FRAMES = `(${twoFrames})(${FRAME_WAIT_MS})`

/** Every match's tag, text, box and value (never a password's), at most 50. */
export const describeExpression = (selector) =>
  `(${describeElements})((${gatherElements})(${JSON.stringify(selector)}))`

/** @param {string | null} selector @param {boolean} scroll */
export const locateExpression = (selector, scroll) => `(${locate})(${JSON.stringify(selector)}, ${scroll})`

/** The first match, as an object handle (evaluate with returnByValue: false). */
export const queryExpression = (selector) => `document.querySelector(${JSON.stringify(selector)})`

// Main-world expressions: the page's own JavaScript lives there, so whatever
// they return is page data.
export const HAS_CLOCK = `typeof window.visualTime?.set === "function"`
export const STATE = `typeof window.visualState === "function" ? window.visualState() : null`
export const setTimeExpression = (t) =>
  `Promise.resolve(window.visualTime.set(${JSON.stringify(t)})).then(() => undefined)`
