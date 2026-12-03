import { beforeEach, expect, test } from "bun:test"
import { BROWSER, MOVING, createControl } from "../../../../frontend/desktop/src/visual/control.mjs"

let c: ReturnType<typeof createControl>
beforeEach(() => {
  c = createControl()
})

const ok = async () => "done"

function gate() {
  let release!: () => void
  const promise = new Promise<void>((r) => (release = r))
  return { promise, release }
}

test("MOVING lists the moving actions", () => {
  expect([...MOVING].sort()).toEqual(["act", "figure", "frames", "record"])
})

test("unknown sessions start with the agent in control and no tabs", () => {
  expect(c.state("x")).toEqual({ control: "agent", tabs: [] })
})

test("capture and inspect run while the person has control; act, frames, record and figure are refused", async () => {
  c.takeOver("s")
  for (const a of ["capture", "inspect"]) {
    expect(await c.run("s", a, {}, ok)).toEqual({ status: "ran", value: "done" })
  }
  for (const a of ["act", "frames", "record", "figure"]) {
    let called = false
    const r = await c.run("s", a, {}, async () => {
      called = true
    })
    expect(r).toEqual({ status: "refused" })
    expect(called).toBe(false)
  }
})

test("open of another file while the person has control is queued and handed out on hand-back", async () => {
  c.setFile("s", "a.html")
  c.takeOver("s")
  let called = false
  const r = await c.run("s", "open", { file: "b.html" }, async () => {
    called = true
  })
  expect(r.status).toBe("queued")
  expect(called).toBe(false)
  expect(c.handBack("s").queuedOpen).toEqual({ file: "b.html" })
  expect(c.handBack("s").queuedOpen).toBeUndefined()
  expect(c.state("s").control).toBe("agent")
})

test("a later queued open replaces an earlier one", async () => {
  c.setFile("s", "a.html")
  c.takeOver("s")
  await c.run("s", "open", { file: "b.html" }, ok)
  await c.run("s", "open", { file: "c.html" }, ok)
  expect(c.handBack("s").queuedOpen).toEqual({ file: "c.html" })
})

test("open of the file already shown runs while the person has control", async () => {
  c.setFile("s", "a.html")
  c.takeOver("s")
  expect(await c.run("s", "open", { file: "a.html" }, ok)).toEqual({ status: "ran", value: "done" })
})

test("commands for one conversation run one at a time in arrival order", async () => {
  const order: string[] = []
  const g = gate()
  let active = 0
  let max = 0
  const mk = (name: string, wait?: Promise<void>) => async () => {
    active++
    max = Math.max(max, active)
    order.push(`start ${name}`)
    if (wait) await wait
    order.push(`end ${name}`)
    active--
    return name
  }
  const p1 = c.run("s", "act", {}, mk("1", g.promise))
  const p2 = c.run("s", "capture", {}, mk("2"))
  const p3 = c.run("s", "act", {}, mk("3"))
  await Promise.resolve()
  g.release()
  const all = await Promise.all([p1, p2, p3])
  expect(all.map((r) => (r as any).value)).toEqual(["1", "2", "3"])
  expect(order).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"])
  expect(max).toBe(1)
})

test("take-over refuses every moving command still waiting in the queue, and none runs after hand-back", async () => {
  const g = gate()
  const ran: string[] = []
  let signal!: AbortSignal
  const p1 = c.run("s", "act", {}, async (s) => {
    signal = s
    ran.push("1")
    await new Promise((_, rej) => s.addEventListener("abort", () => rej(new Error("aborted"))))
  })
  const p2 = c.run("s", "act", {}, async () => void ran.push("2"))
  const p3 = c.run("s", "act", {}, async () => void ran.push("3"))
  await Promise.resolve()
  c.takeOver("s")
  expect(signal.aborted).toBe(true)
  expect(await p1).toEqual({ status: "refused" })
  expect(await p2).toEqual({ status: "refused" })
  expect(await p3).toEqual({ status: "refused" })
  c.handBack("s")
  await new Promise((r) => setTimeout(r, 10))
  expect(ran).toEqual(["1"])
  g.release()
})

