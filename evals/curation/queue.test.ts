import { test, expect } from "bun:test"
import { CurationQueue } from "./queue"

const first = {
  id: "sample-a",
  grant: "grant-a-v1",
  permission: "evaluation_reuse",
  request: "Compute the mean.",
  context: "Values are 2 and 4.",
  outcome: "The answer was 3.",
  concerns: [],
}

test("review includes the original outcome, scoped permission and duplicate candidates", () => {
  const queue = new CurationQueue(":memory:")
  try {
    expect(() => queue.add({ ...first, permission: "diagnostics" })).toThrow("evaluation_reuse")
    queue.add(first)
    queue.add({ ...first, id: "sample-b", grant: "grant-b-v1", outcome: "The run timed out." })
    queue.add({ ...first, id: "sample-c", request: "Different task." })
    const [a, b, c] = queue.list()
    expect(a).toMatchObject({
      permission: "evaluation_reuse",
      decision: "pending",
      duplicates: ["sample-b"],
      item: { outcome: first.outcome },
    })
    expect(queue.dataset().tasks).toBeEmpty()
    expect(() => queue.decide(a.id, a.revision!, "approved", "Reviewed", false)).toThrow("checking")
    queue.decide(a.id, a.revision!, "approved", "Reviewed allowed scope", true)
    queue.decide(b.id, b.revision!, "approved", "Allowed second run", true)
    queue.decide(c.id, c.revision!, "excluded", "Outcome unsupported", false)
    const old = queue.dataset()
    expect(old.tasks).toHaveLength(1)
    expect(old.tasks[0].observations.map((item) => item.outcome)).toEqual([first.outcome, "The run timed out."])
    expect(JSON.stringify(old)).not.toContain("grant-a")
    queue.withdraw(a.id, a.grant)
    expect(queue.list()[0]).toMatchObject({ decision: "withdrawn", item: null, revision: null })
    expect(queue.dataset().version).not.toEqual(old.version)
    expect(queue.dataset().tasks[0].observations.map((v) => v.source)).toEqual(["sample-b"])
    expect(() => queue.add(first)).toThrow("withdrawn")
    queue.add({ ...first, grant: "grant-a-v2" })
    expect(queue.list()[0].decision).toBe("pending")
    expect(queue.dataset().tasks[0].observations).toHaveLength(1)
  } finally {
    queue.close()
  }
})

test("updates reset approval and similar case-sensitive context stays distinct in exports", () => {
  const queue = new CurationQueue(":memory:")
  try {
    queue.add(first)
    const a = queue.list()[0]
    queue.decide(a.id, a.revision!, "approved", "Checked", true)
    queue.add({ ...first, concerns: ["Remove a personal identifier"] })
    expect(queue.dataset().tasks).toBeEmpty()
    const revised = queue.list()[0]
    expect(() => queue.decide(revised.id, revised.revision!, "approved", "Checked", true)).toThrow("Resolve")
    queue.add({ ...first, context: "Variable A." })
    expect(() => queue.decide(a.id, a.revision!, "approved", "Checked", true)).toThrow("changed")
    queue.add({ ...first, id: "sample-b", context: "Variable a." })
    for (const item of queue.list()) {
      expect(item.duplicates).toHaveLength(1)
      queue.decide(item.id, item.revision!, "approved", "Checked", true)
    }
    expect(queue.dataset().tasks).toHaveLength(2)
  } finally {
    queue.close()
  }
})
