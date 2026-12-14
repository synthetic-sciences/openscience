import { For, Show } from "solid-js"
import type { Transfer } from "./bridge"
import "./BrowserDownloads.css"

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B"
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB"
  return (bytes / (1024 * 1024)).toFixed(1) + " MB"
}

function failure(error: Transfer["error"]) {
  if (error === "size") return "Larger than the 200 MB limit"
  if (error === "cancelled") return "Cancelled"
  if (error === "interrupted") return "Interrupted. Try downloading again."
  return "Couldn’t save the file. Check your Downloads folder."
}

export function BrowserDownloads(props: { items: Transfer[] }) {
  return (
    <section class="browser-downloads" aria-label="Downloads">
      <header>
        Downloads <span>In this chat · Until you quit</span>
      </header>
      <ul>
        <For each={props.items}>
          {(item) => (
            <li>
              <bdi>{item.name}</bdi>
              <Show when={item.status === "receiving"}>
                <span>
                  {size(item.received)}
                  {item.total ? " of " + size(item.total) : ""}
                </span>
                <progress
                  aria-label={item.name}
                  max={item.total}
                  value={item.total ? Math.min(item.received, item.total) : undefined}
                />
              </Show>
              <Show when={item.status === "saved"}>
                <span>Saved</span>
                <bdi class="browser-downloads__path">{item.path}</bdi>
              </Show>
              <Show when={item.status === "failed"}>
                <span>Failed</span>
                <span class="browser-downloads__failure">{failure(item.error)}</span>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </section>
  )
}
