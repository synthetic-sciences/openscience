/**
 * Incremental rendering for a Markdown message that is still being written.
 *
 * Re-rendering the whole message on every update costs time in proportion to
 * its length (about 14 ms per update at 12k characters in Chromium), which is
 * what kept the reveal at 30 updates a second. Here every top-level block is
 * rendered once, when the block after it starts, and only the last block is
 * rendered again on each update. A block is settled only when a later block
 * that is not blank exists: a list followed by a blank line can still gain
 * items, a paragraph can still turn into a setext heading.
 *
 * When the message completes, the caller renders the full text once through
 * the normal path, so the final DOM is the canonical render.
 */

export type StreamFrame = {
  /** Changes when the text stopped extending what was rendered before. */
  generation: number
  /** HTML of every settled block, in order. Entries never change once added. */
  settled: readonly string[]
  /** HTML of the block still being written. */
  live: string
}

type Render = (markdown: string) => Promise<string>
type Split = (markdown: string) => Promise<string[] | undefined>

export function createBlockStream(render: Render, split: Split) {
  let generation = 0
  let settledText = ""
  let settled: string[] = []
  let running: Promise<void> | undefined
  let pending: { text: string; resolve: (frame: StreamFrame) => void; reject: (error: unknown) => void }[] = []

  async function compute(text: string): Promise<StreamFrame> {
    if (!text.startsWith(settledText)) {
      generation++
      settledText = ""
      settled = []
    }
    const tail = text.slice(settledText.length)
    const blocks = (await split(tail)) ?? [tail]
    for (const block of blocks.slice(0, -1)) {
      settled.push(await render(block))
      settledText += block
    }
    const last = blocks.at(-1) ?? ""
    return { generation, settled: settled.slice(), live: last ? await render(last) : "" }
  }

  // Updates arrive once per animation frame. While one is being rendered,
  // keep only the newest text: every caller still waiting gets its frame,
  // which is never older than the text it asked for.
  function drain() {
    if (running || pending.length === 0) return
    const batch = pending
    pending = []
    const text = batch[batch.length - 1].text
    running = compute(text).then(
      (frame) => batch.forEach((waiter) => waiter.resolve(frame)),
      (error) => batch.forEach((waiter) => waiter.reject(error)),
    )
    running.finally(() => {
      running = undefined
      drain()
    })
  }

  return {
    update(text: string): Promise<StreamFrame> {
      return new Promise((resolve, reject) => {
        pending.push({ text, resolve, reject })
        drain()
      })
    },
  }
}

export type AppliedStream = {
  generation: number
  settled: number
  live: ChildNode[]
}

export function emptyAppliedStream(): AppliedStream {
  return { generation: -1, settled: 0, live: [] }
}

/**
 * Bring `container` to `frame`. Settled blocks are inserted once and never
 * touched again; the block that just settled keeps the live block's nodes, so
 * an image, a selection or a copied state survives the moment it completes.
 * `prepare` turns block HTML into nodes; `morph` updates one node in place.
 */
export function applyStreamFrame(
  container: HTMLElement,
  frame: StreamFrame,
  applied: AppliedStream,
  prepare: (html: string) => ChildNode[],
  morph: (from: ChildNode, to: ChildNode) => void,
) {
  if (applied.generation !== frame.generation) {
    container.replaceChildren()
    applied.generation = frame.generation
    applied.settled = 0
    applied.live = []
  }
  while (applied.settled < frame.settled.length) {
    const html = frame.settled[applied.settled]
    if (applied.live.length > 0) {
      morphNodes(container, applied.live, prepare(html), morph)
      applied.live = []
    } else {
      container.append(...prepare(html))
    }
    applied.settled++
  }
  applied.live = morphNodes(container, applied.live, prepare(frame.live), morph)
}

/** Replace `previous` (consecutive children at the end of `container`) with
 * `next`, updating nodes of the same kind in place. Returns the live nodes. */
function morphNodes(
  container: HTMLElement,
  previous: ChildNode[],
  next: ChildNode[],
  morph: (from: ChildNode, to: ChildNode) => void,
): ChildNode[] {
  const result: ChildNode[] = []
  for (let index = 0; index < next.length; index++) {
    const from = previous[index]
    const to = next[index]
    if (from && from.nodeType === to.nodeType && from.nodeName === to.nodeName) {
      if (from.nodeType === Node.TEXT_NODE) {
        if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue
      } else morph(from, to)
      result.push(from)
      continue
    }
    if (from) from.replaceWith(to)
    else container.append(to)
    result.push(to)
  }
  for (const extra of previous.slice(next.length)) extra.remove()
  return result
}
