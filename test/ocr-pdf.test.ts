/**
 * Tests of `pdfinfo` output parsing and the pre-render page planning. Synthetic strings only.
 */
import { describe, expect, it } from "vitest";
import { OcrError, type OcrErrorCode } from "../src/attachments/ocr-errors.js";
import { checkRenderedPage, parsePdfInfo, planPage, renderArgs } from "../src/attachments/ocr-pdf.js";

function codeOf(fn: () => unknown): OcrErrorCode {
  try {
    fn();
  } catch (err) {
    if (err instanceof OcrError) return err.code;
    throw err;
  }
  throw new Error("expected an OcrError");
}

const sizeLines = (n: number): string =>
  Array.from({ length: n }, (_, i) => `Page ${String(i + 1).padStart(4)} size: 595.276 x 841.89 pts (A4)\nPage ${String(i + 1).padStart(4)} rot:  0`).join("\n");

describe("parsePdfInfo", () => {
  it("reads the page count when no page range was asked for", () => {
    const out = "Title:          x\nPages:          7\nEncrypted:      no\nPage size:      612 x 792 pts (letter)\nFile size:      10 bytes\n";
    expect(parsePdfInfo(out, 0)).toEqual({ pages: 7, sizes: [] });
  });

  it("reads one size per requested page, clamped to the page count", () => {
    const out = `Pages:          3\nEncrypted:      no\n${sizeLines(3)}\nFile size:      10 bytes\n`;
    expect(parsePdfInfo(out, 5).sizes).toEqual([
      { widthPts: 595.276, heightPts: 841.89 },
      { widthPts: 595.276, heightPts: 841.89 },
      { widthPts: 595.276, heightPts: 841.89 },
    ]);
    const long = `Pages:          30\n${sizeLines(5)}\n`;
    expect(parsePdfInfo(long, 5)).toMatchObject({ pages: 30 });
    expect(parsePdfInfo(long, 5).sizes).toHaveLength(5);
  });

  it("is not fooled by metadata that imitates a Pages line or page sizes", () => {
    // Title is attacker-controlled and can contain line breaks. Only what follows the last `Pages:` counts.
    const out = [
      "Title:          harmless",
      "Pages:          1",
      "Page    1 size: 10 x 10 pts",
      "Author:         x",
      "Pages:          40",
      "Encrypted:      no",
      sizeLines(2),
      "File size:      1 bytes",
    ].join("\n");
    const info = parsePdfInfo(out, 2);
    expect(info.pages).toBe(40);
    expect(info.sizes).toHaveLength(2);
    expect(info.sizes[0]).toEqual({ widthPts: 595.276, heightPts: 841.89 });
  });

  it.each([
    ["no Pages line", "Title: x\nEncrypted: no\n"],
    ["zero pages", "Pages:          0\n"],
    ["non-numeric pages", "Pages:          many\n"],
    ["a missing size line", `Pages:          3\n${sizeLines(2)}\n`],
    ["too many size lines", `Pages:          2\n${sizeLines(3)}\n`],
    ["out-of-order pages", "Pages:          2\nPage    2 size: 10 x 10 pts\nPage    1 size: 10 x 10 pts\n"],
    ["an unparsable size", "Pages:          1\nPage    1 size: wide x tall pts\n"],
    ["empty output", ""],
  ])("rejects %s", (_name, out) => {
    expect(codeOf(() => parsePdfInfo(out, 5))).toBe("ocr_invalid_input");
  });
});

