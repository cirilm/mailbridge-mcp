/**
 * PDF side of offline OCR: reading the page count and page sizes from `pdfinfo` output, and deciding the
 * render size of each page before anything is rendered. Pure functions, no I/O.
 *
 * `pdfinfo` prints document metadata (title, author and so on) that comes from the untrusted file and can
 * contain line breaks, so a metadata value can imitate a `Pages:` line. Everything that follows the *last*
 * `Pages:` line is produced by `pdfinfo` itself (counts, sizes, rotation), so only that part is parsed.
 */
import { OcrError } from "./ocr-errors.js";
import type { OcrLimits } from "./ocr-limits.js";

export interface PdfPageSize {
  widthPts: number;
  heightPts: number;
}

export interface PdfInfo {
  /** The document's real page count according to `pdfinfo`. */
  pages: number;
  /** Sizes of pages 1..N where N = min(pages, the last page that was asked for), in order. */
  sizes: PdfPageSize[];
}

const PAGES_LINE = /^Pages:[ \t]+([0-9]{1,15})[ \t]*$/;
const SIZE_LINE = /^Page[ \t]+([0-9]{1,15})[ \t]+size:[ \t]+([0-9]+(?:\.[0-9]+)?)[ \t]+x[ \t]+([0-9]+(?:\.[0-9]+)?)[ \t]+pts\b/;

/**
 * Parses `pdfinfo -f 1 -l <last>` output. Throws `ocr_invalid_input` unless the output has a page count of at
 * least 1 and one size line for each of pages 1 to min(pages, last), in order.
 */
export function parsePdfInfo(output: string, lastRequestedPage: number): PdfInfo {
  const lines = output.split(/\r\n|\n|\r/);
  let pagesIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (PAGES_LINE.test(lines[i] as string)) {
      pagesIndex = i;
      break;
    }
  }
  if (pagesIndex < 0) throw new OcrError("ocr_invalid_input");
  const pages = Number((PAGES_LINE.exec(lines[pagesIndex] as string) as RegExpExecArray)[1]);
  if (!Number.isSafeInteger(pages) || pages < 1) throw new OcrError("ocr_invalid_input");

  const expected = Math.min(pages, lastRequestedPage);
  const sizes: PdfPageSize[] = [];
  for (let i = pagesIndex + 1; i < lines.length; i += 1) {
    const match = SIZE_LINE.exec(lines[i] as string);
    if (!match) continue;
    if (Number(match[1]) !== sizes.length + 1) throw new OcrError("ocr_invalid_input");
    const widthPts = Number(match[2]);
    const heightPts = Number(match[3]);
    if (!Number.isFinite(widthPts) || !Number.isFinite(heightPts)) throw new OcrError("ocr_invalid_input");
    sizes.push({ widthPts, heightPts });
  }
  if (sizes.length !== expected) throw new OcrError("ocr_invalid_input");
  return { pages, sizes };
}

export interface PagePlan {
  /** Pixels of the longest side; passed to `pdftoppm -scale-to`, which keeps the aspect ratio whatever the rotation. */
  scaleTo: number;
  /** The most pixels the rendered page can have (with one pixel of rounding on each side). */
  pixels: number;
}

/** A page larger than this many points on a side (200 inches) is refused as implausible before any arithmetic. */
const MAX_PAGE_POINTS = 14_400;

/**
 * The render plan of one page, or `ocr_too_large` / `ocr_invalid_input`. This runs before the page is
 * rendered: the size and pixel limits are checked against the declared page size and the DPI.
 */
export function planPage(size: PdfPageSize, limits: Pick<OcrLimits, "dpi" | "maxDimension" | "maxPixelsPerPage">): PagePlan {
  const { widthPts, heightPts } = size;
  if (!(widthPts > 0) || !(heightPts > 0)) throw new OcrError("ocr_invalid_input");
  if (widthPts > MAX_PAGE_POINTS || heightPts > MAX_PAGE_POINTS) throw new OcrError("ocr_too_large");

  const longPts = Math.max(widthPts, heightPts);
  const shortPts = Math.min(widthPts, heightPts);
  const scaleTo = Math.max(1, Math.ceil((longPts * limits.dpi) / 72));
  const shortPx = Math.max(1, Math.ceil((shortPts * limits.dpi) / 72));
  if (scaleTo + 1 > limits.maxDimension) throw new OcrError("ocr_too_large");
  const pixels = (scaleTo + 1) * (shortPx + 1);
  if (pixels > limits.maxPixelsPerPage) throw new OcrError("ocr_too_large");
  return { scaleTo, pixels };
}
