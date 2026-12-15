import { describe, test, expect } from "bun:test"
import katex from "katex"
import DOMPurify from "dompurify"
import morphdom from "morphdom"
import { parseMarkdown } from "../context/marked"
import {
  openFileLink,
  resolveFileLinks,
  resolveImages,
  resolveInlineFileLinks,
  resolveInlineFileTarget,
  sanitize,
} from "./markdown"

const tex = "\\delta\\omega/\\omega < 10^{-6}"

test("sandbox result URLs survive parsing and sanitization and open exactly once in Files", async () => {
  const path = "/Users/me/.openscience/workspaces/session/mean sem.png"
  const root = document.createElement("div")
  root.innerHTML = sanitize(
    await parseMarkdown(`[View plot](sandbox:${encodeURI(path)})\n\n![plot](sandbox:${encodeURI(path)})`),
  )
  expect(root.querySelector("a")?.getAttribute("href")).toBe(path)
  expect(root.querySelector("img")?.getAttribute("src")).toBe(path)
  const opened: string[] = []
  resolveFileLinks(root, (href) => (href === path ? path : undefined))
  root.addEventListener("click", (event) => openFileLink(root, event, (file) => opened.push(file)))
  root.querySelector("a")!.click()
  expect(opened).toEqual([path])
  expect(root.querySelector("a")?.hasAttribute("target")).toBe(false)
})

test("local URL normalization covers native HTML without allowing remote or executable schemes", () => {
  const root = document.createElement("div")
  root.innerHTML = sanitize(
    '<a href="sandbox:/tmp/a%22%3E%3Cimg%3E.csv">result</a><a href="file:///C:/data/plot.png">windows</a>',
  )
  expect(root.querySelectorAll("a")[0].getAttribute("href")).toBe('/tmp/a"><img>.csv')
  expect(root.querySelectorAll("a")[1].getAttribute("href")).toBe("/C:/data/plot.png")
  expect(root.querySelector("img")).toBeNull()
  for (const url of [
    "sandbox://remote.test/a.csv",
    "sandbox:javascript:alert(1)",
    "sandbox:/%2Fevil.test/a",
    "sandbox:/tmp/a%00.csv",
    "javascript:alert(1)",
  ]) {
    root.innerHTML = sanitize(`<a href="${url}">unsafe</a>`)
    expect(root.querySelector("a")?.hasAttribute("href")).toBe(false)
  }
})

