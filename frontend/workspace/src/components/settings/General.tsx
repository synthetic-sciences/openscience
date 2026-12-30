import { AppearanceSections } from "../settings-general"
import { PanelBody, PanelHeader, PanelScroll } from "./_shared"
import { Shortcuts } from "./Shortcuts"
import "./preference-panels.css"

/**
 * App preferences: appearance, notifications, sounds. Account and billing
 * live under Ace, subagents have their own page, and trace sharing sits with the other consent controls under
 * Permissions.
 */
export default function General() {
  return (
    <PanelScroll>
      <div class="settings-preferences-panel settings-preferences-panel--general">
        <PanelHeader title="General" />
        <PanelBody>
          <AppearanceSections />
          <Shortcuts />
        </PanelBody>
      </div>
    </PanelScroll>
  )
}
