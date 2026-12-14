import { createEffect, onCleanup, onMount, useContext, type JSX } from "solid-js"
import { WritingMode } from "./file-chrome"

export function CodeEditor(props: {
  value: string
  language: string
  readOnly?: boolean
  wrap?: boolean
  onChange?: (value: string) => void
  onSave?: () => void
  label?: string
  location?: { line: number }
}): JSX.Element {
  const mode = useContext(WritingMode)
  const wrap = () => mode?.active() || props.wrap === true
  let host!: HTMLDivElement
  let editor:
    | {
        revealLine(line?: number): void
        setValue(value: string): void
        setLabel(label: string): void
        setReadOnly(value: boolean): void
        setWrap(value: boolean): void
        focus(): void
        destroy(): void
      }
    | undefined

  onMount(() => {
    let live = true
    void import("./code-editor-runtime").then(({ mountCodeEditor }) => {
      if (!live) return
      editor = mountCodeEditor({
        parent: host,
        label: props.label ?? "Code editor",
        value: props.value,
        language: props.language,
        readOnly: props.readOnly === true,
        wrap: wrap(),
        onChange: (value) => props.onChange?.(value),
        onSave: props.onSave,
      })
      if (mode?.active()) editor.focus()
      if (props.location) editor.revealLine(props.location.line)
    })
    onCleanup(() => {
      live = false
      editor?.destroy()
    })
  })

  createEffect(() => {
    const value = props.value
    editor?.setValue(value)
  })
  createEffect(() => {
    const readOnly = props.readOnly === true
    editor?.setReadOnly(readOnly)
  })
  createEffect(() => {
    editor?.setWrap(wrap())
  })
  createEffect(() => {
    if (!mode?.active() || !editor) return
    const frame = requestAnimationFrame(() => editor?.focus())
    onCleanup(() => cancelAnimationFrame(frame))
  })

  createEffect(() => {
    const label = props.label ?? "Code editor"
    editor?.setLabel(label)
  })
  createEffect(() => {
    const line = props.location?.line
    editor?.revealLine(line)
  })

  return (
    <div ref={host} class="atlas-code-editor" role="region" aria-label={`${props.label ?? "Code editor"} editor`} />
  )
}
