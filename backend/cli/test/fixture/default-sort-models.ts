import type { Provider } from "../../src/provider/provider"

type Model = Provider.Model

const caps = (toolcall: boolean, output: Partial<Record<"text" | "image" | "audio" | "video", boolean>>) => ({
  toolcall,
  output: { text: false, image: false, audio: false, video: false, pdf: false, ...output },
})

/** Hand-built model lists whose order `Provider.sort` is pinned to. */
export const preferredModels = [
  { id: "random-model", name: "Random" },
  { id: "claude-sonnet-4-latest", name: "Claude Sonnet 4" },
  { id: "gpt-5-turbo", name: "GPT-5 Turbo" },
  { id: "other-model", name: "Other" },
] as unknown as Model[]

export const loopModels = [
  { id: "gemini-3-pro-image-preview", capabilities: caps(false, { text: true, image: true }) },
  { id: "gemini-3.1-flash-lite-image", capabilities: caps(true, { text: true, image: true }) },
  { id: "gemini-3.1-flash-tts-preview", capabilities: caps(false, { audio: true }) },
  { id: "gemini-embedding-2", capabilities: caps(false, { text: true }) },
  { id: "veo-3.1-generate-preview", capabilities: caps(false, { video: true }) },
  { id: "gemini-3.1-pro-preview", capabilities: caps(true, { text: true }) },
  { id: "gemini-2.5-flash", capabilities: caps(true, { text: true }) },
] as unknown as Model[]

export const variantModels = [
  { id: "gemini-3.1-pro-preview-customtools", capabilities: caps(true, { text: true }) },
  { id: "gemini-3.1-pro-preview", capabilities: caps(true, { text: true }) },
  { id: "claude-sonnet-4-5-20250929", capabilities: caps(true, { text: true }) },
  { id: "claude-sonnet-4-5", capabilities: caps(true, { text: true }) },
] as unknown as Model[]
