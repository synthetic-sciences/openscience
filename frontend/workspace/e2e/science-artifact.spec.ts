import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import type { Locator, Page } from "@playwright/test"
import type { ReasoningPart } from "@synsci/sdk/v2"
import { test, expect } from "./fixtures"
import { createSdk, openSettings } from "./utils"

test.skip(
  process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1",
  "requires the deterministic model supplied by test:e2e:local (or the E2E CI harness)",
)

const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII="

const ONE_PAGE_PDF = readFileSync(
  new URL(
    "../../../backend/cli/skills/core/ml-paper-writing/assets/templates/icml2026/icml_numpapers.pdf",
    import.meta.url,
  ),
).toString("base64")

const INLINE_PDB = [
  "HEADER    E2E ALANINE",
  "ATOM      1  N   ALA A   1      11.104  13.207   9.503  1.00 20.00           N",
  "ATOM      2  CA  ALA A   1      12.560  13.347   9.310  1.00 20.00           C",
  "ATOM      3  C   ALA A   1      13.090  12.063   8.667  1.00 20.00           C",
  "ATOM      4  O   ALA A   1      12.411  11.037   8.747  1.00 20.00           O",
  "TER",
  "END",
].join("\n")

const INLINE_SDF = [
  "methane",
  "  OpenScience 3D",
  "",
  "  5  4  0  0  0  0  0  0  0  0999 V2000",
  "    0.0000    0.0000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
  "    0.6291    0.6291    0.6291 H   0  0  0  0  0  0  0  0  0  0  0  0",
  "   -0.6291   -0.6291    0.6291 H   0  0  0  0  0  0  0  0  0  0  0  0",
  "   -0.6291    0.6291   -0.6291 H   0  0  0  0  0  0  0  0  0  0  0  0",
  "    0.6291   -0.6291   -0.6291 H   0  0  0  0  0  0  0  0  0  0  0  0",
  "  1  2  1  0  0  0  0",
  "  1  3  1  0  0  0  0",
  "  1  4  1  0  0  0  0",
  "  1  5  1  0  0  0  0",
  "M  END",
  "$$$$",
].join("\n")

type Sdk = ReturnType<typeof createSdk>

interface ArtifactFixture {
  kind: string
  data: unknown
  tool?: string
  title?: string
  input?: Record<string, unknown>
}

interface BrowserFixture {
  page: Page
  sdk: Sdk
  gotoSession: (sessionID?: string) => Promise<void>
}

const backend = fileURLToPath(new URL("../../../backend/cli", import.meta.url))
const seed = fileURLToPath(new URL("../../../backend/cli/script/seed-e2e.ts", import.meta.url))
const execute = promisify(execFile)

async function seedArtifactPart(input: ArtifactFixture & { sessionID: string; messageID: string }) {
  const runtime = process.env.OPENSCIENCE_E2E_RUNTIME
  if (!runtime) throw new Error("The isolated E2E runtime path is unavailable")
  const result = await execute(runtime, [seed], {
    cwd: backend,
    env: {
      ...process.env,
      OPENSCIENCE_E2E_ARTIFACT: JSON.stringify(input),
    },
    maxBuffer: 1_000_000,
  })
  return parsePart(JSON.parse(result.stdout)).partID
}

function parsePart(value: unknown) {
  if (!value || typeof value !== "object" || !("partID" in value) || typeof value.partID !== "string") {
    throw new Error("Artifact seed helper did not return a part id")
  }
  return { partID: value.partID }
}

