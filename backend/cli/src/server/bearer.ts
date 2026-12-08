import { timingSafeEqual } from "../util/timing-safe"

/** True when `authorization` is `Bearer <token>` for exactly `token`. */
export function bearerMatches(authorization: string | undefined, token: string | undefined) {
  if (!token || !authorization?.startsWith("Bearer ")) return false
  const candidate = authorization.slice("Bearer ".length)
  return !!candidate && timingSafeEqual(candidate, token)
}
