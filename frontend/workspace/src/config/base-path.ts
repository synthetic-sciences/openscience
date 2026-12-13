// Only a prefixed embedded server sets this attribute. A deep link alone
// cannot distinguish the mount point from a project selector.
export const basePath =
  typeof document === "undefined" ? "" : (document.documentElement.dataset.openscienceBasePath ?? "")

export function workspacePath(path: string) {
  return path.slice(basePath.length) || "/"
}

export function storageKey(key: string) {
  return basePath ? `openscience@${basePath}:${key}` : key
}