async function seedArtifact(sdk: Sdk, fixture: ArtifactFixture) {
  const created = await sdk.session
    .create({ title: `science artifact ${fixture.kind} ${Date.now()}` })
    .then((result) => result.data)
  if (!created?.id) throw new Error("Session create did not return an id")
  const sessionID = created.id

  const reply = await sdk.session
    .prompt({
      sessionID,
      model: { providerID: "e2e", modelID: "echo" },
      parts: [{ type: "text", text: `seed ${fixture.kind} artifact` }],
    })
    .then((result) => result.data)

  if (!reply?.info.id || !reply.parts.some((part) => part.type === "text")) {
    throw new Error("Deterministic model did not return an assistant text part")
  }

  // SessionTurn is anchored by the user message but discovers steps and
  // promoted results only from its assistant children. Keep the synthetic
  // tool on this assistant reply; replacing the user part hides the fixture.

  // The public part-edit route deliberately cannot mint parts or change a
  // part's type. Seed this trusted fixture through the same internal session
  // writer used by the runtime, leaving the transcript-integrity guard intact.
  const partID = await seedArtifactPart({
    sessionID,
    messageID: reply.info.id,
    ...fixture,
  })

  const stored = await sdk.session.messages({ sessionID, limit: 50 }).then((result) => result.data ?? [])
  const storedPart = stored.flatMap((message) => message.parts).find((part) => part.id === partID)
  expect(storedPart?.type).toBe("tool")
  if (storedPart?.type !== "tool") throw new Error("Updated tool part was not persisted")
  expect(storedPart.tool).toBe(fixture.tool ?? "__artifact__")
  expect(storedPart.state.status).toBe("completed")
  if (storedPart.state.status !== "completed") throw new Error("Updated tool part did not complete")
  expect(storedPart.state.metadata).toMatchObject({ artifact: { kind: fixture.kind } })

  return sessionID
}

async function withArtifact(
  browser: BrowserFixture,
  fixture: ArtifactFixture,
  verify: (artifact: Locator) => Promise<void>,
  locate: (page: Page) => Locator = (page) =>
    page.locator(`[data-component="science-artifact"][data-kind="${fixture.kind}"]`),
) {
  const sessionID = await seedArtifact(browser.sdk, fixture)
  try {
    await browser.gotoSession(sessionID)
    await expect(browser.page).toHaveURL(new RegExp(`/session/${sessionID}$`))

    const artifact = locate(browser.page)
    const metadata = browser.page
      .locator('details[data-slot="session-turn-metadata"]')
      .filter({ has: artifact })
      .first()
    if ((await metadata.count()) > 0 && (await metadata.getAttribute("open")) === null) {
      await metadata.locator("summary").click()
    }
    await expect(artifact).toBeVisible()
    await verify(artifact)
  } finally {
    await browser.sdk.session.delete({ sessionID }).catch(() => undefined)
  }
}

