import type { OpenScienceClient } from "@synsci/sdk/v2/client"

type RuntimePrompt = Parameters<OpenScienceClient["runtime"]["prompt"]>[0]

export type ComposerPromptInput = Omit<RuntimePrompt, "requestID" | "message" | "parts" | "messageID"> & {
  agent: string
  messageID: string
  parts: NonNullable<RuntimePrompt["parts"]>
}

/** Negotiate before sending: a failed POST may already have started the run. */
export async function submitComposerPrompt(
  client: OpenScienceClient,
  input: ComposerPromptInput,
  signal?: AbortSignal,
  onSubmit?: () => void,
  patience = 30_000,
): Promise<void> {
  signal?.throwIfAborted()
  if (input.agent !== "research") {
    onSubmit?.()
    await client.session.prompt(input, { throwOnError: true, signal })
    return
  }

  const capabilities = await client.runtime.capabilities(
    { directory: input.directory },
    { throwOnError: false, responseStyle: "fields", signal },
  )
  signal?.throwIfAborted()
  if (capabilities.response?.status === 404) {
    onSubmit?.()
    await client.session.prompt(input, { throwOnError: true, signal })
    return
  }
  if (capabilities.error !== undefined || !capabilities.response?.ok || !capabilities.data) {
    throw Object.assign(
      new Error("Could not check the server's runtime capabilities.", { cause: capabilities.error }),
      {
        status: capabilities.response?.status,
      },
    )
  }
  if (
    capabilities.data.protocolVersion !== "1.0" ||
    capabilities.data.idempotentPrompts !== true ||
    capabilities.data.richInputs !== true
  ) {
    throw new Error("This server does not support the Research composer runtime protocol. Update the connected server.")
  }

  onSubmit?.()
  // Without an answer, the server may already have the message. Sending the same
  // request again is safe: it starts the run once and returns that run each time.
  const deadline = Date.now() + patience
  while (true) {
    const { error, response } = await client.runtime
      .prompt({ ...input, requestID: input.messageID }, { throwOnError: false, responseStyle: "fields", signal })
      .catch((error: unknown) => ({ error, response: undefined }))
    if (response?.ok && error === undefined) return
    // The server refused it. An accepted send with an error had its answer cut, and
    // a gateway error can come from a proxy after the server took the message.
    const refused = response && !response.ok && ![502, 503, 504].includes(response.status)
    if (signal?.aborted || refused || Date.now() >= deadline) throw error
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}
