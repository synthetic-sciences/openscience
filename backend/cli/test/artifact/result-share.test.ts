import { expect, test } from "bun:test"
import { ArtifactStore } from "../../src/artifact/store"
import { ResultShare } from "../../src/artifact/result-share"
import { Server } from "../../src/server/server"
import { mountedFetch } from "../../src/web/base-path"

async function save(projectID: string, file: string, content: Blob) {
  return ArtifactStore.save({
    projectID,
    sessionID: "private-session",
    sourcePath: "private/" + file,
    filename: file,
    kind: "data",
    content,
    mimeType: content.type,
    captureQuality: "exact",
  })
}
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)
test("publish, reopen and revoke a single immutable version with only the reviewed fields and figures", async () => {
  const project = "test-shared-results"
  const result = await save(project, "answer.md", new Blob(["Original private answer and internal notes."]))
  const figure = await save(project, "diagnostics.png", new Blob([pixel], { type: "image/png" }))
  const input = {
    versionID: result.current.id,
    title: "Reading summary",
    answer: "The median is 4.",
    citations: ["https://example.org/paper"],
    methods: "Sorted readings",
    figures: [{ artifactID: figure.id, versionID: figure.current.id, caption: "Sorted readings" }],
  }
  const snapshot = await ResultShare.prepare(project, result.id, input)
  const preview = ResultShare.preview(snapshot)
  expect(preview.html).toContain("The median is 4.")
  expect(preview.html).toContain("data:image/png;base64,")
  expect(preview.html).not.toContain("private-session")
  await expect(
    ResultShare.publish(project, result.id, { ...input, answer: "new" }, preview.fingerprint, "http://localhost:4096"),
  ).rejects.toThrow("preview changed")
  const link = await ResultShare.publish(project, result.id, input, preview.fingerprint, "http://localhost:4096")
  const page = () => Server.App().request(link.url)
  const read = await page()
  expect(read.status).toBe(200)
  expect(read.headers.get("cache-control")).toContain("no-store")
  const html = await read.text()
  expect(html).toContain("Reading summary")
  expect(html).toContain("Sorted readings")
  expect(html).toContain("example.org/paper")
  expect(html).not.toContain("private")
  expect(html).not.toContain(result.current.sha256)
  expect(html).not.toContain("Original")
  expect(html).not.toContain(figure.current.filename)
  const url = link.url + "/figures/0"
  const image = await Server.App().request(url)
  expect(image.headers.get("content-type")).toBe("image/png")
  expect(await image.arrayBuffer()).toEqual(pixel.buffer.slice(pixel.byteOffset, pixel.byteOffset + pixel.byteLength))
  const mounted = mountedFetch(Server.App(), "/lab/app")
  const shared = await ResultShare.publish(
    project,
    result.id,
    input,
    preview.fingerprint,
    "http://localhost",
    "/lab/app",
  )
  const published = await mounted(new Request(shared.url))
  expect(new URL(shared.url).pathname).toStartWith("/lab/app/shared/results/")
  expect(await published.text()).toContain(`src="${new URL(shared.url).pathname}/figures/0"`)
  expect((await mounted(new Request(shared.url + "/figures/0"))).headers.get("content-type")).toBe("image/png")
  expect(await ResultShare.revoke(project, result.id, shared.id)).toBe(true)
  await save(project, "answer.md", new Blob(["Updated private answer."]))
  expect(await (await page()).text()).toEqual(html)
  expect(await ResultShare.list("other-project", result.id)).toEqual([])
  expect(await ResultShare.revoke("other-project", result.id, link.id)).toBe(false)
  expect(await ResultShare.revoke(project, result.id, link.id)).toBe(true)
  expect((await page()).status).toBe(404)
  expect((await Server.App().request(url)).status).toBe(404)
})

test("an unrelated figure, a private path or a credential cannot enter a publication", async () => {
  const result = await save("owner", "result.txt", new Blob(["content"]))
  const other = await save("other", "plot.png", new Blob([pixel], { type: "image/png" }))
  const base = {
    versionID: result.current.id,
    title: "Results",
    answer: "Done",
    citations: [],
    methods: "",
    figures: [],
  }
  await expect(
    ResultShare.prepare("owner", result.id, {
      ...base,
      figures: [{ artifactID: other.id, versionID: other.current.id, caption: "Foreign" }],
    }),
  ).rejects.toThrow("active PNG")
  await expect(
    ResultShare.prepare("owner", result.id, { ...base, answer: "Saved in /home/example/private/file.csv" }),
  ).rejects.toThrow("private paths")
  await expect(
    ResultShare.prepare("owner", result.id, { ...base, methods: "Authorization: Bearer example-fixture-1234567890" }),
  ).rejects.toThrow("credentials")
  const doc = ResultShare.preview(
    await ResultShare.prepare("owner", result.id, { ...base, answer: "<script> is source text" }),
  )
  expect(doc.html).toContain("&lt;script&gt;")
  expect(doc.html).not.toContain("<script>")
  const q = { ...base, answer: "Summary" }
  const share = await ResultShare.publish(
    "owner",
    result.id,
    q,
    (await ResultShare.prepare("owner", result.id, q)).fingerprint,
    "http://localhost",
  )
  await ArtifactStore.trash("owner", result.id)
  expect((await Server.App().request(share.url)).status).toBe(404)
})
