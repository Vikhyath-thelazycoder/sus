import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../types";
import { parseJson } from "../security/errors";
import { cleanText } from "../../shared/text";
import { deleteVectors, embed, upsertVectors } from "../platform";
import { flushTombstones } from "../cron";
import { LIBRARY_TOPIC_IDS } from "../../shared/library";
import { libraryKey, paperIdFor } from "../../shared/ids";

export { paperIdFor };

/**
 * The shared library (T-2.6, T-18.3). Only reachable with the admin token; everything here is owned by "public",
 * so every user sees it. The client's papers often have no DOI, licence or public link (patents, seminar slides,
 * accepted manuscripts): those fields are optional, and a paper without a DOI is keyed by its file's SHA-256.
 */
const OWNER = "public";

const page = z.number().int().min(1).max(500);
const PAPER_ID = /^p_[0-9a-f]{24}$/;
const createSchema = z.strictObject({
  paper: z.strictObject({
    doi: z.string().regex(/^10\.\d{4,9}\/\S{1,200}$/).nullable().default(null),
    fileHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().default(null),
    title: z.string().min(3).max(500),
    authors: z.array(z.string().max(200)).max(50),
    year: z.number().int().min(1900).max(2100).nullable(),
    journal: z.string().max(300).nullable(),
    license: z.string().max(50).nullable().default(null),
    sourceUrl: z.url({ protocol: /^https$/ }).max(1000).nullable().default(null),
    topic: z.enum(LIBRARY_TOPIC_IDS).nullable().default(null),
    pages: page,
  }).refine((p) => p.doi || p.fileHash, { message: "doi or fileHash required" }),
  sections: z
    .array(z.strictObject({ name: z.string().min(1).max(200), text: z.string().min(1).max(100_000), pageStart: page, pageEnd: page }))
    .min(1)
    .max(200),
});
const chunksSchema = z.strictObject({
  chunks: z
    .array(
      z.strictObject({
        sectionIdx: z.number().int().min(0).max(199),
        idx: z.number().int().min(0).max(9999),
        text: z.string().min(1).max(4000),
        pageStart: page,
        pageEnd: page,
      }),
    )
    .min(1)
    .max(32),
});

export const sectionId = (paperId: string, i: number) => `${paperId}:s${i}`;
export const chunkId = (paperId: string, idx: number) => `${paperId}:c${idx}`;

export const adminPapers = new Hono<AppEnv>();

adminPapers.post("/papers", async (c) => {
  const { paper, sections } = await parseJson(c, createSchema);
  const db = c.env.DB;
  const paperId = await paperIdFor(OWNER, libraryKey(paper));

  // Replace any earlier version: its vectors first (D1 cascade removes rows and keyword-index entries).
  const old = await db.prepare("SELECT id FROM chunks WHERE paper_id = ?1").bind(paperId).all<{ id: string }>();
  await deleteVectors(c.env, old.results.map((r) => r.id));

  await db.batch([
    db.prepare("DELETE FROM papers WHERE id = ?1").bind(paperId),
    db
      .prepare(
        `INSERT INTO papers (id, owner_id, title, authors, year, journal, doi, license, source_url, topic, verified, pages, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11, 'processing', ?12)`,
      )
      .bind(
        paperId,
        OWNER,
        cleanText(paper.title),
        JSON.stringify(paper.authors.map(cleanText)),
        paper.year,
        paper.journal && cleanText(paper.journal),
        paper.doi,
        paper.license,
        paper.sourceUrl,
        paper.topic,
        paper.pages,
        Date.now(),
      ),
    ...sections.map((s, i) =>
      db
        .prepare("INSERT INTO sections (id, paper_id, idx, name, text, page_start, page_end) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
        .bind(sectionId(paperId, i), paperId, i, cleanText(s.name), cleanText(s.text), s.pageStart, s.pageEnd),
    ),
  ]);
  return c.json({ paperId, sections: sections.length }, 201);
});

adminPapers.post("/papers/:id/chunks", async (c) => {
  const paperId = c.req.param("id");
  if (!PAPER_ID.test(paperId)) throw new HTTPException(400, { message: "Invalid request" });
  const { chunks } = await parseJson(c, chunksSchema);
  const db = c.env.DB;

  const found = await db
    .prepare("SELECT (SELECT count(*) FROM sections WHERE paper_id = ?1) AS sections FROM papers WHERE id = ?1 AND owner_id = ?2")
    .bind(paperId, OWNER)
    .first<{ sections: number }>();
  if (!found) throw new HTTPException(404, { message: "Not found" });
  if (chunks.some((ch) => ch.sectionIdx >= found.sections)) throw new HTTPException(400, { message: "Invalid request" });

  const texts = chunks.map((ch) => cleanText(ch.text));
  const vectors = await embed(c.env, texts);

  // Upsert, so a retried batch never creates duplicates.
  await db.batch([
    ...chunks.map((ch, i) =>
      db
        .prepare(
          `INSERT INTO chunks (id, paper_id, section_id, owner_id, idx, text, page_start, page_end)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
           ON CONFLICT (id) DO UPDATE SET text = excluded.text, section_id = excluded.section_id,
             page_start = excluded.page_start, page_end = excluded.page_end`,
        )
        .bind(chunkId(paperId, ch.idx), paperId, sectionId(paperId, ch.sectionIdx), OWNER, ch.idx, texts[i], ch.pageStart, ch.pageEnd),
    ),
    db.prepare("UPDATE papers SET status = 'ready' WHERE id = ?1").bind(paperId),
  ]);
  await upsertVectors(
    c.env,
    chunks.map((ch, i) => ({ id: chunkId(paperId, ch.idx), values: vectors[i]!, metadata: { owner_id: OWNER, paper_id: paperId } })),
  );
  return c.json({ stored: chunks.length });
});

/** The whole shared library, newest first: the bulk loader uses it to skip finished papers and find ones to remove. */
adminPapers.get("/papers", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, title, doi, status, pages FROM papers WHERE owner_id = ?1 ORDER BY created_at DESC",
  )
    .bind(OWNER)
    .all<{ id: string; title: string; doi: string | null; status: string; pages: number | null }>();
  return c.json({ papers: results });
});

/**
 * Remove one library paper with its passages, keyword entries and vectors. Same order as upload deletion
 * (cron.ts): vector IDs are tombstoned in the batch that deletes the rows, so a Vectorize failure is finished later.
 */
adminPapers.delete("/papers/:id", async (c) => {
  const paperId = c.req.param("id");
  if (!PAPER_ID.test(paperId)) throw new HTTPException(400, { message: "Invalid request" });
  const db = c.env.DB;
  const found = await db.prepare("SELECT id FROM papers WHERE id = ?1 AND owner_id = ?2").bind(paperId, OWNER).first();
  if (!found) throw new HTTPException(404, { message: "Not found" });
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT OR IGNORE INTO vector_tombstones (id, created_at) SELECT id, ?2 FROM chunks WHERE paper_id = ?1 AND owner_id = ?3")
      .bind(paperId, now, OWNER),
    db.prepare("DELETE FROM chunks WHERE paper_id = ?1 AND owner_id = ?2").bind(paperId, OWNER),
    db.prepare("DELETE FROM sections WHERE paper_id = ?1").bind(paperId),
    db.prepare("DELETE FROM papers WHERE id = ?1 AND owner_id = ?2").bind(paperId, OWNER),
  ]);
  const vectors = await flushTombstones(c.env, 5000);
  return c.json({ deleted: paperId, vectors });
});
