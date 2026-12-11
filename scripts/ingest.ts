/**
 * Bulk loader for the shared library (T-2.7, T-18.3). Every PDF in a folder becomes a library paper that all users see.
 *
 *   npm run ingest -- --dir data/client-library --preview              parse only, write data/parsed/<file>.md to review
 *   npm run ingest -- --dir data/client-library --remote               load into production (skips papers already loaded)
 *   npm run ingest -- --dir data/client-library --remote --prune       ...and delete library papers that are not in the folder
 *   add --dry-run to see what --remote/--prune would do without changing anything
 *   add --only <file.pdf> to process one file, --force to reload papers that are already there
 *   --url http://localhost:5173 --token <t> instead of --remote for a local dev server
 *
 * <dir>/library.json (optional) holds known metadata per file name: title, authors, year, journal, doi, topic, sourceUrl,
 * license. Without an entry, the title comes from the PDF (or the file name) and the rest stays empty.
 * Scanned pages are read with OCR (same tesseract setup as the browser). The PDFs themselves never leave this machine:
 * only extracted text is sent, and the folder is gitignored.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { parseUpload, UploadError } from "../src/web/upload/parse";
import { approxTokens } from "../src/shared/text";
import { libraryKey, paperIdFor } from "../src/shared/ids";
import { LIBRARY_TOPIC_IDS, type LibraryTopic } from "../src/shared/library";
import { LOADER } from "../src/shared/limits";
import { ocrPageNode, stopOcr } from "./lib/ocr-node";

interface KnownMeta {
  title?: string;
  authors?: string[];
  year?: number | null;
  journal?: string | null;
  doi?: string | null;
  topic?: LibraryTopic | null;
  sourceUrl?: string | null;
  license?: string | null;
}

const PROD_URL = "https://sustainiq-demo.onrender.com"; // demo host (D-012); data lives on Cloudflare
const OWNER = "public";
/** pdf.js decoders for JBIG2/JPEG 2000 images (common in scanned patents); without them those scans render blank. */
const PDFJS_WASM = `${pathToFileURL(resolve("node_modules/pdfjs-dist/wasm")).href}/`;

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  const dir = opt("dir");
  if (!dir) throw new Error("Give the folder: --dir <path>");
  const known = await readKnown(dir);
  const only = opt("only");
  const files = (await readdir(dir)).filter((f) => f.toLowerCase().endsWith(".pdf") && (!only || f === only)).sort();
  if (!files.length) throw new Error(`No PDFs in ${dir}`);

  const preview = flag("preview");
  const dryRun = flag("dry-run");
  const baseUrl = flag("remote") ? PROD_URL : opt("url");
  const token = flag("remote")
    ? JSON.parse(await readFile(".secrets/production.json", "utf8")).ADMIN_INGEST_TOKEN
    : opt("token");
  if (!preview && (!baseUrl || !token)) throw new Error("Use --preview, --remote, or --url <u> --token <t>");

  let loaded = new Map<string, { title: string; status: string }>();
  if (!preview) {
    const res = await api(baseUrl!, token, "GET", "/api/admin/papers");
    if (!res.ok) throw new Error(`Token check / library list failed: ${res.status}`);
    const body = (await res.json()) as { papers: { id: string; title: string; status: string }[] };
    loaded = new Map(body.papers.map((p) => [p.id, p]));
    console.log(`library has ${loaded.size} papers`);
  } else await mkdir("data/parsed", { recursive: true });

  const wanted = new Set<string>();
  let done = 0, skipped = 0, failed = 0, totalChunks = 0;
  for (const file of files) {
    const data = new Uint8Array(await readFile(join(dir, file)));
    const fileHash = createHash("sha256").update(data).digest("hex");
    const meta = known[file] ?? {};
    const doi = meta.doi ?? null;
    const paperId = await paperIdFor(OWNER, libraryKey({ doi, fileHash }));
    wanted.add(paperId);

    if (!preview && !flag("force") && loaded.get(paperId)?.status === "ready") {
      skipped++;
      continue;
    }
    if (data.byteLength > LOADER.maxFileBytes) {
      console.warn(`! ${file}: ${(data.byteLength / 1e6).toFixed(1)} MB is over the ${LOADER.maxFileBytes / 1e6} MB cap, skipped`);
      failed++;
      continue;
    }

    const started = Date.now();
    let ocrPages = 0;
    let parsed;
    try {
      parsed = await parseUpload(data, file, getDocument, {
        maxPages: LOADER.maxPages,
        maxFileBytes: LOADER.maxFileBytes,
        title: meta.title,
        year: meta.year ?? null,
        docOptions: { wasmUrl: PDFJS_WASM },
        ocr: async (page) => {
          ocrPages++;
          return ocrPageNode(page);
        },
      });
    } catch (err) {
      console.warn(`! ${file}: ${err instanceof UploadError ? err.code : String(err)}, skipped`);
      failed++;
      continue;
    }
    const tokens = parsed.chunks.map((c) => approxTokens(c.text));
    const avg = Math.round(tokens.reduce((a, b) => a + b, 0) / Math.max(tokens.length, 1));
    totalChunks += parsed.chunks.length;
    console.log(
      `${paperId}  ${parsed.pages}p  chunks=${parsed.chunks.length}  avg≈${avg} tok` +
        (ocrPages ? `  ocr=${ocrPages}p (${Math.round((Date.now() - started) / 1000)} s)` : "") +
        (parsed.unclearPages.length ? `  unclear p.${parsed.unclearPages.join(",")}` : "") +
        `  ${parsed.title.slice(0, 70)}`,
    );

    if (preview) {
      const md = [
        `# ${parsed.title}`,
        `${file} · ${paperId} · DOI ${doi ?? "—"} · topic ${meta.topic ?? "—"}`,
        ...parsed.sections.map((s) => `\n## ${s.name} (p.${s.pageStart}–${s.pageEnd})\n\n${s.text}`),
        `\n---\n# Chunks (${parsed.chunks.length})\n`,
        ...parsed.chunks.map((c) => `\n### #${c.idx} · section ${c.sectionIdx} · p.${c.pageStart}–${c.pageEnd} · ≈${approxTokens(c.text)} tok\n${c.text}`),
      ].join("\n");
      await writeFile(join("data/parsed", `${paperId}.md`), md);
      done++;
      continue;
    }
    if (dryRun) {
      console.log(`  would load ${file}`);
      done++;
      continue;
    }

    const created = await withRetry(() =>
      api(baseUrl!, token, "POST", "/api/admin/papers", {
        paper: {
          doi,
          fileHash,
          title: parsed.title,
          authors: meta.authors ?? [],
          year: meta.year ?? null,
          journal: meta.journal ?? null,
          license: meta.license ?? null,
          sourceUrl: meta.sourceUrl ?? null,
          topic: meta.topic ?? null,
          pages: parsed.pages,
        },
        sections: parsed.sections,
      }),
    );
    if (!created.ok) throw new Error(`${file}: create failed ${created.status} ${await created.text()}`);
    const { paperId: serverId } = (await created.json()) as { paperId: string };
    if (serverId !== paperId) throw new Error(`${file}: server ID ${serverId} differs from local ${paperId}`);

    for (let i = 0; i < parsed.chunks.length; i += LOADER.chunksPerRequest) {
      const batch = parsed.chunks.slice(i, i + LOADER.chunksPerRequest);
      const res = await withRetry(() => api(baseUrl!, token, "POST", `/api/admin/papers/${paperId}/chunks`, { chunks: batch })); // upsert: safe to retry
      if (!res.ok) throw new Error(`${file}: chunks ${i} failed ${res.status} ${await res.text()}`);
    }
    done++;
  }
  await stopOcr();

  if (flag("prune") && !preview) {
    if (only) throw new Error("--prune needs the whole folder: drop --only");
    const extra = [...loaded.entries()].filter(([id]) => !wanted.has(id));
    console.log(`${extra.length} library papers are not in ${dir}${dryRun ? " (dry run, nothing deleted)" : ", deleting"}:`);
    for (const [id, p] of extra) {
      console.log(`  - ${id}  ${p.title.slice(0, 80)}`);
      if (dryRun) continue;
      const res = await withRetry(() => api(baseUrl!, token, "DELETE", `/api/admin/papers/${id}`));
      if (!res.ok && res.status !== 404) throw new Error(`delete ${id} failed ${res.status}`);
    }
  }
  console.log(
    `done: ${done} ${preview ? "parsed" : dryRun ? "to load" : "loaded"}, ${skipped} already there, ${failed} failed, ${totalChunks} chunks` +
      (preview ? " (preview in data/parsed/)" : ""),
  );
  if (failed) process.exitCode = 1;
}

