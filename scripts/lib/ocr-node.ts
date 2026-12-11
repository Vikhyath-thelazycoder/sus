import { createCanvas } from "@napi-rs/canvas";
import type { PDFPageProxy } from "pdfjs-dist";
import { createWorker, PSM, type Worker } from "tesseract.js";
import { addOcrItems, OCR_WIDTH_PX, type Box, type OcrBlocks } from "../../src/shared/pdf/ocr-items";
import type { RawItem } from "../../src/shared/pdf/types";

/**
 * OCR for scanned pages in the bulk loader (T-18.3): the same tesseract model, render width and word mapping as the
 * browser upload worker, with @napi-rs/canvas (already installed by pdf.js) instead of OffscreenCanvas.
 * The English model is read from node_modules, never downloaded.
 */
let worker: Promise<Worker> | null = null;
const ocr = () =>
  (worker ??= createWorker("eng", 1, {
    langPath: "node_modules/@tesseract.js-data/eng/4.0.0_best_int",
    cacheMethod: "none",
    gzip: true,
  }));

export async function ocrPageNode(page: PDFPageProxy): Promise<{ items: RawItem[]; confidence: number }> {
  const base = page.getViewport({ scale: 1 });
  const scale = OCR_WIDTH_PX / base.width;
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas: canvas as never, canvasContext: ctx as never, viewport }).promise;
  page.cleanup();
  const items: RawItem[] = [];
  const covered: Box[] = [];
  const w = await ocr();
  const { data } = await w.recognize(canvas.toBuffer("image/png"), {}, { blocks: true });
  addOcrItems(data as OcrBlocks, scale, base.height, items, covered);
  if (page.pageNumber === 1) {
    // Tesseract's layout misses very large text (titles): a half-size sparse-text pass adds what the first pass left out.
    const half = createCanvas(Math.ceil(canvas.width / 2), Math.ceil(canvas.height / 2));
    half.getContext("2d").drawImage(canvas, 0, 0, half.width, half.height);
    await w.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
    try {
      const second = await w.recognize(half.toBuffer("image/png"), {}, { blocks: true });
      addOcrItems(second.data as OcrBlocks, scale / 2, base.height, items, covered);
    } finally {
      await w.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
    }
  }
  return { items, confidence: data.confidence };
}

export async function stopOcr() {
  if (worker) await (await worker).terminate();
  worker = null;
}