describe("sanitize (KaTeX MathML annotation)", () => {
  test("keeps the <annotation> wrapper so raw TeX doesn't leak as visible text", () => {
    const katexHtml = katex.renderToString(tex, { throwOnError: false })
    const safe = sanitize(katexHtml)
    expect(safe).toContain("<annotation")
  })

  test("the TeX source appears only inside <annotation>, not as a bare child of <math>", () => {
    const katexHtml = katex.renderToString(tex, { throwOnError: false })
    const safe = sanitize(katexHtml)

    const doc = new DOMParser().parseFromString(safe, "text/html")
    const math = doc.querySelector("math")
    expect(math).not.toBeNull()

    // No direct text-node child of <math> should carry the raw TeX source.
    const bareLeak = Array.from(math?.childNodes ?? []).some(
      (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").includes(tex),
    )
    expect(bareLeak).toBe(false)

    // The TeX source must actually be present, but only inside <annotation>.
    const annotation = doc.querySelector("annotation")
    expect(annotation).not.toBeNull()
    expect(annotation?.textContent).toContain(tex)
  })

  test("regression guard: still strips script-injection attributes across every node (sanitizer stays active)", () => {
    const safe = sanitize("<img src=x onerror=alert(1)><img src=y onerror=alert(2)><script>evil()</script>")
    expect(safe).not.toContain("onerror")
    expect(safe).not.toContain("<script")
  })

  test("regression guard: neutralizes payloads nested in the annotation-xml HTML integration point (#194)", () => {
    const safe = sanitize(
      '<math><semantics><annotation-xml encoding="text/html"><img src=x onerror=alert(1)><script>evil()</script></annotation-xml></semantics></math>',
    )
    expect(safe).not.toContain("onerror")
    expect(safe).not.toContain("<script")
  })
})

describe("sanitize (KaTeX drawings)", () => {
  // KaTeX draws these symbols as inline SVG. Dropping it changes what the
  // formula says: \sqrt{a/b} reads as a/b.
  const drawings = (html: string) => {
    const root = document.createElement("div")
    root.innerHTML = html
    return [...root.querySelectorAll("svg")].map((svg) => ({
      namespace: svg.namespaceURI,
      viewBox: svg.getAttribute("viewBox"),
      ratio: svg.getAttribute("preserveAspectRatio"),
      size: [svg.getAttribute("width"), svg.getAttribute("height")],
      shapes: [...svg.children].map((shape) => [
        shape.tagName.toLowerCase(),
        ...["d", "x1", "y1", "x2", "y2", "stroke-width"].map((name) => shape.getAttribute(name)),
      ]),
    }))
  }

  for (const [name, source] of [
    ["a square root", "\\sqrt{\\frac{a}{b}}"],
    ["a cube root", "\\sqrt[3]{x}"],
    ["a labelled arrow", "A \\xrightarrow{k_{cat}} B"],
    ["equilibrium arrows", "A \\xrightleftharpoons[k_{-1}]{k_1} B"],
    ["a vector arrow", "\\overrightarrow{AB}"],
    ["a wide hat", "\\widehat{xyz}"],
    ["a brace", "\\underbrace{a+b}_{n}"],
    ["a tall delimiter", "\\left\\{\\begin{matrix}a\\\\b\\\\c\\\\d\\\\e\\end{matrix}\\right."],
    ["a cancelled term", "\\cancel{x}"],
  ] as const) {
    test(`keeps ${name}`, () => {
      const html = katex.renderToString(source, { throwOnError: true })
      const expected = drawings(html)
      expect(expected.length).toBeGreaterThan(0)
      expect(drawings(sanitize(html))).toEqual(expected)
    })
  }

  test("a square root survives the whole Markdown pipeline", async () => {
    const safe = sanitize(await parseMarkdown("The error is $\\sqrt{s^2/n}$."))
    expect(drawings(safe)).toHaveLength(1)
  })

  test("still drops SVG that is not part of a formula", () => {
    const safe = sanitize('<p>before</p><svg viewBox="0 0 1 1"><path d="M0 0h1v1z"></path></svg><p>after</p>')
    expect(safe).toBe("<p>before</p><p>after</p>")
    expect(sanitize('<path d="M0 0h1v1z"></path><line x1="0"></line>text')).toBe("text")
  })

  test("a forged formula cannot carry SVG links, which skip the anchor hardening", () => {
    const safe = sanitize(
      '<span class="katex"><svg viewBox="0 0 1 1"><a href="https://evil.test" target="named">' +
        '<path d="M0 0h1v1z"></path></a><title>x</title></svg></span>',
    )
    expect(safe).not.toMatch(/<a|<title|evil\.test|target/i)
  })

  test("a forged formula cannot carry active SVG", () => {
    const safe = sanitize(
      '<span class="katex"><svg onload="alert(1)"><path d="M0 0" onclick="alert(2)"></path>' +
        '<script>alert(3)</script><use href="data:image/svg+xml,x"></use><animate attributeName="href"></animate>' +
        '<a xlink:href="javascript:alert(4)">x</a><foreignObject><iframe src="https://evil.test"></iframe></foreignObject>' +
        "</svg></span>",
    )
    expect(safe).not.toMatch(/onload|onclick|script|<use|<animate|javascript|foreignObject|<iframe|evil\.test/i)
    expect(drawings(safe)).toHaveLength(1)
  })
})

describe("resolveImages (relative image rewriting)", () => {
  const resolve = (src: string) =>
    /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(src)
      ? src
      : `http://127.0.0.1:4096/file/raw?path=${encodeURIComponent(src)}`

  test("rewrites relative sources on already-sanitized markup", () => {
    const root = document.createElement("div")
    root.innerHTML = sanitize('<p>fig</p><img src="figures/plot.png" onerror="alert(1)" alt="plot">')

    resolveImages(root, resolve)

    const img = root.querySelector("img")
    expect(img?.getAttribute("src")).toBe("http://127.0.0.1:4096/file/raw?path=figures%2Fplot.png")
    expect(img?.getAttribute("alt")).toBe("plot")
    // sanitization already ran — script-injection attributes stay stripped
    expect(img?.getAttribute("onerror")).toBeNull()
  })

  test("leaves absolute and data URLs untouched", () => {
    const root = document.createElement("div")
    root.innerHTML = sanitize('<img src="https://example.com/a.png"><img src="data:image/png;base64,AAAA">')

    resolveImages(root, resolve)

    const sources = Array.from(root.querySelectorAll("img")).map((img) => img.getAttribute("src"))
    expect(sources).toEqual(["https://example.com/a.png", "data:image/png;base64,AAAA"])
  })
})

describe("local Markdown file links", () => {
  test("makes only host-authorized inline code paths clickable", () => {
    const root = document.createElement("div")
    root.innerHTML =
      "<code>results/table.csv</code><code>/workspace/project/plot.py</code><code>/private/tmp/scan.py</code>"
    const opened: string[] = []

    resolveInlineFileLinks(root, (path) => (path.startsWith("/private/tmp/") ? undefined : path))
    root.addEventListener("click", (event) => openFileLink(root, event, (path) => opened.push(path)))

    const paths = Array.from(root.querySelectorAll("code")).map((node) => node.getAttribute("data-file-path"))
    expect(paths).toEqual(["results/table.csv", "/workspace/project/plot.py", null])
    root
      .querySelectorAll("code")
      .forEach((node) => node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })))
    expect(opened).toEqual(["results/table.csv", "/workspace/project/plot.py"])
  })

  test("prefers exactly one authorized canonical receipt only for a bare inline filename", () => {
    const paths = ["/work/project/TWITTER_THREAD.md", "/work/project/PLAN.md"]
    const resolve = (path: string) => (path.startsWith("/private/") ? undefined : path)
    expect(resolveInlineFileTarget("TWITTER_THREAD.md", paths, resolve)).toBe(paths[0])
    expect(resolveInlineFileTarget("./TWITTER_THREAD.md", paths, resolve)).toBe("./TWITTER_THREAD.md")
    expect(resolveInlineFileTarget("/scratch/TWITTER_THREAD.md", paths, resolve)).toBe("/scratch/TWITTER_THREAD.md")
    expect(resolveInlineFileTarget("other.md", paths, resolve)).toBe("other.md")
    expect(resolveInlineFileTarget("TWITTER_THREAD.md", ["/private/TWITTER_THREAD.md"], resolve)).toBeUndefined()
    expect(
      resolveInlineFileTarget("TWITTER_THREAD.md", [...paths, "/scratch/TWITTER_THREAD.md"], resolve),
    ).toBeUndefined()
    expect(resolveInlineFileTarget("TWITTER_THREAD.md", [paths[0], paths[0]], resolve)).toBe(paths[0])
    expect(resolveInlineFileTarget("plan.md", ["C:\\Project\\PLAN.md"], resolve)).toBe("C:\\Project\\PLAN.md")
    const receiptPaths: string[] = []
    const receipt = (path: string) => {
      receiptPaths.push(path)
      return path
    }
    expect(resolveInlineFileTarget("note.md", ["/private/note.md"], resolve, receipt)).toBe("/private/note.md")
    expect(resolveInlineFileTarget("/private/note.md", ["/private/note.md"], resolve, receipt)).toBeUndefined()
    expect(resolveInlineFileTarget("other.md", ["/private/note.md"], resolve, receipt)).toBe("other.md")
    expect(
      resolveInlineFileTarget("note.md", ["/private/note.md", "/second/note.md"], resolve, receipt),
    ).toBeUndefined()
    expect(receiptPaths).toEqual(["/private/note.md"])
  })

  test("reconciled inline links click once using current provenance and support Enter", () => {
    const root = document.createElement("div")
    const opened: string[] = []
    root.addEventListener("click", (event) => openFileLink(root, event, (path) => opened.push(path)))
    root.addEventListener("keydown", (event) => openFileLink(root, event, (path) => opened.push(path)))
    const update = (path: string) => {
      const next = document.createElement("div")
      next.innerHTML = "<code>TWITTER_THREAD.md</code>"
      resolveInlineFileLinks(next, () => path)
      morphdom(root, next, { childrenOnly: true })
    }
    update("/scratch/TWITTER_THREAD.md")
    const code = root.querySelector("code")!
    update("/work/project/TWITTER_THREAD.md")
    expect(root.querySelector("code")).toBe(code)
    code.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    code.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    code.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }))
    expect(opened).toEqual(["/work/project/TWITTER_THREAD.md", "/work/project/TWITTER_THREAD.md"])
    expect(code.getAttribute("role")).toBe("link")
    expect(code.getAttribute("tabindex")).toBe("0")
    expect(code.getAttribute("title")).toBe("/work/project/TWITTER_THREAD.md")

    resolveInlineFileLinks(root, () => undefined)
    code.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(opened).toHaveLength(2)
    expect(code.hasAttribute("data-file-path")).toBe(false)
    expect(code.hasAttribute("tabindex")).toBe(false)
  })

  test("does not trust forged file annotations or replace explicit anchor destinations", () => {
    const root = document.createElement("div")
    root.innerHTML = sanitize(
      '<code data-file-link="true" data-file-path="/secret/key">note.md</code><a data-file-link="true" data-file-path="/secret/key">fake</a><a href="/work/original.md"><code>note.md</code></a>',
    )
    expect(root.querySelector("[data-file-path]")).toBeNull()
    resolveFileLinks(root, (path) => (path === "/work/original.md" ? path : undefined))
    resolveInlineFileLinks(root, (path) => (path === "note.md" ? undefined : path))
    const opened: string[] = []
    root.addEventListener("click", (event) => openFileLink(root, event, (path) => opened.push(path)))
    root
      .querySelectorAll("code, a:not([href])")
      .forEach((node) => node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })))
    expect(opened).toEqual(["/work/original.md"])
    expect(root.querySelector("a code")?.hasAttribute("data-file-path")).toBe(false)
  })

  test("opens relative and absolute PDF/file anchors in-app", () => {
    const root = document.createElement("div")
    root.innerHTML = sanitize(`
      <a href="appendix.pdf" class="external-link" target="_blank" rel="noopener noreferrer"><span>Appendix</span></a>
      <a href="/Users/research/CERBench/results/table.csv" class="external-link" target="_blank">Table</a>
    `)
    resolveFileLinks(root, (href) => (href.startsWith("/") ? href : `papers/${href}`))

    const links = root.querySelectorAll("a")
    expect(links[0].getAttribute("data-file-path")).toBe("papers/appendix.pdf")
    expect(links[1].getAttribute("data-file-path")).toBe("/Users/research/CERBench/results/table.csv")
    expect(Array.from(links).every((link) => !link.hasAttribute("target"))).toBe(true)
    expect(Array.from(links).every((link) => !link.classList.contains("external-link"))).toBe(true)

    const opened: string[] = []
    root.addEventListener("click", (event) => openFileLink(root, event as MouseEvent, (path) => opened.push(path)))
    expect(
      links[0].querySelector("span")?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })),
    ).toBe(false)
    expect(links[1].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))).toBe(false)
    expect(opened).toEqual(["papers/appendix.pdf", "/Users/research/CERBench/results/table.csv"])
  })

  test("preserves http(s) and mailto anchors as external browser links", () => {
    const root = document.createElement("div")
    root.innerHTML = sanitize(`
      <a href="https://example.com/paper.pdf" class="external-link" target="_blank" rel="noopener noreferrer">Web</a>
      <a href="mailto:author@example.com" class="external-link" target="_blank" rel="noopener noreferrer">Email</a>
    `)
    resolveFileLinks(root, (href) => (/^(?:https?:|mailto:)/i.test(href) ? undefined : href))

    const links = root.querySelectorAll("a")
    expect(Array.from(links).map((link) => link.getAttribute("href"))).toEqual([
      "https://example.com/paper.pdf",
      "mailto:author@example.com",
    ])
    expect(Array.from(links).every((link) => link.getAttribute("target") === "_blank")).toBe(true)
    expect(Array.from(links).every((link) => link.classList.contains("external-link"))).toBe(true)
    expect(Array.from(links).every((link) => !link.hasAttribute("data-file-link"))).toBe(true)
  })

  test("keeps only safe new-tab targets and hardens their opener relationship", () => {
    const safe = sanitize(`
      <a href="https://example.com" target="_blank">Safe</a>
      <a href="https://example.com/profile" target="named-window">Named</a>
    `)
    const root = document.createElement("div")
    root.innerHTML = safe
    const links = root.querySelectorAll("a")

    expect(links[0].getAttribute("target")).toBe("_blank")
    expect(new Set((links[0].getAttribute("rel") ?? "").split(/\s+/))).toEqual(new Set(["noopener", "noreferrer"]))
    expect(links[1].hasAttribute("target")).toBe(false)
  })
})

test("unsupported sanitizers display escaped source without introducing HTML", () => {
  const supported = DOMPurify.isSupported
  Object.defineProperty(DOMPurify, "isSupported", { value: false, configurable: true })
  try {
    const source = "<img src=x onerror=\"alert(1)\"> & 'quoted'"
    const root = document.createElement("div")
    root.innerHTML = sanitize("<script>unsafe()</script>", source)
    expect(root.textContent).toBe(source)
    expect(root.querySelector("img, script")).toBeNull()
    expect(sanitize("<script>unsafe()</script>")).toBe("")
  } finally {
    Object.defineProperty(DOMPurify, "isSupported", { value: supported, configurable: true })
  }
})
