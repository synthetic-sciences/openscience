import { describe, expect, test } from "bun:test"
import { describeRequest, formatApprovalBytes, PermissionActions } from "./permission-actions"

describe("formatApprovalBytes", () => {
  test("promotes a rounded KB value instead of labelling it 1024 KB", () => {
    // The branch tested the raw byte count but printed a rounded one, so the
    // unit contradicted the exact count beside it.
    expect(formatApprovalBytes(1_048_575)).toBe("1 MB (1,048,575 bytes)")
    expect(formatApprovalBytes(1_048_500)).toBe("1023.9 KB (1,048,500 bytes)")
    expect(formatApprovalBytes(1_048_576)).toBe("1 MB (1,048,576 bytes)")
  })

  test("switches units at the byte where the rounded value would read 1024", () => {
    // 1,048,525 is the first byte count whose one-decimal KB form is 1024.0.
    expect(formatApprovalBytes(1_048_524)).toBe("1023.9 KB (1,048,524 bytes)")
    expect(formatApprovalBytes(1_048_525)).toBe("1 MB (1,048,525 bytes)")
  })

  test("keeps the exact count and ordinary unit boundaries", () => {
    expect(formatApprovalBytes(0)).toBe("0 bytes")
    expect(formatApprovalBytes(1023)).toBe("1,023 bytes")
    expect(formatApprovalBytes(1024)).toBe("1 KB (1,024 bytes)")
    expect(formatApprovalBytes(1_048_400)).toBe("1023.8 KB (1,048,400 bytes)")
  })

  test("reports a size it cannot count as unknown rather than as text", () => {
    // The finite check ran after the count had already been formatted, so
    // these reached the label as "NaN bytes" and "∞ bytes".
    expect(formatApprovalBytes(NaN)).toBe("unknown size")
    expect(formatApprovalBytes(Infinity)).toBe("unknown size")
  })

  test("a negative size is not rendered", () => {
    expect(formatApprovalBytes(-5)).toBe("0 bytes")
  })
})

const labels = {
  deny: "Deny",
  allow: "Allow…",
  allowOnce: "Allow once",
  session: "This conversation",
  project: "This project",
  always: "Allow always",
  grantRead: (path: string) => `Read ${path}`,
  grantWrite: (path: string) => `Write ${path}`,
  allowHost: (host: string) => `Allow network access to ${host}`,
  runCode: (language: string) => `Run ${language} code`,
  runShell: "Run a shell command",
  required: "Approval required",
  allowTurn: "Allow this turn",
  allowConversation: "Allow in this conversation",
  alwaysAllow: "Always allow",
  block: "Block",
  confirmAllow: "Allow",
  openSite: (host: string) => `Open ${host}?`,
  subdomains: (pattern: string) => `and its subdomains (${pattern})`,
  reachHost: (host: string) => `Let the agent reach ${host}?`,
  sendForm: (host: string) => `Send a form to ${host}?`,
  download: (name: string) => `Download ${name}?`,
  upload: (name: string, host: string) => `Upload ${name} to ${host}?`,
}

const browser = (url: string, subdomains?: string) => {
  const parsed = new URL(url)
  return {
    browser: {
      url,
      origin: parsed.origin,
      host: parsed.hostname,
      turn: "msg_1",
      ...(subdomains ? { subdomains } : {}),
    },
  }
}

function buttons(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLButtonElement>("[data-slot=request-actions] button")]
}

