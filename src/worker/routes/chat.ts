import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AppEnv } from "../types";
import { parseJson } from "../security/errors";
import { cleanText } from "../../shared/text";
import { answer, defaultSteps, type AnswerEvent, type AnswerResult, type Steps, type Turn } from "../rag/answer";
import type { Passage } from "../rag/search";
import { parseAuthors } from "./papers";

/**
 * POST /api/chat → Server-Sent Events (T-4.7). The client sends only the chat ID and the new question; history is
 * loaded from D1 (SECURITY §6.7). Events: status, token, replace (clear/replace the draft), done, error.
 */
const schema = z.strictObject({
  chatId: z.uuid().optional(),
  question: z.string().trim().min(1).max(1000),
  /** "Use the library" switch (T-7.12); saved with the chat. Left out = the saved choice, else on unless the chat has PDFs. */
  useLibrary: z.boolean().optional(),
});

const CACHE_TTL = 24 * 60 * 60;
const CACHE_VERSION = "v4"; // bump when the prompt, retrieval or the indexed papers change (v4: score cutoff, list retrieval)

/** Only questions with no history from owners with no uploads are cached, so an entry is public-only (SECURITY §8). */
/** Chunk IDs from a stored answer's citations ([{ n, chunkIds }]), in citation order; anything malformed is ignored. */
export function citedChunkIds(json: string | null): string[] {
  try {
    const v: unknown = JSON.parse(json ?? "[]");
    if (!Array.isArray(v)) return [];
    return v
      .filter((c): c is { n: number; chunkIds: unknown[] } => typeof c?.n === "number" && Array.isArray(c?.chunkIds))
      .sort((a, b) => a.n - b.n)
      .flatMap((c) => c.chunkIds.filter((id): id is string => typeof id === "string" && /^p_[0-9a-f]{24}:c\d{1,4}$/.test(id)));
  } catch {
    return [];
  }
}

