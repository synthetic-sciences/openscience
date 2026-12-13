import { McpUrl } from "@synsci/util/mcp-url"

export function validBaseURL(value: string) {
  if (!value) return true
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (
    !McpUrl.networkProblem(url, "Base URL", true) &&
    !url.search &&
    !url.hash &&
    !/\/(?:responses|chat\/completions|messages)\/?$/.test(url.pathname)
  )
}
