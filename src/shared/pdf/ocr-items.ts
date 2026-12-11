import type { RawItem } from "./types";

/**
 * Turning tesseract's output into positioned text items, shared by the browser upload worker and the Node bulk
 * loader so both read scans the same way.
 */

/** OCR width ≈ 240 dpi for an A4/Letter page: measured on the owner's scan, 2400 px read only ~1% more words, much slower. */
export const OCR_WIDTH_PX = 2000;
export const MIN_LINE_CONFIDENCE = 40;
export const MIN_WORD_CONFIDENCE = 30;

export type Box = { x0: number; y0: number; x1: number; y1: number };
const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

interface Bbox { x0: number; y0: number; x1: number; y1: number }
export interface OcrBlocks {
  blocks?: { paragraphs: { lines: { confidence: number; bbox: Bbox; baseline: { y0: number; y1: number }; words: { text: string; confidence: number; bbox: Bbox }[] }[] }[] }[] | null;
}

/**
 * Add one OCR result's words as positioned items in PDF coordinates, skipping lines that overlap text we already have.
 * Words, not tesseract's lines: on tight two-column papers tesseract joins lines across the gutter, while our layout
 * code (the same as for text PDFs) splits rows at gaps wider than ~1 em and orders the columns.
 */
export function addOcrItems(data: OcrBlocks, scale: number, pageHeight: number, items: RawItem[], covered: Box[]): void {
  const fresh: Box[] = [];
  for (const block of data.blocks ?? [])
    for (const para of block.paragraphs)
      for (const line of para.lines) {
        if (line.confidence < MIN_LINE_CONFIDENCE) continue;
        const box = { x0: line.bbox.x0 / scale, y0: line.bbox.y0 / scale, x1: line.bbox.x1 / scale, y1: line.bbox.y1 / scale };
        if (covered.some((c) => overlaps(c, box))) continue;
        fresh.push(box);
        const heights = line.words.map((w) => w.bbox.y1 - w.bbox.y0).sort((a, b) => a - b);
        const size = Math.round(((heights[heights.length >> 1] ?? 0) / scale) * 10) / 10; // median ≈ font size
        const baseline = (line.baseline.y0 + line.baseline.y1) / 2;
        for (const w of line.words) {
          const str = w.text.trim();
          if (!str || w.confidence < MIN_WORD_CONFIDENCE) continue;
          items.push({
            str,
            x: w.bbox.x0 / scale,
            y: pageHeight - baseline / scale, // pdf.js coordinates: origin bottom-left, y = baseline
            width: (w.bbox.x1 - w.bbox.x0) / scale,
            size,
          });
        }
      }
  covered.push(...fresh);
}