test("classic per-turn disclosure preserves full reasoning and results despite legacy global preferences", async ({
  page,
  sdk,
  gotoSession,
}) => {
  const sessionID = await seedArtifact(sdk, {
    kind: "sequence",
    data: { id: "literal-trace-dna", sequence: "ACGTACGT", type: "dna", perRow: 8 },
  })
  try {
    const messages = await sdk.session.messages({ sessionID, limit: 50 }).then((result) => result.data ?? [])
    const userID = messages.find((message) => message.info.role === "user")?.info.id
    if (!userID) throw new Error("Seeded artifact has no user message")
    const assistant = messages.find((message) => message.info.role === "assistant")
    if (!assistant) throw new Error("Seeded artifact has no assistant message")
    // Expected prose is independent of the production display normalizer: a
    // regression that shortens either passage must still fail this test.
    const prose = [
      "The recorded control and treatment observations need the same evaluation conditions. I will retain the measured values, the failed observations, and the uncertainty instead of replacing the source with a shorter description. This whole passage should remain readable before the sequence result, including this final sentence.",
      "The second passage belongs after the first one. The saved sequence is a separate tool result, not a replacement for either passage. A reader should be able to inspect both explanations and the actual sequence without changing an activity mode; hiding reasoning must leave the sequence accessible.",
    ]
    const passages = [
      `**Comparing the assay controls**\n\n${prose[0].replace("same evaluation conditions", "**same evaluation conditions**")}`,
      `**Checking the transfer condition**\n\n${prose[1]}`,
    ]
    const reasoning = (id: string, text: string): ReasoningPart => ({
      id,
      type: "reasoning",
      sessionID,
      messageID: assistant.info.id,
      text,
      time: { start: 1_000, end: 2_000 },
    })
    // This route changes only the isolated session's fixture response; the
    // real fake-model turn and its persisted artifact still supply the rest.
    await page.route(new RegExp(`/session/${sessionID}/message(?:\\?|$)`), async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          messages.map((message) =>
            message.info.id === assistant.info.id
              ? {
                  ...message,
                  parts: [
                    reasoning("prt_00000_readable", passages[0]),
                    reasoning("prt_00000_redacted", "[REDACTED]"),
                    reasoning("prt_00001_readable", passages[1]),
                    reasoning("prt_00001_redacted", "[REDACTED]\n[REDACTED]"),
                    ...message.parts,
                  ],
                }
              : message,
          ),
        ),
      })
    })
    await page.addInitScript((id) => {
      localStorage.setItem("openscience:activity-view:v1", "compact")
      if (localStorage.getItem("openscience-trace-expansion-v1") === null) {
        localStorage.setItem("openscience-trace-expansion-v1", JSON.stringify({ [id]: false }))
      }
      // Old global hiding must not override an explicitly expanded classic turn.
      localStorage.setItem("settings.v3", JSON.stringify({ general: { showReasoning: false } }))
    }, userID)
    await gotoSession(sessionID)
    const artifact = page.locator('[data-component="science-artifact"][data-kind="sequence"]')
    // Private continuations render nothing of their own: only the two
    // readable passages become reasoning parts, and no placeholder sentence.
    const reasoningRows = page.locator('[data-component="reasoning-part"]')
    const unavailable = page.locator('[data-slot="reasoning-unavailable"]')
    const readableRows = reasoningRows.filter({ hasNot: unavailable })
    const toggle = page.locator('[data-slot="session-turn-collapsible-trigger-content"]')
    await expect(page.getByRole("group", { name: "Activity view", exact: true })).toHaveCount(0)
    await expect(page.locator('[data-slot="session-turn-reasoning-toggle"]')).toHaveCount(0)
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(reasoningRows).toHaveCount(0)
    await expect(artifact).toBeVisible()
    await toggle.click()
    await expect(reasoningRows).toHaveCount(2)
    await expect(readableRows).toHaveCount(2)
    await expect(unavailable).toHaveCount(0)
    await expect(page.getByText("isn’t available for this step")).toHaveCount(0)
    await expect(reasoningRows.locator("button")).toHaveCount(0)
    await expect(readableRows.locator('[data-slot="reasoning-part-body"]')).toHaveText(prose)
    await expect(reasoningRows.locator("strong")).toHaveText("same evaluation conditions")
    await expect(toggle).toHaveAttribute("aria-label", "Hide reasoning and activity")
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(artifact).toBeVisible()
    await expect(artifact.locator('[data-slot="sequence-residues"]')).toHaveText("ACGTACGT")
    await page.reload()
    await expect(reasoningRows).toHaveCount(2)
    await expect(readableRows).toHaveCount(2)
    await expect(unavailable).toHaveCount(0)
    await expect(readableRows.locator('[data-slot="reasoning-part-body"]')).toHaveText(prose)
    await expect(page.locator('[data-component="reasoning-part"], [data-component="science-artifact"]')).toHaveCount(3)
    expect(
      await page
        .locator('[data-component="reasoning-part"], [data-component="science-artifact"]')
        .evaluateAll((rows) =>
          rows.map((row) =>
            row.querySelector('[data-slot="reasoning-unavailable"]')
              ? "reasoning-unavailable"
              : row.getAttribute("data-component"),
          ),
        ),
    ).toEqual(["reasoning-part", "reasoning-part", "science-artifact"])
    await expect(artifact).toBeVisible()
    await expect(artifact.locator('[data-slot="sequence-residues"]')).toHaveText("ACGTACGT")

    await toggle.click()
    await expect(reasoningRows).toHaveCount(0)
    await expect(toggle).toHaveAttribute("aria-label", "Show reasoning and activity")
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(artifact).toBeVisible()
    await expect(artifact.locator('[data-slot="sequence-residues"]')).toHaveText("ACGTACGT")
    await page.reload()
    await expect(toggle).toHaveAttribute("aria-label", "Show reasoning and activity")
    await expect(reasoningRows).toHaveCount(0)
    await expect(artifact).toBeVisible()

    const dialog = await openSettings(page)
    await dialog.getByRole("button", { name: "General", exact: true }).click()
    await expect(dialog.getByRole("switch", { name: "Show reasoning", exact: true })).toHaveCount(0)
    await dialog.getByRole("button", { name: "Close", exact: true }).click()
    await expect(reasoningRows).toHaveCount(0)
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await toggle.click()
    await expect(readableRows.locator('[data-slot="reasoning-part-body"]')).toHaveText(prose)
    await expect(unavailable).toHaveCount(0)
    await expect(toggle).toHaveAttribute("aria-label", "Hide reasoning and activity")
    await page.reload()
    await expect(readableRows.locator('[data-slot="reasoning-part-body"]')).toHaveText(prose)
    await expect(unavailable).toHaveCount(0)
    await expect(artifact).toBeVisible()
    await expect(artifact.locator('[data-slot="sequence-residues"]')).toHaveText("ACGTACGT")
    // A finished thought is folded behind its "Thought" row; open it to read.
    const thought = page.locator('[data-component="trace-group"][data-kind="thought"]').first()
    await expect(thought.locator('[data-slot="collapsible-content"]')).toHaveAttribute("data-closed", "")
    await thought.locator('[data-slot="collapsible-trigger"]').click()
    await expect(reasoningRows.first()).toBeVisible()
    await reasoningRows.first().scrollIntoViewIfNeeded()
    await page.screenshot({ path: test.info().outputPath("reasoning-controls.png") })
  } finally {
    await sdk.session.delete({ sessionID }).catch(() => undefined)
  }
})

