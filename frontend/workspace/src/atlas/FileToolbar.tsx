import { createMemo, For, Show, useContext, type JSX } from "solid-js"
import { FileIcon } from "@synsci/ui/file-icon"
import { IconArchive, IconCollapse, IconEdit, IconCopy, IconDownload, IconX } from "@/atlas/shared/Icon"
import { useFileChrome, WritingMode } from "./file-chrome"
import { artifactControl, toolbarControls, type FileDescription } from "./file-viewer"

export interface FileToolbarProps {
  name: string
  location?: string
  description: FileDescription
  source: boolean
  sourceLabel?: string
  paper?: boolean
  onPaper?: () => void
  dirty: boolean
  saving: boolean
  saveDisabled?: boolean
  writable?: boolean
  disabled?: boolean
  artifact?: boolean
  archiving?: boolean
  onPreview: () => void
  onSource: () => void
  onDiscard: () => void
  onSave: () => void
  onArtifact?: () => void
  onCopy: () => void
  onDownload: () => void
  onClose?: () => void
}

export function FileToolbar(props: FileToolbarProps): JSX.Element {
  const chrome = useFileChrome()
  const mode = useContext(WritingMode)
  const writing = () => mode?.active() ?? false
  const prose = () =>
    props.description.source &&
    props.writable !== false &&
    /\.(?:md|mdx|markdown|qmd|rmd|txt|tex|latex|rst|org)$/i.test(props.name)
  const controls = createMemo(() =>
    toolbarControls({
      description: props.description,
      source: props.source,
      dirty: props.dirty,
      saving: props.saving,
    }),
  )
  const views = createMemo(() => controls().filter((control) => control.id === "preview" || control.id === "source"))
  const artifact = createMemo(() =>
    artifactControl({ session: props.artifact === true, busy: props.archiving === true, dirty: props.dirty }),
  )
  const changes = createMemo(() =>
    props.writable === false ? [] : controls().filter((control) => control.id === "discard" || control.id === "save"),
  )
  const action = (id: ReturnType<typeof toolbarControls>[number]["id"]) => {
    if (id === "preview") return props.onPreview()
    if (id === "source") return props.onSource()
    if (id === "discard") return props.onDiscard()
    if (id === "save") return props.onSave()
    if (id === "copy") return props.onCopy()
    return props.onDownload()
  }

  // One line: the file, then the viewer's own controls, then the actions.
  // The kind and location ride beside the name in faint text rather than on
  // a second line, so the header costs the reader one row, not two.
  return (
    <header class="atlas-file-toolbar" data-slot="file-toolbar">
      <div class="atlas-file-identity">
        <span class="atlas-file-kind-icon" aria-hidden="true">
          <FileIcon node={{ path: props.name, type: "file" }} class="atlas-file-type-glyph" />
        </span>
        <div class="atlas-file-name" title={props.location ? `${props.name} · ${props.location}` : props.name}>
          {props.name}
        </div>
        <div class="atlas-file-meta">
          <span class="atlas-file-type">{props.description.label}</span>
          <Show when={props.location}>
            <span class="atlas-file-meta-separator" aria-hidden="true">
              ·
            </span>
            <span class="atlas-file-location" title={props.location}>
              {props.location}
            </span>
          </Show>
        </div>
      </div>

      <div
        class="atlas-file-viewer-controls"
        data-slot="file-viewer-controls"
        ref={(element) => chrome?.setSlot(element)}
      />

      <div class="atlas-file-controls">
        <Show when={!writing() && views().length > 0}>
          <div class="atlas-file-modes" role="tablist" aria-label="File view">
            <For each={views()}>
              {(control) => {
                const label = () => (control.id === "source" ? (props.sourceLabel ?? control.label) : control.label)
                return (
                  <button
                    type="button"
                    role="tab"
                    aria-label={label()}
                    aria-selected={!props.paper && control.active === true}
                    class="atlas-file-mode"
                    classList={{ "is-active": !props.paper && control.active === true }}
                    disabled={props.disabled}
                    onClick={() => action(control.id)}
                  >
                    {label()}
                  </button>
                )
              }}
            </For>
            <Show when={props.paper !== undefined}>
              <button
                type="button"
                role="tab"
                class="atlas-file-mode"
                aria-selected={props.paper === true}
                classList={{ "is-active": props.paper === true }}
                disabled={props.disabled}
                onClick={props.onPaper}
              >
                Paper
              </button>
            </Show>
          </div>
        </Show>

        <Show when={changes().length > 0}>
          <div class="atlas-file-changes">
            <For each={changes()}>
              {(control) => (
                <button
                  type="button"
                  class="atlas-file-button"
                  classList={{ "is-primary": control.id === "save" }}
                  aria-label={control.id === "save" ? "Save changes" : "Discard changes"}
                  disabled={props.disabled || control.disabled || (control.id === "save" && props.saveDisabled)}
                  onClick={() => action(control.id)}
                >
                  {control.label}
                </button>
              )}
            </For>
          </div>
        </Show>

        <Show when={mode && (prose() || writing())}>
          <button
            type="button"
            class="atlas-file-action atlas-writing-toggle"
            aria-label={writing() ? "Exit writing mode" : "Writing mode"}
            aria-pressed={writing()}
            data-modal-initial-focus={writing() ? true : undefined}
            title={writing() ? "Exit writing mode (Escape)" : "Writing mode"}
            disabled={!writing() && props.disabled}
            onClick={() => {
              if (!writing()) props.onSource()
              mode?.toggle()
            }}
          >
            <Show when={writing()} fallback={<IconEdit size={15} />}>
              <IconCollapse size={15} />
              <span>Exit writing mode</span>
            </Show>
          </button>
        </Show>
        <Show when={!writing() && artifact()}>
          {(control) => (
            <button
              type="button"
              class="atlas-file-action"
              aria-label={control().label}
              title={control().label}
              disabled={props.disabled || control().disabled}
              onClick={() => props.onArtifact?.()}
            >
              <IconArchive size={14} strokeWidth={1.5} />
              <span>{control().label}</span>
            </button>
          )}
        </Show>
        <Show when={!writing() && controls().some((control) => control.id === "copy")}>
          <button
            type="button"
            class="atlas-file-action"
            aria-label="Copy contents"
            title="Copy contents"
            disabled={props.disabled}
            onClick={props.onCopy}
          >
            <IconCopy size={14} strokeWidth={1.5} />
            <span>Copy</span>
          </button>
        </Show>
        <Show when={!writing() && controls().some((control) => control.id === "download")}>
          <button
            type="button"
            class="atlas-file-action"
            aria-label="Download file"
            title="Download file"
            disabled={props.disabled}
            onClick={props.onDownload}
          >
            <IconDownload size={14} strokeWidth={1.5} />
            <span>Download</span>
          </button>
        </Show>
      </div>
      <Show when={props.onClose}>
        <button
          type="button"
          class="atlas-file-close"
          aria-label="Close file"
          title="Close file"
          onClick={() => props.onClose?.()}
        >
          <IconX size={16} strokeWidth={1.5} />
        </button>
      </Show>
    </header>
  )
}