describe("browser request cards", () => {
  test("the browser-site card offers turn, conversation (primary), always and block, and highlights the query and fragment", async () => {
    const url = "https://www-x.ezproxy.uni.edu/login?url=https%3A%2F%2Fnature.com#top"
    const model = describeRequest(browser(url, "ezproxy.uni.edu"), labels)
    expect(model.kind).toBe("browser-site")
    expect(model.title).toBe("Open www-x.ezproxy.uni.edu?")
    expect(model.subline).toBe(url)
    expect(model.highlight).toEqual([url.indexOf("?"), url.length])
    expect(model.subline!.slice(...model.highlight!)).toBe("?url=https%3A%2F%2Fnature.com#top")
    expect(model.actions!.map((action) => [action.reply, action.label])).toEqual([
      ["turn", "Allow this turn"],
      ["session", "Allow in this conversation"],
      ["always", "Always allow"],
      ["block", "Block"],
    ])
    expect(model.focus).toBe("session")
    expect(model.option).toEqual({ label: "and its subdomains (*.ezproxy.uni.edu)", patterns: ["*.ezproxy.uni.edu"] })

    // An address with neither a query nor a fragment has nothing to highlight; no offer, no checkbox.
    const plain = describeRequest(browser("https://www.nature.com/articles/x"), labels)
    expect(plain.highlight).toBeUndefined()
    expect(plain.option).toBeUndefined()

    // The person is typing a follow-up when the question arrives.
    const composer = document.createElement("textarea")
    document.body.appendChild(composer)
    composer.focus()
    const replies: Array<[string, string[] | undefined]> = []
    const root = PermissionActions({
      respond: (reply, patterns) => replies.push([reply, patterns]),
      metadata: browser(url, "ezproxy.uni.edu"),
    })
    document.body.appendChild(root)
    await Promise.resolve()
    expect(buttons(root).map((node) => node.textContent)).toEqual([
      "Allow this turn",
      "Allow in this conversation",
      "Always allow",
      "Block",
    ])
    // The card never takes focus: a Space or Enter meant for the composer must not approve the site.
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(document.activeElement).toBe(composer)
    expect(buttons(root)[1].getAttribute("data-variant")).toBe("primary")
    expect(root.querySelector("mark")?.textContent).toBe("?url=https%3A%2F%2Fnature.com#top")

    buttons(root)[1].click()
    const box = root.querySelector<HTMLInputElement>("input[type=checkbox]")!
    box.click()
    buttons(root)[0].click()
    buttons(root)[3].click()
    expect(replies).toEqual([
      ["session", undefined],
      ["turn", ["*.ezproxy.uni.edu"]],
      // Block is for the exact host whatever the checkbox says.
      ["block", undefined],
    ])
    root.remove()
    composer.remove()
  })

  test("the site card's note follows the person's language; zh names the panel 浏览器", async () => {
    const { dict: zh } = await import("../i18n/zh")
    const note = (zh as Record<string, string>)["ui.permission.siteNote"]
    expect(note).toContain("浏览器")
    expect(note).not.toContain("Browser")
    expect(describeRequest(browser("https://journal.example/a"), { ...labels, siteNote: note }).note).toBe(note)
    expect(describeRequest(browser("https://journal.example/a"), labels).note).toContain("Customize → Browser")
  })

  test("an http site whose https failed says so on the card, visibly; an ordinary one says nothing", () => {
    const insecure = { browser: { ...browser("http://old.example/page").browser, insecure: true } }
    const model = describeRequest(insecure, {
      ...labels,
      insecureSite: "This site only works over an insecure connection.",
    })
    expect(model.alert).toBe("This site only works over an insecure connection.")
    // English when the client has no label for it.
    expect(describeRequest(insecure, labels).alert).toBe("This site only works over an insecure connection.")
    expect(describeRequest(browser("https://journal.example/a"), labels).alert).toBeUndefined()
    const root = PermissionActions({ respond: () => {}, metadata: insecure })
    expect(root.querySelector("[data-slot=request-alert]")?.textContent).toBe(
      "This site only works over an insecure connection.",
    )
    // Outside Details: seen without opening anything.
    expect(root.querySelector("[data-slot=request-alert]")?.closest("details")).toBeNull()
  })

  test("a client without URL.parse still describes a browser-site card", () => {
    const original = (URL as any).parse
    ;(URL as any).parse = undefined
    try {
      const url = "https://journal.example/a?b=1"
      expect(describeRequest(browser(url), labels).highlight).toEqual([url.indexOf("?"), url.length])
      const card = browser("https://journal.example/x")
      card.browser.url = "not a url"
      expect(describeRequest(card, labels).highlight).toBeUndefined()
    } finally {
      ;(URL as any).parse = original
    }
  })

  test("the browser-confirm card has only Allow and Deny and lists the typed values", () => {
    const submit = describeRequest(
      {
        confirm: {
          id: "p1",
          kind: "submit",
          url: "https://login.uni.edu/idp/profile",
          host: "login.uni.edu",
          method: "POST",
          values: [
            { field: "username", value: "ada" },
            { field: "institution", value: "Uni" },
          ],
        },
      },
      labels,
    )
    expect(submit.kind).toBe("browser-confirm")
    expect(submit.actions!.map((action) => [action.reply, action.label])).toEqual([
      ["once", "Allow"],
      ["reject", "Deny"],
    ])
    expect(submit.rows).toEqual([
      ["Action", "Send a form"],
      ["Destination", "login.uni.edu"],
      ["Method", "POST"],
      ["username", "ada"],
      ["institution", "Uni"],
    ])

    const download = describeRequest(
      {
        confirm: {
          id: "p2",
          kind: "download",
          url: "https://data.example.org/files/table.csv",
          host: "data.example.org",
          file: { name: "table.csv", size: 2048 },
        },
      },
      labels,
    )
    expect(download.rows).toEqual([
      ["Action", "Download a file"],
      ["File", "table.csv"],
      ["Size", "2 KB (2,048 bytes)"],
      ["Saved to", "sources/table.csv"],
      ["Source", "data.example.org"],
    ])
    // The address is the subline; the rows do not repeat it.
    expect(download.subline).toBe("https://data.example.org/files/table.csv")

    const upload = describeRequest(
      {
        confirm: {
          id: "p3",
          kind: "upload",
          url: "https://journal.example.org/submit",
          host: "journal.example.org",
          file: { name: "figure.png", size: 4096 },
          projectFile: "results/figure.png",
        },
      },
      labels,
    )
    // The project path tells two files of the same name apart; the size is shown as for a download.
    expect(upload.rows).toEqual([
      ["Action", "Upload a file"],
      ["File", "results/figure.png"],
      ["Size", "4 KB (4,096 bytes)"],
      ["Site", "journal.example.org"],
    ])
    expect(upload.title).toContain("results/figure.png")
    // An older backend sends no project path: the shell's name is shown.
    const bare = describeRequest(
      { confirm: { id: "p4", kind: "upload", url: "https://j.example/s", host: "j.example", file: { name: "a.csv" } } },
      labels,
    )
    expect(bare.rows[1]).toEqual(["File", "a.csv"])

    const replies: string[] = []
    const root = PermissionActions({
      respond: (reply) => replies.push(reply),
      metadata: { confirm: { kind: "upload", host: "journal.example.org", file: { name: "a.png" } } },
    })
    expect(buttons(root).map((node) => node.textContent)).toEqual(["Allow", "Deny"])
    buttons(root)[1].click()
    expect(replies).toEqual(["reject"])
  })

  test("a web_egress request with metadata.egress renders the web-egress card, not the network card", () => {
    const model = describeRequest(
      { url: "https://unlisted.example/data?q=1", network: { host: "unlisted.example" }, egress: true },
      labels,
    )
    expect(model.kind).toBe("web-egress")
    expect(model.actions!.map((action) => [action.reply, action.label])).toEqual([
      ["once", "Allow once"],
      ["session", "Allow in this conversation"],
      ["reject", "Deny"],
    ])
    expect(model.subline).toBe("https://unlisted.example/data?q=1")
    // The card's own words say the agent may reach the host, not only web fetch.
    const card = PermissionActions({
      respond: () => {},
      metadata: { url: "https://unlisted.example/data", network: { host: "unlisted.example" }, egress: true },
    })
    expect(card.querySelector("[data-slot=request-title]")?.textContent).toBe("Let the agent reach unlisted.example?")
    expect(
      describeRequest({ url: "https://unlisted.example/", network: { host: "unlisted.example" } }, labels).kind,
    ).toBe("network")
  })
})

