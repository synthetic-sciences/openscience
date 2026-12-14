export const projectColors = ["pink", "mint", "orange", "purple", "cyan", "lime"] as const
export type ProjectColor = (typeof projectColors)[number]

export function projectColor(project: { id: string; icon?: { color?: string } }) {
  const saved = projectColors.find((color) => color === project.icon?.color)
  if (saved) return saved
  // New projects can appear before the server records a color.
  let seed = 0
  for (const code of project.id) seed = (Math.imul(31, seed) + code.charCodeAt(0)) >>> 0
  return projectColors[seed % projectColors.length]
}

export const projectInk = (color: ProjectColor) => "var(--avatar-text-" + color + ", var(--color-text-muted))"
