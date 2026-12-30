import { expect, test } from "bun:test"
import z from "zod"
import { StudyTool } from "../../src/tool/study"
import { Tool } from "../../src/tool/tool"

test("nullable fields keep the anyOf form at every depth, and literal defaults stay as written", () => {
  const nullable = (type: string) => ({ anyOf: [{ type }, { type: "null" }] })
  const schema = Tool.schema(
    z.object({
      top: z.string().nullable(),
      nested: z.object({ value: z.string().nullable() }),
      list: z.array(z.number().nullable()),
      map: z.record(z.string(), z.boolean().nullable()),
      literal: z.object({ type: z.array(z.string()) }).default({ type: ["string", "null"] }),
    }),
  )
  expect(schema.properties).toMatchObject({
    top: nullable("string"),
    nested: { properties: { value: nullable("string") } },
    list: { items: nullable("number") },
    map: { additionalProperties: nullable("boolean") },
    literal: { default: { type: ["string", "null"] } },
  })
})

test("the study tool offers its target as anyOf, for providers that reject oneOf", async () => {
  const { parameters } = await StudyTool.init()
  const target = Tool.schema(parameters).properties?.target
  expect(target).toHaveProperty("anyOf")
  expect(target).not.toHaveProperty("oneOf")
})