async function readKnown(dir: string): Promise<Record<string, KnownMeta>> {
  let raw: string;
  try {
    raw = await readFile(join(dir, "library.json"), "utf8");
  } catch {
    return {};
  }
  const known = JSON.parse(raw) as Record<string, KnownMeta>;
  for (const [file, m] of Object.entries(known)) {
    if (m.topic && !LIBRARY_TOPIC_IDS.includes(m.topic)) throw new Error(`library.json ${file}: unknown topic ${m.topic}`);
    if (m.doi && !/^10\.\d{4,9}\/\S{1,200}$/.test(m.doi)) throw new Error(`library.json ${file}: bad DOI ${m.doi}`);
  }
  return known;
}

/** Retry network errors and 5xx (every ingest step is an idempotent upsert), with backoff: 2 s, 4 s, 8 s. */
async function withRetry(send: () => Promise<Response>, attempts = 4): Promise<Response> {
  for (let i = 1; ; i++) {
    try {
      const res = await send();
      if (res.status < 500 || i === attempts) return res;
    } catch (err) {
      if (i === attempts) throw err;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
}

function api(base: string, token: string, method: string, path: string, body?: unknown) {
  return fetch(`${base}${path}`, {
    method,
    // The request guard wants JSON on every non-GET request, even a bodiless DELETE (else 415).
    headers: { Authorization: `Bearer ${token}`, ...(method !== "GET" ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(LOADER.requestTimeoutMs), // aborts throw, and withRetry retries them
  });
}

main().catch(async (err) => {
  await stopOcr();
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
