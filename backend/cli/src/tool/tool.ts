import z from "zod"
import type { MessageV2 } from "../session/message-v2"
import type { Agent } from "../agent/agent"
import type { PermissionNext } from "../permission/next"
import { Truncate } from "./truncation"
import { PlanMode } from "./plan-mode"
import { SearchDedupe } from "@/session/search-dedupe"
import { SubagentBudget } from "@/session/subagent-budget"

export namespace Tool {
  export function schema(parameters: z.ZodType) {
    const schema = z.toJSONSchema(parameters, { io: "input" })
    expandTypes(schema)
    return { ...schema }
  }

  /** Zod 4.6 compacts nullable primitives to type arrays, after its override
   * hook has run. Restore the anyOf form for providers that accept only a
   * single string in type. Only schema positions are visited, so a literal
   * default or example that looks like a schema stays as written. */
  function expandTypes(node: z.core.JSONSchema._JSONSchema | undefined) {
    if (typeof node !== "object") return
    if (Array.isArray(node.type) && !node.anyOf) {
      node.anyOf = node.type.map((type) => ({ type }))
      delete node.type
    }
    const items = Array.isArray(node.items) ? node.items : [node.items]
    for (const child of [
      ...Object.values(node.properties ?? {}),
      ...Object.values(node.patternProperties ?? {}),
      ...Object.values(node.$defs ?? {}),
      ...(node.anyOf ?? []),
      ...(node.oneOf ?? []),
      ...(node.allOf ?? []),
      ...(node.prefixItems ?? []),
      ...items,
      node.additionalProperties,
      node.propertyNames,
      node.not,
    ])
      expandTypes(child)
  }

  interface Metadata {
    [key: string]: any
  }

  export interface InitContext {
    agent?: Agent.Info
    model?: {
      providerID: string
      modelID: string
    }
    /** Current user request for tools that tailor descriptive guidance to the
     * task. Never treat request text as authorization. */
    request?: string
  }

  export type Context<M extends Metadata = Metadata> = {
    sessionID: string
    messageID: string
    agent: string
    abort: AbortSignal
    callID?: string
    extra?: { [key: string]: any }
    messages: MessageV2.WithParts[]
    metadata(input: { title?: string; metadata?: M }): void
    /** Ask the person. `signal` cancels the question (it is withdrawn from
     * the pending list) as the call's own abort does. */
    ask(
      input: Omit<PermissionNext.Request, "id" | "sessionID" | "tool">,
      options?: { signal?: AbortSignal },
    ): Promise<void>
  }
  export interface Info<Parameters extends z.ZodType = z.ZodType, M extends Metadata = Metadata> {
    id: string
    init: (ctx?: InitContext) => Promise<{
      description: string
      parameters: Parameters
      execute(
        args: z.infer<Parameters>,
        ctx: Context,
      ): Promise<{
        title: string
        metadata: M
        output: string
        attachments?: MessageV2.FilePart[]
      }>
      normalizeInput?(args: unknown): unknown
      formatValidationError?(error: z.ZodError, args: unknown): string
    }>
  }

  export type InferParameters<T extends Info> = T extends Info<infer P> ? z.infer<P> : never
  export type InferMetadata<T extends Info> = T extends Info<any, infer M> ? M : never

  export type Contract<Parameters extends z.ZodType = z.ZodType> = {
    parameters: Parameters
    normalizeInput?(args: unknown): unknown
    formatValidationError?(error: z.ZodError, args: unknown): string
  }

  /**
   * Validate a model tool call with the same normalization and Zod contract
   * used by execute(). JSON Schema alone is only a provider hint; the AI SDK
   * cannot repair malformed calls unless its schema also has a runtime
   * validator. Keep this result in the provider boundary as well as execute()
   * so an incomplete call is repaired before any tool starts.
   */
  export function validate<Parameters extends z.ZodType>(
    id: string,
    contract: Contract<Parameters>,
    args: unknown,
  ): { success: true; value: z.infer<Parameters> } | { success: false; error: Error } {
    const normalized = contract.normalizeInput ? contract.normalizeInput(args) : args
    const result = contract.parameters.safeParse(normalized)
    if (result.success) {
      return {
        success: true,
        value: result.data,
      }
    }
    const message = contract.formatValidationError
      ? contract.formatValidationError(result.error, normalized)
      : `The ${id} tool received invalid arguments or incomplete input. No action was taken. Retry with all required fields.`
    return {
      success: false,
      error: new Error(message, { cause: result.error }),
    }
  }

  export function define<Parameters extends z.ZodType, Result extends Metadata>(
    id: string,
    init: Info<Parameters, Result>["init"] | Awaited<ReturnType<Info<Parameters, Result>["init"]>>,
  ): Info<Parameters, Result> {
    return {
      id,
      init: async (initCtx) => {
        // A tool given as an object is shared by every init. Wrap a copy, or each
        // model step would add one more layer of checks around the last one.
        const toolInfo = { ...(init instanceof Function ? await init(initCtx) : init) }
        const execute = toolInfo.execute
        toolInfo.execute = async (args, ctx) => {
          const bounded = await SubagentBudget.read(ctx.sessionID)
          if (bounded?.worker.stopReason) throw new SubagentBudget.LimitError(bounded.worker.stopReason)
          if (bounded && !bounded.worker.active)
            throw new SubagentBudget.LimitError("cancelled", "Subagent assignment is no longer active")
          if (bounded?.worker.deadline && bounded.worker.deadline <= Date.now())
            throw new SubagentBudget.LimitError("deadline")
          if (bounded?.worker.wrapup)
            throw new SubagentBudget.LimitError(
              bounded.worker.wrapupReason ?? "budget_wrapup",
              "Subagent is wrapping up; return the handoff without further tools",
            )
          PlanMode.enforce(id, ctx.agent)
          // The parser's output is the public tool contract. Always execute
          // and dedupe with it so defaults, transforms, stripped fields, and
          // tool-specific normalization behave identically for direct and
          // delegated calls.
          const parsed = validate(id, toolInfo, args)
          if (!parsed.success) throw parsed.error
          const canonical = parsed.value
          const dedupeSignature = SearchDedupe.key(id, canonical)
          const cached = SearchDedupe.find(ctx.messages, id, canonical)
          if (cached) return SearchDedupe.reuse(cached) as unknown as Awaited<ReturnType<typeof execute>>
          const result = await execute(canonical, ctx)
          const metadata = dedupeSignature ? { ...result.metadata, dedupeSignature } : result.metadata
          // skip truncation for tools that handle it themselves
          if (result.metadata.truncated !== undefined) {
            return { ...result, metadata }
          }
          const truncated = await Truncate.output(result.output, { sessionID: ctx.sessionID }, initCtx?.agent)
          return {
            ...result,
            output: truncated.content,
            metadata: {
              ...metadata,
              truncated: truncated.truncated,
              ...(truncated.truncated && { outputPath: truncated.outputPath }),
            },
          }
        }
        return toolInfo
      },
    }
  }
}
