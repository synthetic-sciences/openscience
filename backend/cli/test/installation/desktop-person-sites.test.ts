import { expect, test } from "bun:test"
import { createPersonSites } from "../../../../frontend/desktop/src/visual/person-sites.mjs"

const LISTS = { origins: ["https://approved.org"], domains: ["https://*.wiki.org"], blocked: ["bad.org"] }

test("pages the person opened in a conversation's tab are approved for that conversation's agent: https origins only", () => {
  let person = true
  const sites = createPersonSites({ personNavigation: () => person })
  const tab = {}
  sites.committed("s1", tab, "https://mail.example.com/inbox?id=7")
  sites.committed("s1", tab, "http://insecure.example/")
  sites.committed("s1", tab, "about:blank")
  sites.committed("s1", tab, "https://user:pw@creds.example/")
  // The agent's own load is not the person's.
  person = false
  sites.committed("s1", tab, "https://agent.example/")
  expect(sites.of("s1")).toEqual(["https://mail.example.com"])
  expect(sites.of("s2")).toEqual([])
  // Merged into a command's lists, once each; another conversation's lists are untouched.
  expect(sites.merge("s1", LISTS)).toEqual({ ...LISTS, origins: ["https://approved.org", "https://mail.example.com"] })
  expect(sites.merge("s2", LISTS)).toBe(LISTS)
  expect(sites.merge("s1", undefined)).toBeUndefined()
  sites.forget("s1")
  expect(sites.of("s1")).toEqual([])
})
