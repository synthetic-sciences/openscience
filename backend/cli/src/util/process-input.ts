import type { Writable } from "stream"

export namespace ProcessInput {
  /** Send a child its whole input. A child may exit without reading it, and an
   * unhandled `EPIPE` on its pipe would end this process too. The caller learns
   * how the child fared from its exit status and output. */
  export function send(stdin: Writable | null, data: string | Uint8Array) {
    stdin?.on("error", () => {}).end(data)
  }
}