test("take-over leaves an in-flight capture or inspect to finish", async () => {
  const g = gate()
  let signal!: AbortSignal
  const p = c.run("s", "capture", {}, async (s) => {
    signal = s
    await g.promise
    return 7
  })
  await Promise.resolve()
  c.takeOver("s")
  expect(signal.aborted).toBe(false)
  g.release()
  expect(await p).toEqual({ status: "ran", value: 7 })
})

test("take-over aborts an in-flight open", async () => {
  const p = c.run(
    "s",
    "open",
    { file: "a.html" },
    (s) => new Promise((_, rej) => s.addEventListener("abort", () => rej(new Error("x")))),
  )
  await Promise.resolve()
  c.takeOver("s")
  expect(await p).toEqual({ status: "refused" })
})

test("a task that throws rejects its caller and does not stall the queue", async () => {
  const p1 = c.run("s", "act", {}, async () => {
    throw new Error("boom")
  })
  const p2 = c.run("s", "act", {}, ok)
  await expect(p1).rejects.toThrow("boom")
  expect(await p2).toEqual({ status: "ran", value: "done" })
})

test("conversations do not block each other", async () => {
  const g = gate()
  const slow = c.run("a", "act", {}, async () => void (await g.promise))
  expect(await c.run("b", "act", {}, ok)).toEqual({ status: "ran", value: "done" })
  c.takeOver("a")
  g.release()
  await slow
  expect(c.state("b").control).toBe("agent")
})

test("setFile and closeTab track tabs and the shown file", () => {
  c.setFile("s", "a.html")
  c.setFile("s", "b.html")
  c.setFile("s", "a.html")
  expect(c.state("s")).toEqual({ control: "agent", file: "a.html", tabs: ["a.html", "b.html"] })
  c.closeTab("s", "a.html")
  expect(c.state("s")).toEqual({ control: "agent", file: "b.html", tabs: ["b.html"] })
  c.closeTab("s", "b.html")
  expect(c.state("s").file).toBeUndefined()
  expect(c.state("s").tabs).toEqual([])
})

test("closing a tab that is not shown keeps the shown file", () => {
  c.setFile("s", "a.html")
  c.setFile("s", "b.html")
  c.closeTab("s", "a.html")
  expect(c.state("s").file).toBe("b.html")
})

test("onChange fires on control, file and tab changes and can unsubscribe", () => {
  const seen: string[] = []
  const off = c.onChange((id: string) => seen.push(id))
  c.takeOver("s")
  c.handBack("s")
  c.setFile("s", "a.html")
  c.closeTab("s", "a.html")
  expect(seen).toEqual(["s", "s", "s", "s"])
  off()
  c.takeOver("s")
  expect(seen.length).toBe(4)
})

test("forget drops state and refuses pending entries", async () => {
  const g = gate()
  const p1 = c.run("s", "capture", {}, async () => void (await g.promise))
  const p2 = c.run("s", "capture", {}, ok)
  c.setFile("s", "a.html")
  c.forget("s")
  expect(await p2).toEqual({ status: "refused" })
  g.release()
  await p1
  expect(c.state("s")).toEqual({ control: "agent", tabs: [] })
})

test("a throwing listener does not lose the queued open or silence later listeners", async () => {
  c.setFile("s", "a.html")
  c.takeOver("s")
  await c.run("s", "open", { file: "b.html" }, ok)
  const seen: string[] = []
  c.onChange(() => {
    throw new Error("destroyed")
  })
  c.onChange((id: string) => seen.push(id))
  expect(c.handBack("s").queuedOpen).toEqual({ file: "b.html" })
  expect(seen).toEqual(["s"])
  expect(() => c.setFile("s", "c.html")).not.toThrow()
  expect(c.state("s").file).toBe("c.html")
})

