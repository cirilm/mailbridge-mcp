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
  /** The most pixels the longer side of the rendered page can have (one pixel of rounding). */
  maxLongPx: number;
  /** The most pixels the shorter side of the rendered page can have (one pixel of rounding). */
  maxShortPx: number;
  /** The most pixels the rendered page can have: `maxLongPx * maxShortPx`. */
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
  const maxLongPx = scaleTo + 1;
  const maxShortPx = shortPx + 1;
  const pixels = maxLongPx * maxShortPx;
  if (pixels > limits.maxPixelsPerPage) throw new OcrError("ocr_too_large");
  return { scaleTo, maxLongPx, maxShortPx, pixels };
}

/**
 * The `pdftoppm` arguments that render one page. `-cropbox` makes the renderer use the page's crop box, which
 * is the box `pdfinfo` reports the size of; without it Poppler renders the media box, which can be far larger
 * than the planned size. The rotation is applied by both tools, and the orientation does not matter to
 * `-scale-to`, which fixes the longer side. `checkRenderedPage` verifies the result either way.
 */
export function renderArgs(input: string, target: string, page: number, scaleTo: number): string[] {
  return ["-png", "-gray", "-singlefile", "-cropbox", "-q", "-f", String(page), "-l", String(page), "-scale-to", String(scaleTo), input, target];
}

/**
 * Checks the size a rendered page really has (read from the PNG header) against its plan and the running
 * total of pixels already accepted for this document. Returns the new total. Orientation is ignored: only the
 * longer and the shorter side are compared. Throws `ocr_too_large` for a page larger than planned, for example
 * a media box rendered where the crop box was planned, or for a total over `maxTotalPixels`.
 */
export function checkRenderedPage(
  rendered: { width: number; height: number },
  plan: PagePlan,
  pixelsSoFar: number,
  limits: Pick<OcrLimits, "maxTotalPixels">,
): number {
  const long = Math.max(rendered.width, rendered.height);
  const short = Math.min(rendered.width, rendered.height);
  if (long > plan.maxLongPx || short > plan.maxShortPx || rendered.width * rendered.height > plan.pixels) throw new OcrError("ocr_too_large");
  const total = pixelsSoFar + rendered.width * rendered.height;
  if (total > limits.maxTotalPixels) throw new OcrError("ocr_too_large");
  return total;
}
