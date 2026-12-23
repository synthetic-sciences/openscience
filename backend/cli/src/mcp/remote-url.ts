import { McpUrl } from "@synsci/util/mcp-url"

export namespace McpRemoteUrl {
  /** A URL the remote-MCP network rules refuse. The server answers it with
   * 400 and its message, so the person sees which address was refused. */
  export class Refused extends Error {
    override name = "McpRemoteUrlRefused"
  }

  export function network(
    input: string | URL,
    label = "Remote MCP URL",
    options: { allowLoopbackHttp?: boolean } = {},
  ): URL {
    const value = new URL(input)
    const problem = McpUrl.networkProblem(value, label, options.allowLoopbackHttp === true)
    if (problem) throw new Refused(problem)
    return value
  }

  export function endpoint(input: string | URL, options: McpUrl.EndpointOptions = {}): URL {
    const problem = McpUrl.endpointProblem(input, options)
    if (problem) throw new Refused(problem)
    const url = new URL(input)
    if (/^(?:search\.parallel\.ai|mcp\.tavily\.com)\.?$/i.test(url.hostname))
      throw new Error("Unsupported search connector. Choose Firecrawl or Exa in search settings.")
    return url
  }

  /** Discovered OAuth URLs may use loopback HTTP only when the configured MCP
   * endpoint itself is loopback HTTP. An HTTPS server must not be able to turn
   * metadata into a credential-bearing request to a local service.
   *
   * An endpoint that opted in to plain HTTP (`allowInsecureHttp`) was already
   * accepted by the config schema; its own origin may be reached over HTTP.
   * So may each origin the person listed in `insecureHttpOrigins`, such as a
   * sign-in server in another container. Every other origin must still use
   * HTTPS: server metadata alone never chooses where tokens go unencrypted. */
  export function discovered(
    input: string | URL,
    endpoint: string | URL,
    label: string,
    insecureHttpOrigins: readonly string[] = [],
  ): URL {
    const configured = McpRemoteUrl.endpoint(endpoint, { allowInsecureHttp: true })
    const target = new URL(input)
    const trusted =
      target.protocol === "http:" &&
      ((McpUrl.insecureHttp(configured) && target.origin === configured.origin) ||
        insecureHttpOrigins.some((origin) => URL.canParse(origin) && new URL(origin).origin === target.origin))
    if (trusted) {
      if (target.username || target.password) throw new Refused(`${label} must not contain URL credentials`)
      return target
    }
    if (McpUrl.insecureHttp(configured) && target.protocol === "http:")
      throw new Refused(
        `${label} ${target.origin} must use HTTPS. If it is a trusted sign-in server, add ${target.origin} to the connector's plain-HTTP sign-in addresses (insecureHttpOrigins)`,
      )
    if (McpUrl.insecureHttp(configured)) return network(target, label)
    return network(input, label, {
      allowLoopbackHttp: configured.protocol === "http:" && McpUrl.loopback(configured),
    })
  }

  /** Bun's redirect:"error" currently surfaces an internal UnexpectedRedirect
   * as an unhandled test error. Manual mode plus an explicit 3xx rejection has
   * the same no-forwarding guarantee and a controlled application error. */
  export async function fetchNoRedirect(input: string | URL, init?: RequestInit): Promise<Response> {
    const response = await fetch(input, { ...init, redirect: "manual" })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`Redirects are not allowed for credential-bearing MCP requests (${response.status})`)
    }
    return response
  }
}
