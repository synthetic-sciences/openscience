import type { Hooks, Plugin } from "@synsci/plugin"
import { VisualNotes } from "@/visual/notes"
import { BrowserGuard } from "@/browser/guard"

/**
 * Tells the model when the person takes over or hands back the visual: the
 * desktop shell records the event in VisualNotes, and the next request carries
 * one status line. The line ends in the time of the latest note, so a repeated
 * event is a new line and is delivered again. Nothing goes in <env> or the
 * rules, which keeps the system prompt byte-stable.
 */
export const VisualUnit: Plugin = async () => {
  const hooks: Hooks = {
    async "env.lines"(input, output) {
      const taken = VisualNotes.take(input.sessionID)
      if (taken) output.status.push(VisualNotes.render(taken.notes, taken.at))
    },
    async event({ event }) {
      if (event.type !== "session.deleted") return
      VisualNotes.clear(event.properties.info.id)
      BrowserGuard.clear(event.properties.info.id)
    },
  }
  return hooks
}
