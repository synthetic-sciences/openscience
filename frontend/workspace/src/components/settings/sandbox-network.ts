export type SandboxNetwork = "allow" | "deny" | "allowlist"

const CHOICES: { value: SandboxNetwork; label: string }[] = [
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" },
  { value: "allowlist", label: "Only listed hosts" },
]

const ENFORCED = CHOICES.filter((choice) => choice.value !== "allow")

/** `enforced`: the sandbox of this computer closes the network. It then does so
 * for "allow" too, so that choice would promise something that does not happen. */
export const networkChoices = (enforced: boolean) => (enforced ? ENFORCED : CHOICES)

export const networkChoice = (value: SandboxNetwork | undefined, enforced: boolean) =>
  networkChoices(enforced).find((choice) => choice.value === value) ?? CHOICES[1]!

export function networkSummary(value: SandboxNetwork, enforced: boolean) {
  if (!enforced) return "Network isolation is unavailable."
  if (value === "allowlist")
    return "Commands reach the hosts on the Network page without asking, through ports 80 and 443. All service groups there are on until you switch them off. This computer and the local network stay closed."
  return "All network access is denied, including loopback, LAN, link-local, and metadata endpoints."
}
