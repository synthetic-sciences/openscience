import { Network } from "../settings/network"

/** Which hosts a sandboxed command may reach. */
export namespace EgressRules {
  export interface Entry {
    host: string
    /** Written as `*.host`: its subdomains, and not the host itself. */
    subdomains: boolean
    /** Without a port, only the web's own ports are open. */
    port?: number
    typed: string
  }

  /** Where the proxy may connect to, or why it may not. */
  export type Verdict = { addresses: readonly string[] } | { refused: string }

  /** Read one `--sandbox-allow-host`. Throws with the reason. */
  export function parse(value: string): Entry {
    const [, wildcard, name, port] = /^(\*\.)?([^:]*)(?::(\d+))?$/.exec(value) ?? []
    if (name === undefined) throw new Error("Enter a host such as pypi.org, *.pypi.org or pypi.org:443")
    const number = port === undefined ? undefined : Number(port)
    if (number !== undefined && (number < 1 || number > 65535)) throw new Error("The port must be from 1 to 65535")
    return {
      host: Network.canonicalDomain(name),
      subdomains: wildcard !== undefined,
      ...(number === undefined ? {} : { port: number }),
      typed: value,
    }
  }

  const web = (port: number) => port === 443 || port === 80

  const covers = (entry: Entry, host: string) =>
    entry.subdomains ? host.endsWith(`.${entry.host}`) : host === entry.host

  export function matches(entries: readonly Entry[], host: string, port: number): boolean {
    return entries.some((entry) => covers(entry, host) && (entry.port === undefined ? web(port) : entry.port === port))
  }

  /** Judge one connection. Without `entries`, the Network page's list decides.
   * Its switch does not matter here: it opens the web tools to every host, and
   * a command with a list must have a list. */
  export async function check(
    host: string,
    port: number,
    entries?: readonly Entry[],
    resolve?: (host: string) => Promise<readonly string[]>,
  ): Promise<Verdict> {
    const name = (() => {
      try {
        return Network.canonicalDomain(host)
      } catch {
        return undefined
      }
    })()
    if (!name) return { refused: `${host} is not a host name. Use the name of a host on the list of allowed hosts` }
    if (await Network.blockedUnreadable())
      return { refused: `${name} could not be checked, because the list of blocked sites cannot be read` }
    if (await Network.isBlocked(name)) return { refused: `${name} is blocked in the Network settings` }
    const page = entries ? [] : await Network.allowlist()
    const known = entries ? entries.some((entry) => covers(entry, name)) : Network.domainAllowed(name, page)
    if (!known) return { refused: `${name} is not on the list of allowed hosts` }
    if (!(entries ? matches(entries, name, port) : web(port)))
      return { refused: `${name} is on the list of allowed hosts, but not with port ${port}` }
    return Network.resolvePublic(name, resolve).then(
      (addresses) => ({ addresses }),
      (error) => ({ refused: error instanceof Error ? error.message : String(error) }),
    )
  }
}
