import z from "zod"

export const ProjectMemory = z
  .array(
    z.object({
      sessionID: z.string().startsWith("ses_"),
      messageID: z.string().startsWith("msg_"),
      role: z.enum(["user", "assistant"]),
      completed: z.number(),
      excerpt: z.string().max(500),
    }),
  )
  .max(3)
export type ProjectMemory = z.infer<typeof ProjectMemory>
