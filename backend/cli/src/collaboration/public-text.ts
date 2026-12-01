import { OpenScience } from "@/openscience"

export function privateText(text: string) {
  return OpenScience.redactSecrets(text) !== text || /(?:^|[\s("'=])(?:~?\/(?:[^/\s]+\/)+|[a-z]:[\\/])/i.test(text)
}

export function escapeHTML(s: string) {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!)
}
