import { createResource, For, Show } from "solid-js"
import { Dialog } from "@synsci/ui/dialog"
import type { ProjectCitationResponse } from "@synsci/sdk/v2"
import type { ProjectRequest } from "@/utils/openscience-fetch"
import type { useSDK } from "@/context/sdk"

export function DialogPaperCitation(
  props: { id: string } & ({ sdk: ReturnType<typeof useSDK> } | { request: ProjectRequest }),
) {
  const [result] = createResource(
    () => props.id,
    async (id) => {
      if ("request" in props) {
        const result = await props.request("/project/current/papers/citations/" + encodeURIComponent(id))
        if (!result.ok) throw new Error("The citation is unavailable in this project.")
        return (await result.json()) as ProjectCitationResponse
      }
      const response = await props.sdk.client.project.citation({ citationID: id })
      if (!response.data) throw new Error("The citation is unavailable in this project.")
      return response.data
    },
  )
  const status = {
    observed: "The last source read matched this edition.",
    changed: "A later read found a different edition. The excerpt below comes from the cited edition.",
    unavailable: "The source text was unavailable at the last read. The cited excerpt is preserved below.",
    unknown: "The cited excerpt is preserved. Current source availability has not been verified.",
  }
  return (
    <Dialog title="Cited passage">
      <div class="flex flex-col gap-3 px-5 pb-5 text-14-regular text-text-base" style={{ "overflow-wrap": "anywhere" }}>
        <Show when={!result.loading} fallback={<p role="status">Opening citation…</p>}>
          <Show when={!result.error} fallback={<p role="alert">The citation is unavailable in this project.</p>}>
            <Show when={result()}>
              {(c) => (
                <>
                  <h3 class="text-16-medium text-text-strong">{c().paper.title}</h3>
                  <p>
                    {c().scope === "abstract"
                      ? "Abstract only"
                      : c().scope === "webpage"
                        ? "Web page text"
                        : "Page " + c().page}
                  </p>
                  <blockquote class="border-l-2 border-border-base pl-3 text-text-strong">{c().excerpt}</blockquote>
                  <p>
                    {status[c().status]}{" "}
                    <Show when={c().observedAt}>
                      {(at) => <time datetime={new Date(at()).toISOString()}>{new Date(at()).toLocaleString()}</time>}
                    </Show>
                  </p>
                  <details>
                    <summary>Source and edition</summary>
                    <p>
                      <Show when={/^https?:\/\//i.test(c().reference)} fallback={<span>{c().reference}</span>}>
                        <a class="underline" href={c().reference} target="_blank" rel="noopener noreferrer">
                          Open source record
                        </a>
                      </Show>
                    </p>
                    <p>{c().paper.identifiers.join(" · ")}</p>
                    <p>
                      Extracted text SHA-256 <code>{c().digest}</code>
                    </p>
                    <Show when={c().pdfSha256}>
                      {(hash) => (
                        <p>
                          PDF SHA-256 <code>{hash()}</code>
                        </p>
                      )}
                    </Show>
                    <p>Found through {c().paper.sources.join(", ")}</p>
                  </details>
                  <Show when={c().paper.notes.length}>
                    <section aria-label="Paper notes">
                      <h4>Paper notes</h4>
                      <ul>
                        <For each={c().paper.notes}>{(note) => <li>{note}</li>}</For>
                      </ul>
                    </section>
                  </Show>
                </>
              )}
            </Show>
          </Show>
        </Show>
      </div>
    </Dialog>
  )
}
