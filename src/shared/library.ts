/**
 * What the shared library is about. One place for the topic list (admin ingest, library filters) and the subject
 * text the topic guard and the decline message use, so a new client library means editing only this file.
 * The library is the client's own papers (P18, loaded 2026-12-11); the old demo topics went with the demo papers.
 */
export const LIBRARY_TOPICS = [
  { id: "packaging", label: "Paper & packaging" },
  { id: "natural-rubber", label: "Natural rubber latex" },
  { id: "biopolymers", label: "Biopolymer films" },
  { id: "natural-fibres", label: "Natural fibres" },
] as const;

export type LibraryTopic = (typeof LIBRARY_TOPICS)[number]["id"];
export const LIBRARY_TOPIC_IDS = LIBRARY_TOPICS.map((t) => t.id) as [LibraryTopic, ...LibraryTopic[]];

/** Subjects named to the topic guard (an LLM classifier) as on-topic. */
export const LIBRARY_SUBJECTS =
  "sustainable packaging materials: paper and board coatings (grease, water and moisture barriers, hydrophobic and fluorine-free coatings), moulded pulp and fibre packaging, natural rubber latex and its blends and composites, biopolymer films and coatings (alginate, starch, cellulose, nanocellulose, chitosan, waxes), natural fibres and natural-fibre composites, papermaking chemistry, food packaging and its environmental impact, biodegradation and recycling";

/** Short list for the decline message shown to the user. */
export const LIBRARY_SUBJECTS_SHORT = "paper and packaging coatings, natural rubber latex, biopolymer films and natural fibres";
