import { createEffect, onCleanup, onMount, type JSX } from "solid-js"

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
  let host!: HTMLDivElement
  let editor:
    | {
        revealLine(line?: number): void
        setValue(value: string): void
        setLabel(label: string): void
        setReadOnly(value: boolean): void
        setWrap(value: boolean): void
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
        wrap: props.wrap === true,
        onChange: (value) => props.onChange?.(value),
        onSave: props.onSave,
      })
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
    const wrap = props.wrap === true
    editor?.setWrap(wrap)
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