test("notebook artifact metadata renders through the canonical kernel tool", async ({ page, sdk, gotoSession }) => {
  await withArtifact(
    { page, sdk, gotoSession },
    {
      kind: "image",
      data: { images: [ONE_PIXEL_PNG] },
      tool: "notebook",
      title: "Notebook output",
      input: { code: "display(result)", kernel: "python" },
    },
    async (tool) => {
      await expect(tool).toContainText("Python")
      await tool.locator('[data-slot="collapsible-trigger"]').click()
      const kernel = tool.locator('[data-component="kernel-tool"]')
      await expect(kernel).toBeVisible()
      const image = kernel.getByRole("img", { name: "Python execution result", exact: true })
      await expect(image).toBeVisible()
      await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(1)
    },
    (current) => current.locator('[data-component="tool-part-wrapper"]').filter({ hasText: "Python" }),
  )
})

test("renders an inline 2D chemical structure without network access", async ({ page, sdk, gotoSession }) => {
  const workerResponse =
    process.env.OPENSCIENCE_E2E_PACKAGED === "1"
      ? page.waitForResponse((response) => /\/assets\/rdkit\.worker-[^/]+\.js$/.test(new URL(response.url()).pathname))
      : undefined

  await withArtifact(
    { page, sdk, gotoSession },
    { kind: "chem-2d", data: { smiles: "CC(=O)Oc1ccccc1C(=O)O", width: 360, height: 220 } },
    async (artifact) => {
      const molecule = artifact.locator('[data-component="chem-2d"]')
      await expect
        .poll(
          async () => ({
            svg: await molecule.locator("svg").count(),
            error: await molecule
              .getByText(/Could not render molecule/)
              .allTextContents()
              .then((matches) => matches.join("\n")),
          }),
          { timeout: 35_000 },
        )
        .toEqual({ svg: 1, error: "" })
    },
  )

  if (workerResponse) {
    const workerPolicy = (await workerResponse).headers()["content-security-policy"]
    expect(workerPolicy).toContain("default-src 'none'")
    expect(workerPolicy).toContain("script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'")

    const appPolicy = await page.evaluate(async () => {
      const response = await fetch(window.location.pathname, { method: "HEAD" })
      return response.headers.get("content-security-policy")
    })
    expect(appPolicy).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(appPolicy).not.toContain("'unsafe-eval'")
  }
})

