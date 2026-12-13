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
type Waiter = { text: string; resolve: (frame: StreamFrame) => void; reject: (error: unknown) => void }

export type BlockStream = {
  /** Render `text`, reusing every block settled by an earlier update it extends. */
  update(text: string): Promise<StreamFrame>
}

export function createBlockStream(render: Render, split: Split): BlockStream {
  const state = {
    generation: 0,
    settledText: "",
    settled: [] as string[],
    running: undefined as Promise<void> | undefined,
    pending: [] as Waiter[],
  }

  async function compute(text: string): Promise<StreamFrame> {
    if (!text.startsWith(state.settledText)) {
      state.generation++
      state.settledText = ""
      state.settled = []
    }
    const tail = text.slice(state.settledText.length)
    // A split can fail (the parser chunk did not load, the lexer threw). The
    // tail rendered whole is still correct, only slower, so a failure must not
    // reach the caller and break the reply.
    const blocks = (await split(tail).catch(() => undefined)) ?? [tail]
    for (const block of blocks.slice(0, -1)) {
      state.settled.push(await render(block))
      state.settledText += block
    }
    const last = blocks.at(-1) ?? ""
    return { generation: state.generation, settled: state.settled.slice(), live: last ? await render(last) : "" }
  }

  // Updates arrive once per animation frame. While one is being rendered,
  // keep only the newest text: every caller still waiting gets its frame,
  // which is never older than the text it asked for.
  function drain() {
    if (state.running || state.pending.length === 0) return
    const batch = state.pending
    state.pending = []
    const text = batch[batch.length - 1].text
    state.running = compute(text).then(
      (frame) => batch.forEach((waiter) => waiter.resolve(frame)),
      (error) => batch.forEach((waiter) => waiter.reject(error)),
    )
    state.running.finally(() => {
      state.running = undefined
      drain()
    })
  }

  return {
    update(text: string): Promise<StreamFrame> {
      return new Promise((resolve, reject) => {
        state.pending.push({ text, resolve, reject })
        drain()
      })
    },
  }
}

export type StreamView = {
  apply(frame: StreamFrame): void
  /** Someone else rewrote the container: the next frame starts it over. */
  reset(): void
}

/**
 * The DOM side of a block stream, bound to one container. Settled blocks are
 * inserted once and never touched again; the block that just settled keeps the
 * live block's nodes, so an image, a selection or a copied state survives the
 * moment it completes. `prepare` turns block HTML into nodes; `morph` updates
 * one node in place.
 */
export function createStreamView(
  container: HTMLElement,
  prepare: (html: string) => ChildNode[],
  morph: (from: ChildNode, to: ChildNode) => void,
): StreamView {
  const applied = { generation: -1, settled: 0, live: [] as ChildNode[] }
  return {
    apply(frame: StreamFrame) {
      if (applied.generation !== frame.generation) {
        container.replaceChildren()
        applied.generation = frame.generation
        applied.settled = 0
        applied.live = []
      }
      for (const html of frame.settled.slice(applied.settled)) {
        morphNodes(container, applied.live, prepare(html), morph)
        applied.live = []
        applied.settled++
      }
      applied.live = morphNodes(container, applied.live, prepare(frame.live), morph)
    },
    reset() {
      applied.generation = -1
    },
  }
}

/** Replace `previous` (consecutive children at the end of `container`) with
 * `next`, updating nodes of the same kind in place. Returns the live nodes. */
function morphNodes(
  container: HTMLElement,
  previous: ChildNode[],
  next: ChildNode[],
  morph: (from: ChildNode, to: ChildNode) => void,
): ChildNode[] {
  const result = next.map((to, index) => morphNode(container, previous[index], to, morph))
  for (const extra of previous.slice(next.length)) extra.remove()
  return result
}

/** Bring `from` to `to` in place when they are the same kind of node, else
 * put `to` in its place (or at the end). Returns the node now shown. */
function morphNode(
  container: HTMLElement,
  from: ChildNode | undefined,
  to: ChildNode,
  morph: (from: ChildNode, to: ChildNode) => void,
): ChildNode {
  if (!from) {
    container.append(to)
    return to
  }
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) {
    from.replaceWith(to)
    return to
  }
  if (from.nodeType !== Node.TEXT_NODE) {
    morph(from, to)
    return from
  }
  if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue
  return from
}
