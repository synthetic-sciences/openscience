import { type Component } from "solid-js"
import { CredentialServices } from "./CredentialServices"
import { PanelBody, PanelHeader, PanelScroll } from "./_shared"

const Credentials: Component = () => (
  <PanelScroll>
    <PanelHeader
      title="Credentials"
      description="Add service credentials once and make them available to the tools that need them."
    />
    <PanelBody>
      <CredentialServices category="integration" title="Integrations" custom />
    </PanelBody>
  </PanelScroll>
)

export default Credentials