test("renders a deterministic nucleotide sequence", async ({ page, sdk, gotoSession }) => {
  await withArtifact(
    { page, sdk, gotoSession },
    {
      kind: "sequence",
      data: { id: "e2e-dna", sequence: "ACGTACGTACGT", type: "dna", perRow: 12 },
    },
    async (artifact) => {
      await expect(artifact.locator('[data-slot="sequence-header"]')).toContainText("e2e-dna · 12 nt · nucleotide")
      await expect(artifact.locator('[data-slot="sequence-residues"]')).toHaveText("ACGTACGTACGT")
      await expect(artifact.locator('[data-slot="sequence-sample-badge"]')).toHaveCount(0)
    },
  )
})

test("renders a deterministic multiple-sequence alignment", async ({ page, sdk, gotoSession }) => {
  await withArtifact(
    { page, sdk, gotoSession },
    {
      kind: "msa",
      data: {
        sequences: [
          { id: "reference", seq: "ACGTACGTACGT" },
          { id: "sample-a", seq: "ACGTAC-TACGT" },
          { id: "sample-b", seq: "ACGTACGTAC-T" },
        ],
      },
    },
    async (artifact) => {
      await expect(artifact.locator('[data-slot="msa-header"]')).toContainText("3 seqs × 12 cols · nucleotide")
      await expect(artifact.locator('[data-slot="msa-gutter"] [title]')).toHaveCount(3)
      const canvas = artifact.locator('[data-slot="msa-grid"] canvas')
      await expect(canvas).toBeVisible()
      await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) => node.width * node.height)).toBeGreaterThan(0)
    },
  )
})

test("typesets deterministic LaTeX with the packaged KaTeX chunk", async ({ page, sdk, gotoSession }) => {
  await withArtifact(
    { page, sdk, gotoSession },
    { kind: "latex", data: { tex: "E = mc^2", displayMode: true } },
    async (artifact) => {
      await expect(artifact.locator('[data-component="science-latex"] .katex')).toBeVisible()
      await expect(artifact.locator('[data-slot="latex-header"]')).toContainText("LaTeX · display")
      await expect(artifact.locator('[data-slot="latex-error"]')).toHaveCount(0)
    },
  )
})

test("renders an inline protein structure without RCSB access", async ({ page, sdk, gotoSession }) => {
  await withArtifact(
    { page, sdk, gotoSession },
    { kind: "protein-structure", data: { pdb: INLINE_PDB } },
    async (artifact) => {
      const structure = artifact.locator('[data-component="mol-structure"]')
      await expect(structure.getByText("Loading 3D structure…")).toBeHidden({ timeout: 30_000 })
      await expect(structure.getByText(/Could not render structure/)).toHaveCount(0)
      const canvas = structure.locator("canvas").first()
      await expect(canvas).toBeVisible()
      await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) => node.width * node.height)).toBeGreaterThan(0)
    },
  )
})

