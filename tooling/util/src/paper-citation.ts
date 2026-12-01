/** A citation is relative to the open project and resolves through its scoped API. */
export function paperCitationID(fragment: string) {
  return /^#paper-([a-f0-9]{64})$/.exec(fragment)?.[1]
}