export async function cacheKey(question: string): Promise<string> {
  const norm = cleanText(question).toLowerCase().replace(/\s+/g, " ").replace(/[?.!\s]+$/, "").trim();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(norm));
  return `ans:${CACHE_VERSION}:public:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** What the citation panel shows: stored passage text and metadata from D1, never model text (SECURITY §7.2). */
export const toClientSource = (s: Passage) => ({
  n: s.n,
  paperId: s.paperId,
  title: s.title,
  year: s.year,
  doi: s.doi,
  authors: parseAuthors(s.authors),
  section: s.section,
  pageStart: s.pageStart,
  pageEnd: s.pageEnd,
  text: s.text.slice(s.text.indexOf("\n") + 1),
  upload: s.ownerId !== "public",
});

export function chatRoutes(steps: Steps = defaultSteps) {
  const chat = new Hono<AppEnv>();

  chat.post("/chat", async (c) => {
    const { chatId: requested, question, useLibrary } = await parseJson(c, schema);
    const ownerId = c.get("ownerId");
    const db = c.env.DB;
    const now = Date.now();

    let chatId = requested;
    let history: Turn[] = [];
    let previousChunkIds: string[] = [];
    let saved: number | null = null;
    if (chatId) {
      const found = await db
        .prepare("SELECT use_library FROM chats WHERE id = ?1 AND owner_id = ?2")
        .bind(chatId, ownerId)
        .first<{ use_library: number | null }>();
      if (!found) throw new HTTPException(404, { message: "Not found" });
      saved = found.use_library;
      const { results } = await db
        .prepare(
          "SELECT role, content FROM messages WHERE chat_id = ?1 AND owner_id = ?2 AND status = 'ok' ORDER BY created_at DESC LIMIT 10",
        )
        .bind(chatId, ownerId)
        .all<Turn>();
      history = results.reverse();
      // The last answer's sources, for a "List the references" follow-up (T-18.6).
      const last = await db
        .prepare(
          "SELECT citations_json FROM messages WHERE chat_id = ?1 AND owner_id = ?2 AND role = 'assistant' AND status = 'ok' ORDER BY created_at DESC LIMIT 1",
        )
        .bind(chatId, ownerId)
        .first<{ citations_json: string | null }>();
      previousChunkIds = citedChunkIds(last?.citations_json ?? null);
      // A chat made for an upload (POST /api/chats) is titled by its first question.
      if (!history.length)
        await db
          .prepare("UPDATE chats SET title = ?1 WHERE id = ?2 AND owner_id = ?3 AND NOT EXISTS (SELECT 1 FROM messages WHERE chat_id = ?2)")
          .bind(cleanText(question).slice(0, 80), chatId, ownerId)
          .run();
    } else {
      chatId = crypto.randomUUID();
      await db
        .prepare("INSERT INTO chats (id, owner_id, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)")
        .bind(chatId, ownerId, cleanText(question).slice(0, 80), now)
        .run();
    }
    if (useLibrary !== undefined)
      await db.prepare("UPDATE chats SET use_library = ?1 WHERE id = ?2 AND owner_id = ?3").bind(useLibrary ? 1 : 0, chatId, ownerId).run();

    // The live uploads in scope: this chat's PDFs, plus library uploads when the library is on. Their titles let the
    // topic guard pass questions about them (any subject).
    const { results: own } = await db
      .prepare(
        "SELECT title, chat_id FROM papers WHERE owner_id = ?1 AND status = 'ready' AND expires_at > ?2 AND (chat_id = ?3 OR chat_id IS NULL) ORDER BY created_at DESC LIMIT 20",
      )
      .bind(ownerId, now, chatId)
      .all<{ title: string; chat_id: string | null }>();
    const chatPdfs = own.filter((r) => r.chat_id === chatId);
    // Proposed default (not yet confirmed by the owner): library off when the chat has a PDF, on when it has none.
    const library = useLibrary ?? (saved === null ? !chatPdfs.length : saved === 1);
    const uploads = own.filter((r) => r.chat_id === chatId || library).map((r) => r.title);
    const hasUploads = uploads.length || (await db.prepare("SELECT 1 AS x FROM papers WHERE owner_id = ?1 LIMIT 1").bind(ownerId).first());
    const key = !history.length && !hasUploads && library ? await cacheKey(question) : null;

    return streamSSE(c, async (stream) => {
      const send = (e: AnswerEvent | { type: "done" | "error"; [k: string]: unknown }) =>
        stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
      try {
        let result: AnswerResult & { cached?: boolean };
        const hit = key ? await c.env.CACHE.get(key) : null;
        if (hit) {
          result = { ...(JSON.parse(hit) as AnswerResult), cached: true };
          await send({ type: "token", text: result.content });
        } else {
          result = await answer(
            c.env,
            { question, history, ownerId, uploads, chatId, library, previousChunkIds, signal: c.req.raw.signal },
            send,
            steps,
          );
          if (key && result.status === "ok") await c.env.CACHE.put(key, JSON.stringify(result), { expirationTtl: CACHE_TTL });
        }

        const messageId = crypto.randomUUID();
        const citations = result.sources.map((s) => ({ n: s.n, chunkIds: s.chunkIds }));
        await db.batch([
          db
            .prepare("INSERT INTO messages (id, chat_id, owner_id, role, content, status, created_at) VALUES (?1, ?2, ?3, 'user', ?4, 'ok', ?5)")
            .bind(crypto.randomUUID(), chatId, ownerId, question, now),
          db
            .prepare(
              `INSERT INTO messages (id, chat_id, owner_id, role, content, citations_json, status, model, created_at)
               VALUES (?1, ?2, ?3, 'assistant', ?4, ?5, ?6, ?7, ?8)`,
            )
            .bind(messageId, chatId, ownerId, result.content, JSON.stringify(citations), result.status, result.model, now + 1),
          db.prepare("UPDATE chats SET updated_at = ?1 WHERE id = ?2 AND owner_id = ?3").bind(now + 1, chatId, ownerId),
        ]);
        await send({
          type: "done",
          chatId,
          messageId,
          status: result.status,
          notFound: result.notFound,
          cached: Boolean(result.cached),
          useLibrary: library,
          content: result.content,
          sources: result.sources.map(toClientSource),
        });
      } catch (err) {
        console.error(JSON.stringify({ level: "error", event: "chat_failed", error: String(err) }));
        await send({ type: "error", message: "Something went wrong" });
      }
    });
  });

  /** Thumbs up/down on an answer (T-5.3). Only the owner's own assistant messages; 0 clears it. */
  chat.post("/messages/:id/feedback", async (c) => {
    const { value } = await parseJson(c, z.strictObject({ value: z.union([z.literal(1), z.literal(-1), z.literal(0)]) }));
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) throw new HTTPException(404, { message: "Not found" });
    const res = await c.env.DB.prepare("UPDATE messages SET feedback = ?1 WHERE id = ?2 AND owner_id = ?3 AND role = 'assistant'")
      .bind(value || null, id, c.get("ownerId"))
      .run();
    if (!res.meta.changes) throw new HTTPException(404, { message: "Not found" });
    return c.body(null, 204);
  });

  return chat;
}