test("the browser cards take their words from the labels", () => {
  const words = {
    ...labels,
    deny: "Verweigern",
    allowOnce: "Einmal erlauben",
    allowTurn: "Diesen Zug erlauben",
    allowConversation: "In dieser Unterhaltung erlauben",
    alwaysAllow: "Immer erlauben",
    block: "Sperren",
    confirmAllow: "Erlauben",
    openSite: (host: string) => `${host} öffnen?`,
    subdomains: (pattern: string) => `und Subdomains (${pattern})`,
    reachHost: (host: string) => `${host} abrufen?`,
    sendForm: (host: string) => `Formular an ${host} senden?`,
  }
  const site = describeRequest(browser("https://www-x.ezproxy.uni.edu/a", "ezproxy.uni.edu"), words)
  expect(site.title).toBe("www-x.ezproxy.uni.edu öffnen?")
  expect(site.actions!.map((action) => action.label)).toEqual([
    "Diesen Zug erlauben",
    "In dieser Unterhaltung erlauben",
    "Immer erlauben",
    "Sperren",
  ])
  expect(site.option!.label).toBe("und Subdomains (*.ezproxy.uni.edu)")
  const confirm = describeRequest({ confirm: { kind: "submit", host: "login.uni.edu" } }, words)
  expect([confirm.title, ...confirm.actions!.map((action) => action.label)]).toEqual([
    "Formular an login.uni.edu senden?",
    "Erlauben",
    "Verweigern",
  ])
  const egress = describeRequest({ url: "https://a.example/", network: { host: "a.example" }, egress: true }, words)
  expect([egress.title, ...egress.actions!.map((action) => action.label)]).toEqual([
    "a.example abrufen?",
    "Einmal erlauben",
    "In dieser Unterhaltung erlauben",
    "Verweigern",
  ])
})
