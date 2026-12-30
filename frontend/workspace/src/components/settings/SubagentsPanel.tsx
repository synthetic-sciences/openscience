import { PanelBody, PanelHeader, PanelScroll } from "./_shared"
import { Subagents } from "./subagents"
import "./preference-panels.css"

/** What the main agent may hand to subagents: their models, limits and messages. */
export default function SubagentsPanel() {
  return (
    <PanelScroll>
      <div class="settings-preferences-panel">
        <PanelHeader title="Subagents" />
        <PanelBody>
          <Subagents />
        </PanelBody>
      </div>
    </PanelScroll>
  )
}