describe("planPage", () => {
  const limits = { dpi: 200, maxDimension: 8000, maxPixelsPerPage: 16_000_000 };

  it("plans an A4 page at 200 dpi from the longest side", () => {
    expect(planPage({ widthPts: 595.276, heightPts: 841.89 }, limits)).toMatchObject({ scaleTo: 2339 });
    // Orientation does not matter: the longest side is what pdftoppm scales.
    expect(planPage({ widthPts: 841.89, heightPts: 595.276 }, limits).scaleTo).toBe(2339);
  });

  it("bounds the pixel count by the plan, with one pixel of rounding per side", () => {
    const plan = planPage({ widthPts: 595.276, heightPts: 841.89 }, limits);
    expect(plan.pixels).toBe((2339 + 1) * (1654 + 1));
  });

  it("records the largest long and short side a render of the plan may have", () => {
    expect(planPage({ widthPts: 595.276, heightPts: 841.89 }, limits)).toMatchObject({ maxLongPx: 2340, maxShortPx: 1655 });
    expect(planPage({ widthPts: 841.89, heightPts: 595.276 }, limits)).toMatchObject({ maxLongPx: 2340, maxShortPx: 1655 });
  });

  it("refuses a page whose rendering would exceed the pixel limit, before rendering", () => {
    // A1 at 200 dpi is about 6623 x 9362 pixels.
    expect(codeOf(() => planPage({ widthPts: 1683, heightPts: 2384 }, limits))).toBe("ocr_too_large");
    expect(codeOf(() => planPage({ widthPts: 1000, heightPts: 1000 }, { ...limits, maxPixelsPerPage: 1_000_000 }))).toBe("ocr_too_large");
  });

  it("refuses a page whose longest side exceeds the dimension limit even when few pixels result", () => {
    expect(codeOf(() => planPage({ widthPts: 20, heightPts: 3000 }, limits))).toBe("ocr_too_large");
  });

  it("refuses implausible page sizes", () => {
    expect(codeOf(() => planPage({ widthPts: 15000, heightPts: 10 }, limits))).toBe("ocr_too_large");
    for (const bad of [0, -5, Number.NaN]) {
      expect(codeOf(() => planPage({ widthPts: bad, heightPts: 100 }, limits))).toBe("ocr_invalid_input");
    }
  });

  it("plans a tiny page with at least one pixel", () => {
    expect(planPage({ widthPts: 0.01, heightPts: 0.01 }, limits).scaleTo).toBe(1);
  });
});

describe("renderArgs", () => {
  it("renders one page from its crop box at the planned size", () => {
    expect(renderArgs("/job/input.pdf", "/job/page", 3, 2339)).toEqual(["-png", "-gray", "-singlefile", "-cropbox", "-q", "-f", "3", "-l", "3", "-scale-to", "2339", "/job/input.pdf", "/job/page"]);
  });
});

describe("checkRenderedPage", () => {
  const limits = { dpi: 200, maxDimension: 8000, maxPixelsPerPage: 16_000_000 };
  const a4 = planPage({ widthPts: 595.276, heightPts: 841.89 }, limits);
  const budget = { maxTotalPixels: 64_000_000 };

  it("accepts the planned size, a smaller page, either orientation and the rounding pixel", () => {
    expect(checkRenderedPage({ width: 1654, height: 2339 }, a4, 0, budget)).toBe(1654 * 2339);
    expect(checkRenderedPage({ width: 2339, height: 1654 }, a4, 0, budget)).toBe(1654 * 2339);
    expect(checkRenderedPage({ width: 2340, height: 1655 }, a4, 0, budget)).toBe(2340 * 1655);
    expect(checkRenderedPage({ width: 100, height: 100 }, a4, 10, budget)).toBe(10_010);
  });

  it("refuses a page larger than planned on either side, even within the global limits", () => {
    // A media box rendered where the crop box was planned.
    expect(codeOf(() => checkRenderedPage({ width: 2778, height: 2778 }, a4, 0, budget))).toBe("ocr_too_large");
    expect(codeOf(() => checkRenderedPage({ width: 1654, height: 2341 }, a4, 0, budget))).toBe("ocr_too_large");
    expect(codeOf(() => checkRenderedPage({ width: 1656, height: 2339 }, a4, 0, budget))).toBe("ocr_too_large");
    // Square: the long side is within the plan, the short side is not.
    expect(codeOf(() => checkRenderedPage({ width: 2339, height: 2339 }, a4, 0, budget))).toBe("ocr_too_large");
  });

  it("refuses a page that takes the document over the pixel budget", () => {
    const small = { maxTotalPixels: 5_000_000 };
    expect(checkRenderedPage({ width: 1654, height: 2339 }, a4, 1_000_000, small)).toBe(1_000_000 + 1654 * 2339);
    expect(codeOf(() => checkRenderedPage({ width: 1654, height: 2339 }, a4, 1_200_000, small))).toBe("ocr_too_large");
  });
});
