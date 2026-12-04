import { describe, expect, test } from "bun:test"
import { shortURL, shortURLs } from "./website-urls"

describe("website addresses in the chat", () => {
  test("show as origin and path: the query and fragment go", () => {
    expect(
      shortURL(
        "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fwww.overleaf.com&as=S1&rart=R2&dsh=D3#x",
      ),
    ).toBe("https://accounts.google.com/v3/signin/identifier")
    expect(shortURL("https://arxiv.org/abs/2401.00001")).toBe("https://arxiv.org/abs/2401.00001")
    // Credentials never show.
    expect(shortURL("https://user:pw@a.org/x?y=1")).toBe("https://a.org/x")
    expect(shortURL("not a url")).toBe("not a url")
  })

  test("every address in a tool's output shows short, the rest as it is", () => {
    const output = '{"url":"https://a.org/p?q=1&token=2","title":"A","links":["http://b.org/"]} done'
    expect(shortURLs(output)).toBe('{"url":"https://a.org/p","title":"A","links":["http://b.org/"]} done')
    expect(shortURLs("no address")).toBe("no address")
  })
})
