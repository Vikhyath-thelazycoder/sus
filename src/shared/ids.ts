/** Library paper IDs, shared by the Worker (admin ingest) and the Node bulk loader so both derive the same ID. */

/** Deterministic ID from owner + key, so re-ingesting a paper replaces it instead of duplicating it. */
export async function paperIdFor(owner: string, key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${owner}:${key.toLowerCase()}`));
  return `p_${[...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The key a library paper is stored under: its DOI, or failing that its file's SHA-256. */
export const libraryKey = (p: { doi: string | null; fileHash: string | null }) => p.doi ?? `sha256:${p.fileHash}`;
