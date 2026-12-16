import {
  Component,
  For,
  Show,
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js"
import { createMediaQuery } from "@solid-primitives/media"
import { Dialog } from "@synsci/ui/dialog"
import { Icon } from "@synsci/ui/icon"
import { IconButton } from "@synsci/ui/icon-button"
import { useDialog } from "@synsci/ui/context/dialog"
import { usePlatform } from "@/context/platform"
import {
  SETTINGS_PANELS,
  SETTINGS_SECTIONS,
  DEFAULT_PANEL,
  findPanel,
  preloadPanel,
  type SettingsPanelId,
} from "./settings/registry"
import { SettingsNavContext } from "./settings/nav"
import { SettingsFinder, type SettingsDestination } from "./settings/finder"
import { SettingsPanelStack } from "./settings/panel-stack"
import { settingsApi } from "./settings/api"
import { useLanguage } from "@/context/language"
import { useGlobalSDK } from "@/context/global-sdk"

// Scoped to the settings dialog only. Gives shared primitives and legacy
// panels one calm OpenScience hierarchy, grid, and surface stack without
// changing global component CSS or tokens.
export const SETTINGS_STYLES = `
.settings-dialog,
[data-component="dialog"]:has([data-slot="dialog-content"].settings-dialog) {
  --settings-space-1: 4px;
  --settings-space-2: 8px;
  --settings-space-3: 12px;
  --settings-space-4: 16px;
  --settings-space-5: 20px;
  --settings-space-6: 24px;
  --settings-space-7: 32px;
  --settings-radius-control: 8px;
  --settings-radius-card: 8px;
  --settings-radius-modal: var(--radius-lg, 16px);
  --settings-radius-pill: 999px;
  --settings-canvas: var(--color-bg);
  --settings-rail: var(--color-bg-subtle);
  --settings-surface: var(--color-surface-solid);
  --settings-surface-muted: var(--color-input);
  --settings-surface-hover: var(--color-hover);
  --settings-surface-active: var(--color-active);
  --settings-selection: color-mix(in srgb, var(--color-text) 10%, transparent);
  --settings-border: color-mix(in srgb, var(--color-border) 76%, transparent);
  --settings-border-strong: var(--color-border-strong);
  --settings-accent: var(--color-focus);
  --settings-accent-muted: color-mix(in srgb, var(--color-text-interactive) 10%, transparent);
  --settings-accent-strong: var(--color-text-interactive);
  /* Settings actions stay warm and tonal. Dark ink belongs to labels, not
     large filled controls; compact active states carry the product color. */
  --settings-primary: var(--color-interactive);
  --settings-primary-hover: var(--color-interactive-hover);
  --settings-on-primary: var(--color-text-interactive);
  --settings-toggle-active: var(--color-brand);
  --settings-shadow-modal: var(--atlas-shadow-md, var(--shadow-lg));
  --settings-shadow-card: none;
  --settings-type-title: 17px;
  --settings-type-heading: 16px;
  --settings-type-body: var(--font-size-base);
  --settings-type-row: var(--font-size-base);
  --settings-type-helper: var(--font-size-medium);
  --settings-leading-title: 24px;
  --settings-leading-body: 20px;
  --settings-leading-helper: 18px;
  --settings-page-width: 904px;
  --settings-row-padding: 9px 0;
  --settings-rail-width: clamp(210px, 21vw, 232px);
  --settings-gutter: 24px;
}
[data-color-scheme="dark"] .settings-dialog {
  --settings-canvas: var(--color-bg-subtle);
  --settings-rail: var(--color-bg);
}
.settings-dialog {
  font-family: var(--font-family-sans);
  font-feature-settings: var(--font-family-sans--font-feature-settings, normal);
  font-size: var(--settings-type-body);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-body);
  min-width: 0;
  min-height: 0;
  background: var(--settings-canvas);
  color: var(--color-text-secondary);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  font-synthesis: none;
}
.settings-dialog h2,
.settings-dialog h3,
.settings-dialog h4 {
  font-family: inherit;
  letter-spacing: -0.01em;
  text-wrap: balance;
}
.settings-dialog p {
  text-wrap: pretty;
}
.settings-dialog button,
.settings-dialog input,
.settings-dialog select,
.settings-dialog textarea {
  font-family: inherit;
}
/* A control that opts into the monospace utility (Storage's data-directory
   path, Connectors' SSH/host fields via FormField's mono prop) keeps it:
   .font-mono is a Tailwind utility in the low-priority utilities layer, so
   the dialog's own unlayered font-family: inherit reset above otherwise
   always wins over it regardless of specificity. */
.settings-dialog .font-mono {
  font-family: var(--font-mono);
}
.settings-dialog .atlas-section-label,
.settings-section-label {
  color: var(--color-text-muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: var(--font-weight-medium);
  letter-spacing: 0;
  line-height: 16px;
}
.settings-dialog [data-component="switch"] {
  --switch-active-color: var(--settings-toggle-active);
}
.settings-dialog [data-slot="select-select-trigger"] {
  min-height: 32px;
  border-color: transparent;
  border-radius: var(--settings-radius-control);
  background: var(--settings-surface-muted);
}
.settings-dialog [data-component="button"] {
  border-radius: var(--settings-radius-control);
  box-shadow: none;
}
.settings-dialog [data-component="button"][data-variant="secondary"] {
  border: 1px solid transparent;
  background: var(--settings-surface-muted);
  color: var(--color-text);
}
.settings-dialog [data-component="button"][data-variant="secondary"]:hover:not(:disabled),
.settings-dialog [data-component="button"][data-variant="secondary"]:focus:not(:disabled) {
  border-color: transparent;
  background: var(--settings-surface-hover);
}
.settings-dialog [data-component="button"][data-variant="primary"] {
  border-color: var(--color-border-weak);
  background: var(--settings-primary);
  color: var(--settings-on-primary);
  box-shadow: var(--shadow-xs-border);
}
.settings-dialog [data-component="button"][data-variant="primary"]:hover:not(:disabled),
.settings-dialog [data-component="button"][data-variant="primary"]:focus:not(:disabled) {
  border-color: var(--color-border-hover);
  background: var(--settings-primary-hover);
}
.settings-dialog .settings-button[data-variant="primary"] {
  border-color: transparent;
  background: var(--settings-primary);
  color: var(--settings-on-primary);
}
.settings-dialog .settings-button[data-variant="primary"]:hover:not(:disabled) {
  background: var(--settings-primary-hover);
}
.settings-dialog [data-component="button"]:is(:disabled, [data-disabled], [aria-disabled="true"]) {
  cursor: not-allowed;
  opacity: 0.48;
  pointer-events: none;
}
.settings-dialog [data-component="switch"]:is([data-disabled], [aria-disabled="true"]) {
  cursor: not-allowed;
  opacity: 0.48;
}
.settings-dialog [data-component="switch"]:is([data-disabled], [aria-disabled="true"])
  [data-slot="switch-control"] {
  cursor: not-allowed;
}
.settings-dialog [data-component="button"][data-variant="ghost"]:hover:not(:disabled),
.settings-dialog [data-component="button"][data-variant="ghost"]:focus-visible:not(:disabled) {
  background: var(--settings-surface-hover);
}
.settings-dialog > [data-slot="dialog-header"] {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  white-space: nowrap;
}
[data-component="select-content"][data-trigger-style="settings"] {
  border-radius: var(--settings-radius-card);
  padding: 5px;
}
[data-component="select-content"][data-trigger-style="settings"] [data-slot="select-select-item"] {
  border-radius: var(--settings-radius-control);
}

/* ── Fixed modal frame ──────────────────────────────────────────────────────
   The settings modal is ONE size regardless of the active panel. The rail +
   header stay fixed; only each panel body scrolls inside this frame. Without
   the height:100% override the shared dialog content grows to fit its content,
   so the box jumps size between tabs — the fix is to pin content to the fixed
   container height and let panels manage their own internal overflow. */
[data-component="dialog"]:has([data-slot="dialog-content"].settings-dialog) [data-slot="dialog-container"] {
  box-sizing: border-box;
  width: min(calc(100vw - 32px), 1140px);
  height: min(calc(100dvh - 40px), 896px);
  overflow: hidden;
  border: 1px solid var(--settings-border);
  border-radius: var(--settings-radius-modal);
  background: var(--settings-canvas);
  box-shadow: var(--settings-shadow-modal);
  isolation: isolate;
}
[data-component="dialog"]:has([data-slot="dialog-content"].settings-dialog) [data-slot="dialog-content"] {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-radius: inherit;
  background: transparent;
  box-shadow: none;
}
[data-component="dialog"]:has([data-slot="dialog-content"].settings-dialog) [data-slot="dialog-body"] {
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.settings-layout {
  position: relative;
  display: grid;
  grid-template-columns: var(--settings-rail-width) minmax(0, 1fr);
  grid-template-rows: 48px minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.settings-main__header {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: var(--settings-space-2);
  min-width: 0;
  padding-inline: var(--settings-space-4) var(--settings-space-3);
  border-bottom: 1px solid var(--settings-border);
  background: var(--settings-canvas);
}
.settings-nav__title {
  color: var(--color-text);
  font-size: 16px;
  font-weight: var(--font-weight-semibold, 600);
  line-height: 22px;
  letter-spacing: -0.015em;
}
/* The active heading stays aligned with the panel as its content scrolls. */
.settings-main__context {
  min-width: 0;
  margin: 0;
  display: flex;
  align-items: center;
  color: var(--color-text);
  font-size: var(--settings-type-title);
  font-weight: var(--font-weight-semibold, 600);
  line-height: var(--settings-leading-title);
}
@media (min-width: 821px) {
  .settings-main__header {
    padding-inline-start: 0;
    gap: 0;
  }
  .settings-nav__title {
    display: flex;
    align-items: center;
    align-self: stretch;
    flex: 0 0 var(--settings-rail-width);
    padding-inline: var(--settings-space-4);
    border-inline-end: 1px solid var(--settings-border);
    background: var(--settings-rail);
  }
  .settings-main__context {
    padding-inline-start: calc(var(--settings-gutter) + max(0px, (100% - var(--settings-rail-width) - var(--settings-page-width) + var(--settings-space-3)) / 2));
  }
}
.settings-main__context span,
.settings-nav__mobile-trigger span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.settings-main__actions {
  flex: none;
  margin-inline-start: auto;
  display: flex;
  align-items: center;
  gap: var(--settings-space-1);
}
.settings-main__history {
  display: flex;
  padding-inline-end: var(--settings-space-2);
  margin-inline-end: var(--settings-space-1);
  border-inline-end: 1px solid var(--settings-border);
}
.settings-main__actions button {
  width: 32px;
  border-radius: var(--settings-radius-control);
}
.settings-nav {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  padding: var(--settings-space-3);
  overflow: hidden;
  border-inline-end: 1px solid var(--settings-border);
  background: var(--settings-rail);
}
.settings-nav__sections,
.settings-nav__finder {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  flex: 1;
}
.settings-nav__finder {
  gap: var(--settings-space-3);
}
.settings-nav__search {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--settings-space-2);
  min-width: 0;
  min-height: 34px;
  padding-inline: 10px 8px;
  border: 1px solid transparent;
  border-radius: 9px;
  color: var(--color-text-muted);
  background: var(--settings-surface-muted);
}
.settings-nav__search:hover {
  border-color: var(--settings-border);
}
.settings-nav__search kbd {
  color: var(--color-text-muted);
  font: inherit;
  font-size: 12px;
  pointer-events: none;
}
@media (pointer: coarse), (max-width: 820px) {
  .settings-nav__search kbd {
    display: none;
  }
}
.settings-nav__search:focus-within {
  border-color: var(--settings-accent);
  outline: 1px solid var(--settings-accent);
}
.settings-nav__search input {
  flex: 1;
  min-width: 0;
  color: var(--color-text);
  background: transparent;
  border: 0;
  outline: 0;
  font: inherit;
}
.settings-nav__search input::-webkit-search-cancel-button {
  appearance: none;
}
.settings-nav__search .settings-nav__clear {
  display: grid;
  place-items: center;
  width: 24px;
  min-height: 24px;
  border-radius: var(--settings-radius-control);
  color: var(--color-text-muted);
}
.settings-nav__clear:hover {
  color: var(--color-text);
  background: var(--settings-surface-hover);
}
.settings-nav__list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--settings-border-strong) transparent;
  scroll-padding-block: var(--settings-space-2);
}
.settings-nav__section {
  display: flex;
  flex-direction: column;
  flex: none;
}
.settings-nav__section + .settings-nav__section::before {
  content: "";
  margin: 6px 8px;
  border-block-start: 1px solid var(--settings-border);
}
.settings-nav .settings-nav__item {
  min-width: 0;
  min-height: 35px;
  flex: none;
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr);
  align-items: center;
  gap: var(--settings-space-2);
  padding: 5px var(--settings-space-2);
  border: 0;
  border-radius: 9px;
  background: transparent;
  font-family: var(--font-family-sans);
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-regular);
  letter-spacing: -0.01em;
  line-height: 1.3;
  color: var(--color-text-secondary);
  text-align: start;
}
.settings-nav__item:hover,
.settings-nav__item:focus-visible {
  background: var(--settings-surface-hover);
  color: var(--color-text);
}
.settings-nav__item[data-active="true"] {
  background: color-mix(in srgb, var(--color-text) 13%, transparent);
  color: var(--color-text);
  font-weight: var(--font-weight-medium);
}
.settings-nav__item [data-component="icon"] {
  color: var(--color-text-muted);
  justify-self: center;
  width: 16px;
  height: 16px;
}
.settings-nav__item:hover [data-component="icon"],
.settings-nav__item:focus-visible [data-component="icon"],
.settings-nav__item[data-active="true"] [data-component="icon"] {
  color: var(--color-text);
}
.settings-nav__item[data-pending="true"] [data-component="icon"] {
  opacity: 0.55;
}
.settings-nav .settings-nav__item:focus-visible {
  outline-offset: -2px;
}
.settings-nav__matches {
  display: block;
  font-size: 13px;
  padding: 0 var(--settings-space-2) var(--settings-space-2);
  color: var(--color-text-muted);
}
.settings-nav__result span {
  display: grid;
  min-width: 0;
  overflow-wrap: anywhere;
}
.settings-nav__result small {
  color: var(--color-text-muted);
  font-size: 13px;
  line-height: 18px;
}
.settings-nav__footer {
  display: grid;
  flex: 0 0 auto;
  grid-template-columns: 32px minmax(0, 1fr) 16px;
  align-items: center;
  gap: var(--settings-space-2);
  margin-top: var(--settings-space-1);
  padding: 5px 8px;
  border-radius: 9px;
  background: transparent;
  color: var(--color-text-muted);
  text-align: start;
}
.settings-nav__footer:hover {
  background: var(--settings-surface-hover);
}
.settings-nav__avatar {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--settings-selection);
  color: var(--color-text);
  font-size: 14px;
  font-weight: var(--font-weight-medium);
}
.settings-nav__identity {
  min-width: 0;
  display: grid;
}
.settings-nav__identity-name,
.settings-nav__identity-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings-nav__identity-name {
  color: var(--color-text);
  font-size: 14px;
  line-height: 20px;
}
.settings-nav__identity-meta {
  font-size: 12px;
  line-height: 18px;
}
.settings-main {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--settings-canvas);
  container: settings-main / inline-size;
}
.settings-main__viewport {
  position: relative;
  width: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  overscroll-behavior: contain;
  background: var(--settings-canvas);
}
.settings-main__viewport > :where(*) {
  min-width: 0;
}
.settings-panel-slot {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
}
.settings-panel-slot[hidden] {
  display: none;
}
.settings-panel-loading {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  background: var(--settings-canvas);
}
/* Section skeletons keep the rows' geometry so a section resolves in place. */
.settings-panel-loading__rows span {
  display: block;
  border-radius: var(--settings-radius-control);
  background: var(--settings-surface-muted);
}
.settings-panel-loading__rows {
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px;
  border: 0;
  border-radius: var(--settings-radius-card);
  background: var(--settings-surface);
  box-shadow: var(--settings-shadow-card);
}
.settings-panel-loading__rows span {
  height: 64px;
  border-radius: var(--settings-radius-control);
  background: var(--settings-surface-muted);
}
.settings-panel-loading__rows span + span {
  border-top: 0;
}
/* A skeleton nested inside a card borrows the card's surface instead of
   stacking a second one. */
.settings-card > .settings-panel-loading__rows {
  padding: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
.settings-card-empty {
  margin: 0;
  padding: 14px var(--settings-space-3);
  color: var(--color-text-muted);
  font-size: var(--settings-type-helper);
  line-height: var(--settings-leading-helper);
  text-align: center;
  text-wrap: pretty;
}
.settings-inline-link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.settings-inline-link:hover,
.settings-inline-link:focus-visible {
  color: var(--color-text);
}
/* An inline link is text: it does not take a control's height. */
.settings-dialog .settings-inline-link,
.settings-dialog .settings-inline-link:not(:disabled) {
  min-height: 0;
  height: auto;
  display: inline;
  line-height: inherit;
  vertical-align: baseline;
  color: var(--color-text-muted);
  transform: none;
}
.settings-dialog .settings-inline-link:hover {
  color: var(--color-text);
}
[data-login-approval] {
  margin: var(--settings-space-2) 0 0;
}
.settings-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--settings-space-3);
}
.settings-form-grid > [data-span="full"] {
  grid-column: 1 / -1;
}

.settings-page-header {
  width: 100%;
  max-width: var(--settings-page-width);
  margin-inline: auto;
  padding: var(--settings-space-4) var(--settings-gutter) 0;
}
.settings-page-header__inner {
  display: flex;
  flex-direction: column;
  gap: var(--settings-space-3);
}
.settings-page-header h2 {
  display: block;
  margin: 0;
  color: var(--color-text);
  font-size: var(--settings-type-title);
  font-weight: var(--font-weight-semibold, 600);
  line-height: var(--settings-leading-title);
  letter-spacing: -0.015em;
}
.settings-page-header p {
  margin: 0;
  max-width: 74ch;
  color: var(--color-text-secondary);
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-helper);
}
.settings-page-body {
  display: flex;
  width: 100%;
  max-width: var(--settings-page-width);
  flex-direction: column;
  gap: var(--settings-space-5);
  margin-inline: auto;
  padding: var(--settings-space-4) var(--settings-gutter) var(--settings-space-7);
}
.settings-section {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--settings-space-2);
}
.settings-section-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--settings-space-4);
}
.settings-section-heading > div {
  min-width: 0;
}
.settings-section-heading h3 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--settings-type-heading);
  font-weight: var(--font-weight-semibold, 600);
  line-height: 24px;
}
.settings-page-body [id] {
  scroll-margin-block: var(--settings-space-4);
}
.settings-section-heading p {
  max-width: 74ch;
  margin: 2px 0 0;
  color: var(--color-text-muted);
  font-size: var(--settings-type-helper);
  line-height: var(--settings-leading-helper);
}
.settings-section-heading > span {
  display: none;
}
.settings-section-heading--compact {
  min-height: 20px;
  align-items: center;
  gap: 8px;
  padding-inline: 2px;
}
.credential-services {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.settings-list-item + .settings-list-item {
  border-top: 1px solid var(--settings-border);
}
.settings-list-row {
  min-height: 48px;
  display: flex;
  align-items: center;
  gap: var(--settings-space-3);
  padding: var(--settings-row-padding);
  border-radius: 0;
}
.settings-list-copy {
  min-width: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  overflow-wrap: anywhere;
}
.settings-list-copy strong {
  color: var(--color-text);
  font-size: var(--settings-type-row);
  font-weight: var(--font-weight-medium);
  line-height: var(--settings-leading-body);
}
.settings-list-copy span {
  color: var(--color-text-muted);
  font-size: var(--settings-type-helper);
  line-height: var(--settings-leading-helper);
  text-wrap: pretty;
}
.settings-list-actions,
.credential-form-actions {
  display: flex;
  align-items: center;
  gap: 7px;
}
.credential-form {
  display: grid;
  gap: var(--settings-space-3);
  padding: 4px var(--settings-space-3) var(--settings-space-4) 56px;
}
.credential-form--custom {
  padding: 20px;
}
.credential-form-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(140px, 0.55fr);
  gap: 10px;
}
.credential-form label {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.credential-form label > span {
  color: var(--color-text-muted);
  font-size: 12px;
}
.credential-form input,
.credential-form textarea {
  width: 100%;
  min-height: 32px;
  padding: 5px 9px;
  border: 1px solid transparent;
  border-radius: var(--settings-radius-control);
  outline: none;
  background: var(--settings-surface-muted);
  color: var(--color-text);
  font-size: 13px;
}
.credential-form textarea {
  min-height: 94px;
  resize: vertical;
}
.credential-form input:focus,
.credential-form textarea:focus {
  border-color: var(--color-focus-ring);
  box-shadow: var(--color-focus-halo);
}
.credential-form > p {
  margin: -2px 0 0;
  color: var(--color-text-muted);
  font-size: 12px;
}
.settings-add-row {
  min-height: 32px;
  align-self: flex-start;
  padding: 0 11px;
  border-radius: var(--settings-radius-control);
  color: var(--color-text-muted);
  font-size: 12px;
  font-weight: var(--font-weight-medium);
}
.settings-add-row:hover {
  background: var(--settings-surface-hover);
  color: var(--color-text);
}

/* Lists share the page surface. Editors keep their own controls and spacing. */
.settings-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0;
  padding: 0;
}
/* Rows inside one card are separated by hairlines, not by padding. */
.settings-card > .settings-row + .settings-row,
.settings-card > .settings-list-item + .settings-list-item,
.settings-card > .settings-preference-row + .settings-preference-row,
.settings-card > .settings-row + .settings-card-empty,
.settings-card > .settings-row + .settings-list-item,
.settings-card > .settings-list-item + .settings-row {
  border-top: 1px solid var(--settings-border);
}
/* A field inside a row is the same height as the row's button. */
.settings-card .settings-row .settings-field:not(.settings-field--multiline) {
  min-height: 28px;
  height: 28px;
  padding-block: 0;
  font-size: var(--settings-type-helper);
}
.settings-form-card {
  display: flex;
  flex-direction: column;
  gap: var(--settings-space-4);
  padding: var(--settings-space-4);
}
.settings-row {
  min-height: 48px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--settings-space-3);
  padding: var(--settings-row-padding);
  border: 0;
  border-radius: 0;
}
.settings-card .settings-row[data-interactive="true"] {
  cursor: pointer;
  width: 100%;
}
.settings-row[data-interactive="true"]:hover {
  background: var(--settings-surface-hover);
}
.settings-empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 40px 16px;
  text-align: center;
}
.settings-empty-state__icon {
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--settings-radius-card);
  background: var(--settings-surface-muted);
  color: var(--color-icon-muted);
}
.settings-alert {
  min-height: 42px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border: 0;
  border-radius: var(--settings-radius-control);
  color: var(--color-text-muted);
  background: var(--settings-surface-muted);
}
.settings-alert[data-tone="critical"] {
  color: var(--color-error);
  background: color-mix(in srgb, var(--color-error) 6%, transparent);
}
.settings-alert[data-tone="warning"] {
  color: var(--color-text-warning);
  background: var(--color-warning-muted);
}
.settings-alert[data-stacked="true"] {
  align-items: stretch;
  flex-direction: column;
  justify-content: flex-start;
}
.settings-list-header {
  min-height: 30px;
  display: flex;
  align-items: center;
  padding: 0 var(--settings-space-3);
  border-bottom: 0;
  border-radius: var(--settings-radius-control);
  background: transparent;
}
.settings-model-row {
  flex-wrap: nowrap;
  justify-content: space-between;
}
.settings-icon-action {
  width: 32px;
  height: 32px;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  border-radius: var(--settings-radius-control);
  color: var(--color-text-muted);
  background: transparent;
}
.settings-icon-action:hover,
.settings-icon-action[data-pinned="true"] {
  color: var(--color-text);
  background: var(--settings-surface-hover);
}
.settings-provider-key {
  min-height: 32px;
  padding-block: 5px;
  font-family: var(--font-family-mono);
}
.settings-avatar {
  width: 32px;
  height: 32px;
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--settings-radius-control);
  background: var(--settings-surface-muted);
  color: var(--color-icon-strong);
  font-size: var(--settings-type-body);
  font-weight: var(--font-weight-medium);
  line-height: 1;
}
.settings-avatar[data-tinted="true"] {
  border-color: transparent;
}
.settings-provider-logo {
  position: relative;
  width: 32px;
  height: 32px;
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border: 0;
  border-radius: var(--settings-radius-control);
  background: var(--settings-surface-muted);
  color: var(--color-text);
}
.settings-provider-logo[data-size="small"] {
  width: 24px;
  height: 24px;
  border-radius: calc(var(--settings-radius-control) - 2px);
}
.settings-chip {
  min-height: 20px;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  padding: 2px 7px;
  border: 0;
  border-radius: var(--settings-radius-pill);
  background: var(--settings-surface-muted);
  color: var(--color-text-muted);
  font-size: 11px;
  font-weight: var(--font-weight-medium);
  line-height: 15px;
}
.settings-toolbar {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
/* One segmented control recipe (shared with Models' access-mode options):
   borderless muted track, quiet selected segment, no shadow. */
.settings-segmented-control {
  min-height: 32px;
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 0;
  border-radius: var(--settings-radius-control);
  background: var(--settings-surface-muted);
}
.settings-segmented-control__option {
  min-width: 0;
  min-height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: calc(var(--settings-radius-control) - 2px);
  background: transparent;
  color: var(--color-text-muted);
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-medium);
  white-space: nowrap;
}
.settings-segmented-control__option:hover,
.settings-segmented-control__option[data-selected="true"] {
  color: var(--color-text);
  background: var(--settings-surface-hover);
}
.settings-control {
  min-width: 0;
  min-height: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--settings-radius-control);
  background: var(--settings-surface-muted);
  color: var(--color-text);
  font-size: var(--settings-type-body);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-body);
  transition:
    background 140ms ease,
    border-color 140ms ease,
    color 140ms ease;
}
.settings-control--search {
  min-width: 140px;
  flex: 1;
  cursor: text;
}
.settings-control--search:focus-within {
  border-color: var(--color-focus-ring);
  box-shadow: var(--color-focus-halo);
}
.settings-control--menu,
.settings-control--primary {
  flex: 0 0 auto;
  cursor: pointer;
}
.settings-control--menu:hover,
.settings-control--menu[data-expanded] {
  background: var(--settings-surface-active);
}
.settings-control--primary {
  border-color: transparent;
  background: var(--settings-surface-muted);
  color: var(--color-text);
}
.settings-control--primary:hover,
.settings-control--primary[data-expanded] {
  background: var(--settings-surface-hover);
}
.settings-control--primary [data-component="icon"] {
  color: currentColor;
}
.settings-field {
  width: 100%;
  min-height: 32px;
  padding: 5px 10px;
  border: 1px solid transparent;
  border-radius: var(--settings-radius-control);
  outline: none;
  background: var(--settings-surface-muted);
  color: var(--color-text);
  font-size: var(--settings-type-body);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-body);
}
.settings-field:focus {
  border-color: var(--color-focus-ring);
  box-shadow: var(--color-focus-halo);
}
.settings-field::placeholder {
  color: var(--color-text-muted);
}
.settings-field--multiline {
  min-height: 96px;
  resize: vertical;
}
.settings-button {
  min-height: 28px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--settings-radius-control);
  color: var(--color-text);
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-medium);
  transition:
    background 140ms ease,
    border-color 140ms ease,
    color 140ms ease,
    opacity 140ms ease;
}
.settings-button[data-variant="primary"] {
  border-color: var(--color-border-weak);
  background: var(--settings-primary);
  color: var(--settings-on-primary);
  box-shadow: var(--shadow-xs-border);
}
.settings-button[data-variant="primary"]:hover {
  background: var(--settings-primary-hover);
}
.settings-button[data-variant="ghost"] {
  border-color: transparent;
  color: var(--color-text-muted);
  background: transparent;
}
.settings-button[data-variant="ghost"]:hover {
  color: var(--color-text);
  background: var(--settings-surface-hover);
}
.settings-button[data-variant="danger"] {
  color: var(--color-text-on-error);
  background: var(--color-error-muted);
}
.settings-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* Panel-local semantic hooks. These keep icon, status, and action hierarchy
   consistent without forcing each Settings page to invent its own colors. */
.settings-row-icon,
.settings-alert__icon {
  width: 32px;
  height: 32px;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--settings-radius-control);
  background: var(--color-hover);
  color: var(--color-icon-strong);
}
.settings-alert__icon {
  width: 28px;
  height: 28px;
}
.settings-status {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  padding: 0;
  border: 0;
  color: var(--color-text-muted);
  background: transparent;
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-helper);
  white-space: nowrap;
}
.settings-status__dot {
  display: none;
}
/* The status and control slots of a grammar row. */
.settings-row-status {
  flex: 0 0 auto;
  margin-left: auto;
  color: var(--color-text-muted);
  font-size: var(--settings-type-helper);
  line-height: var(--settings-leading-helper);
  white-space: nowrap;
}
.settings-row-control {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--settings-space-2);
  max-width: 100%;
}
.settings-row-status + .settings-row-control {
  margin-left: 0;
}
.settings-row-control:first-child,
.settings-list-copy + .settings-row-control {
  margin-left: auto;
}
.settings-row-chevron {
  flex: 0 0 auto;
  margin-left: auto;
  color: var(--color-icon-muted);
}
.settings-row-status + .settings-row-chevron,
.settings-row-control + .settings-row-chevron {
  margin-left: 0;
}
.settings-row--grammar {
  flex-wrap: nowrap;
  width: 100%;
  text-align: left;
}
.settings-row > .settings-list-copy {
  flex-basis: 140px;
}
.settings-row--grammar .settings-list-copy {
  flex: 1 1 220px;
}
@container settings-main (max-width: 520px) {
  .settings-row--general:has([data-slot="select-select-trigger"], .settings-segmented-control, .settings-sound-volume) {
    gap: var(--settings-space-2);
  }
  .settings-row--general:has([data-slot="select-select-trigger"], .settings-segmented-control, .settings-sound-volume) > :last-child,
  .settings-row--general [data-component="select"],
  .settings-row--general [data-slot="select-select-trigger"],
  .settings-row--general .settings-segmented-control,
  .settings-row--general .settings-sound-volume {
    width: 100%;
  }
  .settings-row--general [data-slot="select-select-trigger"] {
    justify-content: space-between;
  }
  .settings-row--general .settings-segmented-control__option {
    flex: auto;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .settings-row--grammar {
    flex-wrap: wrap;
    gap: var(--settings-space-2);
  }
  .settings-row--grammar .settings-list-copy {
    flex-basis: 150px;
  }
  .settings-row--grammar .settings-row-status {
    white-space: normal;
    overflow-wrap: anywhere;
    max-width: 100%;
  }
  .settings-row--grammar .settings-row-control {
    flex-wrap: wrap;
    margin-inline-start: auto;
  }
}
.settings-panel-action {
  border-radius: var(--settings-radius-control);
}
.settings-panel-action--quiet {
  color: var(--color-text-muted);
}
.settings-panel-action--danger-quiet {
  border-color: transparent;
  color: var(--color-text-danger);
  background: transparent;
}
.settings-panel-action--danger-quiet:hover:not(:disabled) {
  border-color: var(--color-border-error);
  background: var(--color-error-muted);
}
.settings-provider-key-form,
.settings-defaults-card,
.settings-model-catalog {
  background: var(--settings-surface);
}

/* Panels use the shared type utility names, but the shell owns their semantic
   role. Keep title, row label, body, and helper text distinct instead of
   flattening every class (and even inline styles) to one 12px weight. */
.settings-dialog .text-16-medium {
  font-family: inherit;
  font-size: var(--settings-type-heading);
  font-weight: var(--font-weight-medium);
  line-height: var(--settings-leading-title);
  letter-spacing: -0.015em;
}
.settings-dialog .settings-page-header h2 {
  font-size: var(--settings-type-title);
  font-weight: var(--font-weight-semibold, 600);
}
.settings-dialog .text-14-medium {
  font-family: inherit;
  font-size: var(--settings-type-row);
  font-weight: var(--font-weight-medium);
  line-height: var(--settings-leading-body);
  letter-spacing: -0.006em;
}
.settings-dialog .text-13-medium {
  font-family: inherit;
  font-size: var(--settings-type-body);
  font-weight: var(--font-weight-medium);
  line-height: var(--settings-leading-body);
  letter-spacing: 0;
}
.settings-dialog .text-12-medium {
  font-family: inherit;
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-medium);
  line-height: var(--settings-leading-helper);
  letter-spacing: 0;
}
.settings-dialog .text-14-regular {
  font-family: inherit;
  font-size: var(--settings-type-body);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-body);
  letter-spacing: 0;
}
.settings-dialog .text-13-regular {
  font-family: inherit;
  font-size: var(--settings-type-body);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-body);
  letter-spacing: 0;
}
.settings-dialog :where(.text-12-regular, .text-11-regular, .text-10-regular) {
  font-family: inherit;
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-helper);
  letter-spacing: 0;
}
.settings-dialog :where(.text-11-medium, .text-10-medium) {
  font-family: inherit;
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-medium);
  line-height: var(--settings-leading-helper);
  letter-spacing: 0;
}
.settings-dialog [class~="tracking-wide"] {
  letter-spacing: 0;
}
.settings-dialog :where(button, [role="button"], [data-slot="select-select-trigger"]) {
  min-height: 32px;
}
.settings-dialog :where(input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea) {
  min-height: 32px;
}
.settings-dialog :where(.text-text-weaker, [class*="text-text-weak/"]) {
  color: var(--color-text-muted);
}
.settings-dialog :where(input, textarea)::placeholder {
  color: var(--color-text-muted);
  opacity: 1;
}
.settings-dialog [data-slot="select-select-trigger"] span {
  font-size: var(--settings-type-body);
  line-height: var(--settings-leading-body);
}
.settings-dialog :where(button, [role="button"]):not(:disabled) {
  transition:
    background-color 140ms ease,
    border-color 140ms ease,
    color 140ms ease,
    opacity 140ms ease,
    transform 120ms ease;
}
.settings-dialog :where(button, [role="button"]):not(:disabled):active {
  transform: scale(0.98);
}
.settings-dialog :where(button, input, select, textarea):focus-visible {
  outline: 2px solid var(--color-focus);
  outline-offset: 2px;
  transition-duration: 0ms;
}
@media (pointer: coarse) {
  .settings-nav .settings-nav__item,
  .settings-dialog :where(button, [role="button"], [data-slot="select-select-trigger"]),
  .settings-dialog :where(input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea) {
    min-height: 44px;
  }
}

@media (prefers-reduced-transparency: reduce) {
  [data-component="dialog"]:has([data-slot="dialog-content"].settings-dialog) [data-slot="dialog-container"],
  .settings-dialog,
  .settings-main,
  .settings-main__header {
    background: var(--settings-canvas);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  .settings-nav {
    background: var(--settings-rail);
  }
}

@media (prefers-contrast: more) {
  [data-component="dialog"]:has([data-slot="dialog-content"].settings-dialog) [data-slot="dialog-container"],
  .settings-nav,
  .settings-main__header,
  .settings-card {
    border-color: var(--settings-border-strong);
  }
}

/* Generic panels respond to the Settings column rather than the browser.
   Panels with bespoke layouts own their intrinsic breakpoints locally. */
@container settings-main (max-width: 600px) {
  .credential-form-grid {
    grid-template-columns: 1fr;
  }
}

@container settings-main (max-width: 520px) {
  .settings-form-grid {
    grid-template-columns: 1fr;
  }
}

@container settings-main (max-width: 480px) {
  .settings-section-heading {
    align-items: flex-start;
    flex-direction: column;
    gap: 6px;
  }
  .settings-list-row,
  .settings-model-row {
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .settings-list-actions,
  .credential-form-actions {
    width: 100%;
    flex-wrap: wrap;
    padding-left: 44px;
  }
  .credential-form {
    padding-left: 14px;
  }
}

@media (max-width: 820px) {
  [data-component="dialog"]:has([data-slot="dialog-content"].settings-dialog) [data-slot="dialog-container"] {
    width: calc(100vw - 16px);
    height: calc(100dvh - 16px);
  }
  .settings-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .settings-nav {
    display: none;
  }
  .settings-nav__mobile-trigger {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    padding-inline: 8px;
    border-radius: var(--settings-radius-control);
    background: var(--settings-surface-muted);
    color: var(--color-text);
    font-size: var(--settings-type-body);
    text-align: start;
  }
  .settings-nav__mobile-trigger:hover {
    background: var(--settings-surface-hover);
  }
  .settings-nav[data-mobile-open="true"] {
    position: absolute;
    inset: 48px 0 auto 0;
    z-index: 30;
    display: flex;
    max-height: min(78dvh, calc(100% - 48px));
    border-inline-end: 0;
    border-bottom: 1px solid var(--settings-border);
    box-shadow: var(--settings-shadow-modal);
  }
  .settings-nav__sections,
  .settings-nav__finder,
  .settings-nav__list {
    flex: 1 1 auto;
  }
  .settings-nav__footer {
    display: none;
  }
  .settings-layout {
    --settings-gutter: 16px;
  }
  .credential-form-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 520px) {
  .settings-nav__title {
    display: none;
  }
  .settings-main__header {
    gap: 4px;
    padding-inline: 8px;
  }
  .settings-main__history {
    padding-inline-end: 0;
    margin-inline-end: 0;
    border: none;
  }
  .settings-main__actions {
    gap: 0;
  }
  .settings-main__context,
  .settings-nav__mobile-trigger {
    flex: auto;
  }
  .settings-nav__mobile-trigger span {
    flex: 1;
  }
}
@media (min-width: 821px) and (pointer: fine) {
  .settings-nav__list {
    container: settings-nav / size;
  }
}
/* Reserve room for the three dividers. Short windows scroll
   instead of shrinking navigation below a comfortable target. */
@container settings-nav (min-height: 0px) {
  .settings-nav__section .settings-nav__item {
    min-height: clamp(30px, (100cqh - 40px) / var(--settings-panels), 35px);
    padding-block: 4px;
  }
}
@container settings-nav (max-height: 540px) {
  .settings-nav__section .settings-nav__item {
    min-height: max(30px, (100cqh - 28px) / var(--settings-panels));
  }
  .settings-nav__section + .settings-nav__section::before {
    margin-block: var(--settings-space-1);
  }
}
@media (max-height: 600px) {
  .settings-page-header {
    padding-block: 12px 0;
  }
  .settings-page-body {
    gap: 16px;
    padding-block: 12px 24px;
  }
}
[data-component="dialog"]:has([data-slot="dialog-content"].settings-expanded) [data-slot="dialog-container"] {
  width: calc(100vw - 8px);
  height: calc(100dvh - 8px);
}

/* ── One grammar for every panel ───────────────────────────────────────────
   Status is plain muted text, never a pill or a dot. Logos and glyphs sit
   flat on the row at one size. Quiet actions are text links; primary row
   actions are the small secondary button. */
.settings-dialog .settings-preference-status,
.settings-dialog .settings-status,
.settings-dialog .settings-chip,
.settings-dialog .connectors-status,
.settings-dialog .scientific-tool-status,
.settings-dialog .models-provider-source {
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--color-text-muted);
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-regular);
  line-height: var(--settings-leading-helper);
}
.settings-dialog .settings-preference-status::before,
.settings-dialog .settings-status__dot,
.settings-dialog .scientific-tool-status__dot,
.settings-dialog .connectors-status > span,
.settings-dialog .models-provider-source::before {
  display: none;
}
.settings-dialog .settings-preference-status[data-tone="success"],
.settings-dialog .settings-status[data-tone="ready"],
.settings-dialog .scientific-tool-status[data-tone="success"],
.settings-dialog .connectors-status[data-tone="active"] {
  color: var(--color-text-secondary);
}
.settings-dialog .settings-preference-status[data-tone="warning"],
.settings-dialog .scientific-tool-status[data-tone="warning"],
.settings-dialog .scientific-tool-status[data-tone="danger"] {
  color: var(--color-text-warning);
}
.settings-dialog .settings-preference-icon,
.settings-dialog .settings-provider-logo,
.settings-dialog .settings-avatar,
.settings-dialog .settings-empty-state__icon,
.settings-dialog .models-provider-key-heading__icon {
  width: 20px;
  height: 20px;
  flex: 0 0 20px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--color-text-muted);
}
.settings-dialog .settings-provider-logo[data-size="small"] {
  width: 20px;
  height: 20px;
}
/* The leading slot of a row: a brand mark or a glyph, 20px, flat, the same
   in every list. Glyphs are muted; brand marks keep their colors. */
.settings-row-logo {
  width: 20px;
  height: 20px;
  display: inline-flex;
  flex: 0 0 20px;
  align-items: center;
  justify-content: center;
  align-self: center;
  overflow: hidden;
  color: var(--color-icon-muted);
}
.settings-row-logo img,
.settings-row-logo svg,
.settings-row-logo .settings-provider-logo,
.settings-row-logo .scientific-tool-logo {
  width: 20px;
  height: 20px;
  flex: 0 0 20px;
}
.settings-row-logo .scientific-tool-logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.settings-row-logo [data-component="icon"] {
  width: 16px;
  height: 16px;
}
.settings-dialog .settings-provider-logo img,
.settings-dialog .settings-provider-logo svg,
.settings-dialog .scientific-tool-logo img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.settings-dialog .settings-preference-icon[data-tone="success"] {
  color: var(--color-icon-success);
}
.settings-dialog .settings-preference-icon[data-tone="warning"] {
  color: var(--color-text-warning);
}
.settings-dialog .settings-preference-action {
  min-height: 28px;
  padding: 0 10px;
  border-radius: var(--settings-radius-control);
  background: var(--settings-surface-muted);
  color: var(--color-text);
  font-size: var(--settings-type-helper);
  font-weight: var(--font-weight-medium);
}
.settings-dialog .settings-preference-action[data-variant="quiet"] {
  background: transparent;
  color: var(--color-text-muted);
}
.settings-dialog [data-component="button"][data-size="small"] {
  min-height: 28px;
  height: 28px;
  padding: 0 10px;
  font-size: var(--settings-type-helper);
}
.settings-dialog .settings-row-copy strong,
.settings-dialog .settings-list-copy strong {
  font-size: var(--settings-type-row);
  font-weight: var(--font-weight-medium);
  line-height: var(--settings-leading-body);
}

@media (prefers-reduced-motion: reduce) {
  .settings-dialog *,
  .settings-dialog *::before,
  .settings-dialog *::after {
    scroll-behavior: auto !important;
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }
}
`

type FooterAccount = { session: boolean; user?: { email?: string } }

/** The signed-in person and the app version, as the rail's last row. */
const SettingsAccountFooter: Component<{ version?: string; onOpen: () => void }> = (props) => {
  const sdk = useGlobalSDK()
  const platform = usePlatform()
  const [account, { refetch }] = createResource(
    () => sdk.url,
    (url) => settingsApi<FooterAccount>(url, platform.fetch ?? fetch, "/account"),
  )
  const load = () => void refetch()
  onMount(() => window.addEventListener("openscience:account-changed", load))
  onCleanup(() => window.removeEventListener("openscience:account-changed", load))
  const identity = () => {
    if (account.loading) return "Checking account…"
    if (account.error) return "Account unavailable"
    const current = account()
    if (!current) return "Checking account…"
    return current.session ? current.user?.email || "Signed in" : "Not signed in"
  }
  const initial = () =>
    account.state === "ready" && account()?.session ? identity().trim().charAt(0).toUpperCase() : "O"
  return (
    <button
      type="button"
      class="settings-nav__footer"
      onClick={() => {
        if (account.error) load()
        props.onOpen()
      }}
      aria-label="Open Ace account"
    >
      <span class="settings-nav__avatar" aria-hidden="true">
        {initial()}
      </span>
      <span class="settings-nav__identity">
        <span class="settings-nav__identity-name" title={identity()}>
          {identity()}
        </span>
        <span class="settings-nav__identity-meta">OpenScience{props.version ? ` v${props.version}` : ""}</span>
      </span>
      <Icon name="chevron-right" size="small" />
    </button>
  )
}

export const DialogSettings: Component<{ initial?: SettingsPanelId; returnFocus?: HTMLElement }> = (props) => {
  const language = useLanguage()
  const platform = usePlatform()
  const dialog = useDialog()
  const initial = findPanel(props.initial ?? DEFAULT_PANEL)

  // Browser-style history so back/forward chevrons are real navigation.
  const [history, setHistory] = createSignal<SettingsDestination[]>([{ id: initial.id }])
  const [cursor, setCursor] = createSignal(0)
  // Keep the active panel plus the two most recent destinations. Retaining
  // every panel forever leaves large catalogs, subscriptions, and resources
  // alive after they disappear, so Customize gets slower the longer it stays
  // open. A small LRU keeps normal back-and-forth state without accumulating a
  // hidden settings application behind the visible panel.
  const [mounted, setMounted] = createSignal([initial])
  const [pending, setPending] = createSignal<SettingsPanelId>()
  const [expanded, setExpanded] = createSignal(false)
  const [navOpen, setNavOpen] = createSignal(false)
  const mobile = createMediaQuery("(max-width: 820px)")
  const [focusTarget, setFocusTarget] = createSignal<SettingsDestination>()
  // A search can jump within the current panel. Remember each history
  // entry separately so Back restores the view from before that jump.
  const offsets = new WeakMap<SettingsDestination, number>()
  const rememberScroll = () => {
    const entry = history()[cursor()]
    const pane = viewport?.querySelector<HTMLElement>("[data-settings-panel]:not([hidden]) [data-settings-scroll]")
    if (entry && pane) offsets.set(entry, pane.scrollTop)
  }
  let viewport: HTMLDivElement | undefined
  let layout: HTMLDivElement | undefined
  let nav: HTMLElement | undefined
  let navSections: HTMLDivElement | undefined
  let navTrigger: HTMLButtonElement | undefined
  let navigationRequest = 0

  const current = createMemo(() => findPanel(history()[cursor()]!.id))
  const canBack = createMemo(() => cursor() > 0)
  const canForward = createMemo(() => cursor() < history().length - 1)

  createEffect(() => {
    if (!mobile()) setNavOpen(false)
  })

  onMount(() => {
    const dismiss = () => setNavOpen(false)
    const outside = (event: Event) => {
      if (!navOpen() || !(event.target instanceof Node)) return
      if (!nav?.contains(event.target) && !navTrigger?.contains(event.target)) dismiss()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-recording-shortcut]")) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault()
        event.stopPropagation()
        if (mobile()) setNavOpen(true)
        const input = navSections?.querySelector("input")
        input?.focus()
        input?.select()
        return
      }
      if (event.key !== "Escape" || !navOpen()) return
      if (
        event.target instanceof Element &&
        event.target.closest('.settings-nav__finder[data-dialog-escape-scope="true"]')
      )
        return
      event.preventDefault()
      event.stopImmediatePropagation()
      setNavOpen(false)
      queueMicrotask(() => navTrigger?.focus())
    }
    layout?.addEventListener("keydown", keydown, true)
    layout?.addEventListener("focusin", outside)
    layout?.addEventListener("pointerdown", outside)

    // Keep the opening interaction light. Preloading every settings chunk at
    // once competes with the active panel on slower machines. The most likely
    // next destination is warmed during idle time; every other destination is
    // prefetched on pointer or keyboard intent below.
    const preloadSkills = () => void preloadPanel("skills").catch(() => undefined)
    let idleHandle: number | undefined
    let timerHandle: ReturnType<typeof setTimeout> | undefined
    const requestIdle = (window as Window & { requestIdleCallback?: typeof window.requestIdleCallback })
      .requestIdleCallback
    if (typeof requestIdle === "function") {
      idleHandle = requestIdle.call(window, preloadSkills, { timeout: 1_200 })
    } else {
      timerHandle = globalThis.setTimeout(preloadSkills, 600)
    }
    onCleanup(() => {
      layout?.removeEventListener("keydown", keydown, true)
      layout?.removeEventListener("focusin", outside)
      layout?.removeEventListener("pointerdown", outside)
      if (idleHandle !== undefined) window.cancelIdleCallback(idleHandle)
      if (timerHandle !== undefined) globalThis.clearTimeout(timerHandle)
    })
  })

  createEffect(() => {
    current().id
    navOpen()
    queueMicrotask(() =>
      navSections
        ?.querySelector<HTMLElement>('.settings-nav__item[data-active="true"]')
        ?.scrollIntoView({ behavior: "auto", block: "nearest", inline: "nearest" }),
    )
  })

  createEffect(() => {
    const target = focusTarget()
    if (!target || !viewport) return
    const focus = () => {
      const slot = viewport?.querySelector<HTMLElement>(`[data-settings-panel="${target.id}"]:not([hidden])`)
      const node = target.anchor ? slot?.querySelector<HTMLElement>(`[id="${CSS.escape(target.anchor)}"]`) : slot
      if (!node) return false
      if (!target.anchor) {
        const pane = slot?.querySelector<HTMLElement>("[data-settings-scroll]")
        if (!pane) return false
        pane.scrollTop = offsets.get(target) ?? 0
      }
      if (node.tabIndex < 0) node.tabIndex = -1
      node.focus({ preventScroll: true })
      if (target.anchor) node.scrollIntoView({ block: "start" })
      return true
    }
    // Lazy panels and credential rows can arrive after the history changes.
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect()
    })
    observer.observe(viewport, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "id"] })
    if (focus()) observer.disconnect()
    onCleanup(() => observer.disconnect())
  })

  const navigate = (id: SettingsPanelId, anchor?: string, focus = Boolean(anchor)) => {
    const destination = { id, anchor }
    const sameEntry = history()[cursor()]?.id === id && history()[cursor()]?.anchor === anchor
    if (!sameEntry) rememberScroll()
    setFocusTarget(focus ? destination : undefined)
    if (sameEntry) {
      if (navOpen() && !focus) queueMicrotask(() => navTrigger?.focus())
      setNavOpen(false)
      return
    }
    const restoreNavFocus = navOpen()
    const request = ++navigationRequest
    const next = history().slice(0, cursor() + 1)
    next.push(destination)

    // Navigation acknowledges synchronously. The destination owns its loading
    // skeleton through Suspense, so a click never looks ignored while a lazy
    // module or its first data request is still settling.
    batch(() => {
      const panel = findPanel(id)
      setMounted((panels) => [...panels.filter((item) => item.id !== id), panel].slice(-3))
      setHistory(next)
      setCursor(next.length - 1)
      setPending(id)
      setNavOpen(false)
    })
    if (restoreNavFocus && !focus) queueMicrotask(() => navTrigger?.focus())

    void preloadPanel(id)
      .catch(() => undefined)
      .finally(() => {
        if (request === navigationRequest) setPending(undefined)
      })
  }
  const moveHistory = (next: number) => {
    rememberScroll()
    navigationRequest += 1
    batch(() => {
      const destination = history()[next]!
      const panel = findPanel(destination.id)
      setFocusTarget(destination)
      setMounted((panels) => [...panels.filter((item) => item.id !== panel.id), panel].slice(-3))
      setPending(undefined)
      setCursor(next)
    })
  }
  const back = () => canBack() && moveHistory(cursor() - 1)
  const forward = () => canForward() && moveHistory(cursor() + 1)

  return (
    <>
      <style>{SETTINGS_STYLES}</style>
      <Dialog
        title={language.t("settings.shell.title")}
        action={<span aria-hidden="true" />}
        size="x-large"
        returnFocus={props.returnFocus}
        class="settings-dialog"
        classList={{ "settings-expanded": expanded() }}
      >
        <div ref={layout} class="settings-layout">
          <header class="settings-main__header">
            <div class="settings-nav__title">{language.t("settings.shell.title")}</div>
            <h2 class="settings-main__context" aria-live="polite">
              <Show when={mobile()} fallback={<span>{language.t(`settings.shell.panel.${current().id}`)}</span>}>
                <button
                  type="button"
                  ref={navTrigger}
                  class="settings-nav__mobile-trigger"
                  aria-expanded={navOpen()}
                  aria-controls="settings-section-menu"
                  data-dialog-escape-scope={navOpen() ? "true" : undefined}
                  onClick={() => setNavOpen((value) => !value)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowDown") return
                    event.preventDefault()
                    setNavOpen(true)
                    navSections?.querySelector("input")?.focus()
                  }}
                >
                  <Icon name={current().icon} size="small" />
                  <span>{language.t(`settings.shell.panel.${current().id}`)}</span>
                  <Icon name="chevron-down" size="small" classList={{ "rotate-180": navOpen() }} />
                </button>
              </Show>
            </h2>
            <div class="settings-main__actions">
              <div class="settings-main__history">
                <IconButton
                  icon="arrow-left"
                  variant="ghost"
                  disabled={!canBack()}
                  onClick={back}
                  aria-label={language.t("settings.shell.back")}
                />
                <IconButton
                  icon="arrow-right"
                  variant="ghost"
                  disabled={!canForward()}
                  onClick={forward}
                  aria-label={language.t("settings.shell.forward")}
                />
              </div>
              <IconButton
                icon={expanded() ? "collapse" : "expand"}
                variant="ghost"
                onClick={() => setExpanded((value) => !value)}
                aria-label={language.t(expanded() ? "settings.shell.collapse" : "settings.shell.expand")}
              />
              <IconButton
                icon="close"
                variant="ghost"
                onClick={() => dialog.close()}
                aria-label={language.t("common.close")}
              />
            </div>
          </header>
          {/* ── Left rail ── */}
          <nav
            ref={nav}
            class="settings-nav"
            aria-label={language.t("settings.shell.sections")}
            data-mobile-open={navOpen() ? "true" : undefined}
            data-dialog-escape-scope={navOpen() ? "true" : undefined}
          >
            <div
              id="settings-section-menu"
              class="settings-nav__sections"
              ref={navSections}
              style={{ "--settings-panels": SETTINGS_PANELS.length }}
            >
              <SettingsFinder open={(item) => navigate(item.id, item.anchor, true)}>
                <For each={SETTINGS_SECTIONS}>
                  {(section) => (
                    <div
                      class="settings-nav__section"
                      role="group"
                      aria-label={language.t(`settings.shell.group.${section.id}`)}
                    >
                      <For each={SETTINGS_PANELS.filter((p) => p.section === section.id)}>
                        {(panel) => (
                          <button
                            type="button"
                            class="settings-nav__item"
                            data-active={current().id === panel.id ? "true" : "false"}
                            data-pending={pending() === panel.id ? "true" : undefined}
                            onPointerEnter={() => void preloadPanel(panel.id).catch(() => undefined)}
                            onFocus={() => void preloadPanel(panel.id).catch(() => undefined)}
                            onClick={() => void navigate(panel.id)}
                            aria-busy={pending() === panel.id ? "true" : undefined}
                            aria-current={current().id === panel.id ? "page" : undefined}
                          >
                            <Icon name={panel.icon} size="normal" class="flex-shrink-0" />
                            <span class="truncate">{language.t(`settings.shell.panel.${panel.id}`)}</span>
                          </button>
                        )}
                      </For>
                    </div>
                  )}
                </For>
              </SettingsFinder>
            </div>
            <SettingsAccountFooter version={platform.version} onOpen={() => void navigate("ace")} />
          </nav>

          {/* ── Right column ── */}
          <div class="settings-main">
            {/* Body */}
            <div ref={viewport} class="settings-main__viewport" data-panel={current().id}>
              <SettingsNavContext.Provider value={(id, anchor) => void navigate(id, anchor)}>
                <SettingsPanelStack active={() => current().id} panels={mounted} />
              </SettingsNavContext.Provider>
            </div>
          </div>
        </div>
      </Dialog>
    </>
  )
}
