import { Database } from "bun:sqlite"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import z from "zod"
import { HTTPException } from "hono/http-exception"
import { ZoteroSource } from "@synsci/util/zotero"
import { Global } from "@/global"
import { Instance } from "@/project/instance"
import { Literature } from "./literature"

export namespace Papers {
  const database = () => path.join(Global.Path.data, "papers", Instance.project.id + ".sqlite")
  const connection = Instance.state(
    async () => {
      const directory = path.join(Global.Path.data, "papers")
      await mkdir(directory, { recursive: true })
      const db = new Database(database(), { create: true })
      db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS paper (id TEXT PRIMARY KEY, title TEXT NOT NULL, signature TEXT);
      CREATE INDEX IF NOT EXISTS paper_signature ON paper(signature);
      CREATE TABLE IF NOT EXISTS alias (name TEXT PRIMARY KEY, paper TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source (paper TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(paper,name));
      CREATE TABLE IF NOT EXISTS note (paper TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(paper,body));
      CREATE TABLE IF NOT EXISTS edition (id TEXT PRIMARY KEY, paper TEXT NOT NULL, scope TEXT NOT NULL,
        reference TEXT NOT NULL, digest TEXT NOT NULL, pdf_sha256 TEXT);
      CREATE TABLE IF NOT EXISTS observation (paper TEXT NOT NULL, reference TEXT NOT NULL, scope TEXT NOT NULL,
        edition TEXT, seen INTEGER NOT NULL, PRIMARY KEY(paper,reference,scope));
      CREATE TABLE IF NOT EXISTS zotero (selection TEXT PRIMARY KEY, root TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS zotero_root ON zotero(root);
      CREATE TABLE IF NOT EXISTS passage (id TEXT PRIMARY KEY, edition TEXT NOT NULL, page INTEGER, excerpt TEXT NOT NULL);`)
      return db
    },
    async (db) => db.close(),
  )

  type Discovery = Pick<Literature.Candidate, "doi" | "arxiv" | "year"> & {
    title?: string
    authors?: string[]
    sources: string[]
  }
  const normalize = (text: string) =>
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()

  function identify(db: Database, data: Discovery, local?: string, prior?: string) {
    const doi = Literature.normalizeDOI(data.doi)
    const arxiv = Literature.normalizeArxiv(data.arxiv)?.toLowerCase()
    if (!doi && !arxiv && !local) return
    const keys = [doi && "doi:" + doi, arxiv && "arxiv:" + arxiv, !doi && !arxiv && local].filter(
      (k): k is string => !!k,
    )
    const signature =
      data.title && data.authors?.[0] && normalize(data.title).length >= 12
        ? normalize(data.title) + "|" + normalize(data.authors[0])
        : null
    const owner = db.query<{ paper: string }, [string]>("SELECT paper FROM alias WHERE name=?")
    const matches = new Set(keys.flatMap((key) => owner.get(key)?.paper ?? []))
    if (prior && doi) {
      const previous = owner.get("paper:" + prior)?.paper
      if (
        previous &&
        !db.query("SELECT 1 FROM alias WHERE paper=? AND name LIKE 'doi:%' AND name!=?").get(previous, "doi:" + doi)
      )
        matches.add(previous)
    }
    // Title and first author bridge independent discovery records only when
    // the match is unambiguous and neither side has a conflicting identifier.
    if (!matches.size && signature && (doi || arxiv)) {
      const similar = db.query<{ id: string }, [string]>("SELECT id FROM paper WHERE signature=?").all(signature)
      if (similar.length === 1) {
        const aliases = db.query<{ name: string }, [string]>("SELECT name FROM alias WHERE paper=?").all(similar[0].id)
        if (
          aliases.some((a) => a.name.startsWith("doi:") || a.name.startsWith("arxiv:")) &&
          !keys.some((key) => aliases.some((a) => a.name.startsWith(key.split(":")[0] + ":") && a.name !== key))
        ) {
          matches.add(similar[0].id)
        }
      }
    }
    const [first, ...duplicates] = matches
    const id = first ?? crypto.randomUUID()
    db.query(
      "INSERT INTO paper(id,title,signature) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET title=COALESCE(?,title),signature=COALESCE(?,signature)",
    ).run(id, data.title || doi || arxiv!, signature, data.title || null, signature)
    // A result carrying both identifiers can connect records created by
    // parallel, independent searches. Existing passage and paper links survive.
    for (const duplicate of duplicates) {
      db.query("UPDATE alias SET paper=? WHERE paper=?").run(id, duplicate)
      db.query("UPDATE edition SET paper=? WHERE paper=?").run(id, duplicate)
      for (const [table, column] of [
        ["source", "name"],
        ["note", "body"],
      ] as const) {
        db.query(`INSERT OR IGNORE INTO ${table} SELECT ?,${column} FROM ${table} WHERE paper=?`).run(id, duplicate)
        db.query(`DELETE FROM ${table} WHERE paper=?`).run(duplicate)
      }
      db.query(
        `INSERT INTO observation SELECT ?,reference,scope,edition,seen FROM observation WHERE paper=?
        ON CONFLICT(paper,reference,scope) DO UPDATE SET edition=excluded.edition,seen=excluded.seen WHERE excluded.seen>observation.seen`,
      ).run(id, duplicate)
      db.query("DELETE FROM observation WHERE paper=?").run(duplicate)
      db.query("DELETE FROM paper WHERE id=?").run(duplicate)
    }
    for (const key of [...keys, "paper:" + id]) db.query("INSERT OR IGNORE INTO alias VALUES(?,?)").run(key, id)
    for (const source of data.sources) db.query("INSERT OR IGNORE INTO source VALUES(?,?)").run(id, source)
    return id
  }

  export async function discover(records: Discovery[]) {
    const db = await connection()
    return db.transaction(() => records.map((record) => identify(db, record))).immediate()
  }

  function details(db: Database, id: string) {
    const row = db
      .query<{ id: string; title: string }, [string]>(
        "SELECT id,title FROM paper WHERE id=(SELECT paper FROM alias WHERE name=?)",
      )
      .get("paper:" + id)
    if (!row) return
    const sources = db
      .query<{ name: string }, [string]>("SELECT name FROM source WHERE paper=? ORDER BY name")
      .all(row.id)
    const notes = db.query<{ body: string }, [string]>("SELECT body FROM note WHERE paper=? ORDER BY rowid").all(row.id)
    const identifiers = db
      .query<{ name: string }, [string]>(
        "SELECT name FROM alias WHERE paper=? AND name NOT LIKE 'paper:%' ORDER BY name",
      )
      .all(row.id)
    return {
      ...row,
      sources: sources.map((s) => s.name),
      notes: notes.map((n) => n.body),
      identifiers: identifiers.map((a) => a.name),
    }
  }

  export async function record(id: string, note?: string) {
    const db = await connection()
    return db
      .transaction(() => {
        const paper = details(db, id)
        if (!paper || !note) return paper
        db.query("INSERT OR IGNORE INTO note VALUES(?,?)").run(paper.id, note)
        return details(db, paper.id)
      })
      .immediate()
  }

  const scope = z.enum(["pdf", "webpage", "abstract"])
  type Scope = z.infer<typeof scope>
  type Observation = {
    paper: string
    reference: string
    scope: Scope
    digest: string
    pdfSha256?: string
    fresh: boolean
  }
  const hash = (values: unknown[]) => new Bun.CryptoHasher("sha256").update(JSON.stringify(values)).digest("hex")

  // JSON encoding preserves page boundaries even when a page contains a form feed.
  export function digest(pages: string[]) {
    return hash(pages)
  }

  type Snippet = { page: number | null; text: string }
  function passages(db: Database, input: Observation, snippets: Snippet[]) {
    const paper = details(db, input.paper)
    if (!paper) throw new Error("The project paper is unavailable")
    const edition = hash([paper.id, input.reference, input.scope, input.digest, input.pdfSha256 ?? null])
    db.query("INSERT OR IGNORE INTO edition VALUES(?,?,?,?,?,?)").run(
      edition,
      paper.id,
      input.scope,
      input.reference,
      input.digest,
      input.pdfSha256 ?? null,
    )
    if (input.fresh)
      db.query("INSERT OR REPLACE INTO observation VALUES(?,?,?,?,?)").run(
        paper.id,
        input.reference,
        input.scope === "abstract" ? "abstract" : "full",
        edition,
        Date.now(),
      )
    return snippets.map((s) => {
      const id = hash([edition, s.page, s.text])
      db.query("INSERT OR IGNORE INTO passage VALUES(?,?,?,?)").run(id, edition, s.page, s.text)
      return { id, page: s.page, text: s.text }
    })
  }

  export async function excerpts(input: Observation, snippets: Snippet[]) {
    const db = await connection()
    return db.transaction(() => passages(db, input, snippets)).immediate()
  }

  function selected(db: Database, selection: string) {
    const row = db
      .query<{ data: string }, [string, string]>("SELECT data FROM zotero WHERE selection=? AND root=?")
      .get(selection, Instance.worktree)
    return row ? ZoteroSource.parse(JSON.parse(row.data)) : undefined
  }

  export async function exportRecord(selection: string) {
    return selected(await connection(), selection)
  }

  export async function hasExports() {
    if (!(await Bun.file(database()).exists())) return false
    const db = await connection()
    return Boolean(db.query("SELECT 1 FROM zotero WHERE root=? LIMIT 1").get(Instance.worktree))
  }

  export async function exports() {
    const db = await connection()
    return db
      .query<{ data: string }, [string]>("SELECT data FROM zotero WHERE root=? ORDER BY rowid DESC")
      .all(Instance.worktree)
      .map((row) => ZoteroSource.parse(JSON.parse(row.data)))
  }

  function reference(input: Pick<ZoteroSource, "selection" | "path">) {
    return "Zotero export · " + input.path + " · " + input.selection
  }

  function unavailableExport(db: Database, source: ZoteroSource) {
    db.query(
      "UPDATE observation SET edition=NULL,seen=? WHERE paper=(SELECT paper FROM alias WHERE name=?) AND reference=? AND scope='abstract'",
    ).run(Date.now(), "paper:" + source.paper, reference(source))
  }

  function currentExport(db: Database, old: ZoteroSource) {
    const now = selected(db, old.selection)
    if (!now || now.revision !== old.revision || now.checkedAt !== old.checkedAt)
      throw new HTTPException(409, { message: "The selection changed. Reopen it before refreshing." })
  }

  export async function saveExport(
    input: Omit<ZoteroSource, "paper" | "citation" | "state" | "checkedAt"> & { abstract?: string },
    previous?: ZoteroSource,
  ) {
    const db = await connection()
    return db
      .transaction(() => {
        if (previous) currentExport(db, previous)
        const old = selected(db, input.selection)
        const paper = identify(
          db,
          {
            title: input.title,
            doi: input.doi,
            authors: input.authors,
            year: input.year,
            sources: ["Zotero CSL JSON"],
          },
          "zotero:" + input.selection,
          old && !old.doi ? old.paper : undefined,
        )!
        if (old && (old.paper !== paper || !input.abstract)) unavailableExport(db, old)
        const citation = input.abstract
          ? passages(
              db,
              {
                paper,
                reference: reference(input),
                scope: "abstract",
                digest: digest([input.abstract]),
                fresh: true,
              },
              [{ page: null, text: input.abstract.slice(0, 12000) }],
            )[0].id
          : undefined
        const record = ZoteroSource.parse({ ...input, paper, citation, state: "saved", checkedAt: Date.now() })
        db.query("INSERT OR REPLACE INTO zotero VALUES(?,?,?)").run(
          input.selection,
          Instance.worktree,
          JSON.stringify(record),
        )
        return record
      })
      .immediate()
  }

  export async function missingExport(old: ZoteroSource) {
    const db = await connection()
    return db
      .transaction(() => {
        currentExport(db, old)
        unavailableExport(db, old)
        const record = ZoteroSource.parse({ ...old, state: "unavailable", checkedAt: Date.now() })
        db.query("UPDATE zotero SET data=? WHERE selection=? AND root=?").run(
          JSON.stringify(record),
          old.selection,
          Instance.worktree,
        )
        return record
      })
      .immediate()
  }

  export async function removeExport(selection: string) {
    const db = await connection()
    return db
      .transaction(() => {
        const old = selected(db, selection)
        if (!old) return false
        unavailableExport(db, old)
        db.query("DELETE FROM zotero WHERE selection=? AND root=?").run(selection, Instance.worktree)
        return true
      })
      .immediate()
  }

  export async function unavailable(paper: string, reference: string) {
    const db = await connection()
    db.query("UPDATE observation SET edition=NULL,seen=? WHERE paper=? AND reference=? AND scope!='abstract'").run(
      Date.now(),
      paper,
      reference,
    )
  }

  export const Citation = z.object({
    paper: z.object({
      id: z.string(),
      title: z.string(),
      sources: z.string().array(),
      notes: z.string().array(),
      identifiers: z.string().array(),
    }),
    scope,
    reference: z.string(),
    digest: z.string(),
    pdfSha256: z.string().nullable(),
    page: z.number().nullable(),
    excerpt: z.string(),
    status: z.enum(["observed", "changed", "unavailable", "unknown"]),
    observedAt: z.number().nullable(),
  })

  export async function citation(id: string): Promise<z.infer<typeof Citation> | undefined> {
    const db = await connection()
    const row = db
      .query<
        {
          paper: string
          scope: Scope
          reference: string
          digest: string
          pdfSha256: string | null
          page: number | null
          excerpt: string
          edition: string
          current: string | null
          observedAt: number | null
        },
        [string]
      >(
        `SELECT e.paper,e.scope,e.reference,e.digest,e.pdf_sha256 AS pdfSha256,p.page,p.excerpt,e.id AS edition,o.edition AS current,o.seen AS observedAt
       FROM passage p JOIN edition e ON e.id=p.edition LEFT JOIN observation o
       ON o.paper=e.paper AND o.reference=e.reference AND o.scope=(CASE WHEN e.scope='abstract' THEN 'abstract' ELSE 'full' END) WHERE p.id=?`,
      )
      .get(id)
    if (!row) return
    const paper = details(db, row.paper)
    if (!paper) return
    return {
      paper,
      scope: row.scope,
      reference: row.reference,
      digest: row.digest,
      pdfSha256: row.pdfSha256,
      page: row.page,
      excerpt: row.excerpt,
      status:
        row.observedAt === null
          ? "unknown"
          : !row.current
            ? "unavailable"
            : row.current === row.edition
              ? "observed"
              : "changed",
      observedAt: row.observedAt,
    }
  }
}