test("renders an inline 3D molecule without network access", async ({ page, sdk, gotoSession }) => {
  await withArtifact({ page, sdk, gotoSession }, { kind: "chem-3d", data: { sdf: INLINE_SDF } }, async (artifact) => {
    const structure = artifact.locator('[data-component="mol-structure"][data-kind="chem-3d"]')
    await expect(structure.getByText("Loading 3D structure…")).toBeHidden({ timeout: 30_000 })
    await expect(structure.getByText(/Could not render structure/)).toHaveCount(0)
    const canvas = structure.locator("canvas").first()
    await expect(canvas).toBeVisible()
    await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) => node.width * node.height)).toBeGreaterThan(0)
  })
})

test("rasterizes an inline one-page PDF", async ({ page, sdk, gotoSession }) => {
  await withArtifact(
    { page, sdk, gotoSession },
    { kind: "pdf", data: { base64: ONE_PAGE_PDF, scale: 0.6, maxPages: 1 } },
    async (artifact) => {
      await expect(artifact.locator('[data-slot="pdf-header"]')).toContainText("Page 1 of 1", { timeout: 30_000 })
      await expect(artifact.locator('[data-slot="pdf-error"]')).toHaveCount(0)
      const canvas = artifact.locator('[data-slot="pdf-pages"] canvas')
      await expect(canvas).toBeVisible()
      await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) => node.width * node.height)).toBeGreaterThan(0)
      const menu = artifact.getByRole("button", { name: "PDF options" })
      await menu.click()
      await page.getByRole("menuitem", { name: "Actual size" }).click()
      await expect(artifact.getByRole("button", { name: "Fit page width" })).toHaveText("100%")
      await menu.click()
      const downloaded = page.waitForEvent("download")
      await page.getByRole("menuitem", { name: "Download PDF" }).click()
      expect(readFileSync(await (await downloaded).path()).toString("base64")).toBe(ONE_PAGE_PDF)
    },
  )
})

test("renders a self-origin genome reference and BED track", async ({ page, sdk, gotoSession }) => {
  const fasta = `>chrE2E\n${"ACGT".repeat(250)}\n`
  const requests = { fasta: 0, index: 0, bed: 0 }

  await page.route("**/e2e-fixtures/reference.fa", async (route) => {
    requests.fasta++
    await route.fulfill({ contentType: "text/plain", body: fasta })
  })
  await page.route("**/e2e-fixtures/reference.fa.fai", async (route) => {
    requests.index++
    await route.fulfill({ contentType: "text/plain", body: "chrE2E\t1000\t8\t1000\t1001\n" })
  })
  await page.route("**/e2e-fixtures/features.bed", async (route) => {
    requests.bed++
    await route.fulfill({
      contentType: "text/plain",
      body: "chrE2E\t24\t64\tfeature-a\nchrE2E\t120\t180\tfeature-b\n",
    })
  })

  await withArtifact(
    { page, sdk, gotoSession },
    {
      kind: "genome-track",
      data: {
        reference: {
          id: "e2e-reference",
          name: "E2E reference",
          fastaURL: "/e2e-fixtures/reference.fa",
          indexURL: "/e2e-fixtures/reference.fa.fai",
        },
        locus: "chrE2E:1-200",
        tracks: [
          {
            name: "E2E features",
            type: "annotation",
            format: "bed",
            url: "/e2e-fixtures/features.bed",
            displayMode: "EXPANDED",
          },
        ],
      },
    },
    async (artifact) => {
      const genome = artifact.locator('[data-component="science-genome-track"]')
      await expect(genome.locator(".igv-navbar")).toBeVisible({ timeout: 30_000 })
      await expect(genome.locator(".igv-viewport").first()).toBeVisible()
      await expect(genome.getByText("E2E features", { exact: true }).first()).toBeVisible()
      await expect(genome.locator('[data-slot="genome-track-error"]')).toHaveCount(0)
      expect(requests.fasta).toBeGreaterThan(0)
      expect(requests.index).toBeGreaterThan(0)
      expect(requests.bed).toBeGreaterThan(0)
    },
  )
})