test("forget aborts the in-flight task, resolves it refused, and emits once", async () => {
  let signal!: AbortSignal
  const p = c.run("s", "capture", {}, (s: AbortSignal) => {
    signal = s
    return new Promise((_, rej) => s.addEventListener("abort", () => rej(new Error("x"))))
  })
  await Promise.resolve()
  const seen: string[] = []
  c.onChange((id: string) => seen.push(id))
  c.forget("s")
  expect(signal.aborted).toBe(true)
  expect(await p).toEqual({ status: "refused" })
  expect(seen).toEqual(["s"])
})

const BROWSER_ACTIONS = [
  "browser_open",
  "browser_read",
  "browser_extract",
  "browser_act",
  "browser_capture",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_tabs",
  "browser_download",
  "browser_upload",
  "browser_confirm",
]

/** A task that runs until its signal aborts, then rejects. */
const untilAborted = (started: string[], name: string) => (s: AbortSignal) => {
  started.push(name)
  return new Promise((_, rej) => s.addEventListener("abort", () => rej(new Error("aborted"))))
}

test("BROWSER lists the browser actions the person's control stops; handover is not one", () => {
  expect([...BROWSER].sort()).toEqual([...BROWSER_ACTIONS].sort())
  expect(BROWSER.has("browser_handover")).toBe(false)
})

test("browser actions are refused under person control and aborted in flight on take-over", async () => {
  // Refused at the front of the queue while the person has control.
  c.takeOver("s")
  for (const action of BROWSER_ACTIONS) {
    let called = false
    const r = await c.run("s", action, { url: "https://example.com/" }, async () => {
      called = true
    })
    expect(r).toEqual({ status: "refused" })
    expect(called).toBe(false)
  }
  c.handBack("s")

  // In flight: aborted; waiting: refused, and none runs after a quick hand-back.
  for (const action of BROWSER_ACTIONS) {
    const started: string[] = []
    let signal!: AbortSignal
    const running = c.run("s", action, {}, (s) => {
      signal = s
      return untilAborted(started, "running")(s)
    })
    const waiting = c.run("s", action, {}, async () => void started.push("waiting"))
    await Promise.resolve()
    c.takeOver("s")
    expect(signal.aborted).toBe(true)
    expect(await running).toEqual({ status: "refused" })
    expect(await waiting).toEqual({ status: "refused" })
    c.handBack("s")
    await new Promise((r) => setTimeout(r, 5))
    expect(started).toEqual(["running"])
  }
})

test("browser_handover runs whoever has control", async () => {
  expect(await c.run("s", "browser_handover", { note: "Please sign in" }, ok)).toEqual({ status: "ran", value: "done" })
  const g = gate()
  let signal!: AbortSignal
  const handover = c.run("s", "browser_handover", {}, async (s) => {
    signal = s
    await g.promise
    return "handed back"
  })
  await Promise.resolve()
  // The handover is what lets the person take over: it is not aborted by it.
  c.takeOver("s")
  expect(signal.aborted).toBe(false)
  g.release()
  expect(await handover).toEqual({ status: "ran", value: "handed back" })
  expect(await c.run("s", "browser_handover", {}, ok)).toEqual({ status: "ran", value: "done" })
})

test("take-over in one conversation leaves the other's browser actions running", async () => {
  const g = gate()
  let signal!: AbortSignal
  const other = c.run("b", "browser_read", {}, async (s) => {
    signal = s
    await g.promise
    return "read"
  })
  const started: string[] = []
  const mine = c.run("a", "browser_act", {}, untilAborted(started, "a"))
  await Promise.resolve()
  c.takeOver("a")
  expect(await mine).toEqual({ status: "refused" })
  expect(signal.aborted).toBe(false)
  expect(c.state("b").control).toBe("agent")
  g.release()
  expect(await other).toEqual({ status: "ran", value: "read" })
  expect(await c.run("b", "browser_open", {}, ok)).toEqual({ status: "ran", value: "done" })
  expect(await c.run("a", "browser_open", {}, ok)).toEqual({ status: "refused" })
})
