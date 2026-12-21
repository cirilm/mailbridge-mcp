/**
 * Optional tests against the real preinstalled tools. They are skipped unless `tesseract`, `pdfinfo` and
 * `pdftoppm` are installed in the standard system directories AND `OCR_TEST_TESSDATA_DIR` names a local
 * directory with `eng.traineddata`. Nothing is installed or downloaded by these tests, and no private or
 * live document is read: every document is generated here (see `ocr-real-fixtures.ts`).
 *
 * What they check:
 * - recognition of KNOWN text, in an image, a multi-page PDF, rotated pages (0, 90, 180, 270 degrees) and a
 *   page whose crop box is far smaller than its media box;
 * - the Poppler flags the service uses (`renderArgs`: `-singlefile`, `-cropbox`, `-scale-to`, `-f/-l`), by
 *   running `pdfinfo` and `pdftoppm` directly and comparing the rendered PNG with the page plan;
 * - truncation by `maxPages`, cleanup of the job directories, and a fixed error for a broken file.
 *
 * The block-font text is drawn large and plain, so these tests expect exact words back from Tesseract, but
 * a different Tesseract or language-data build may still misread one; compare with the raw output before
 * suspecting the service. For example, raw Tesseract 5.3.0 reads the block-font word SCAN as SCAM, so the
 * fixtures use PAGE instead. They could not be run where the tools are missing, and are then reported skipped.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OcrError, createOcrService, spawnRunner } from "../src/attachments/ocr.js";
import { readImageInfo } from "../src/attachments/ocr-image.js";
import { DEFAULT_SEARCH_DIRS } from "../src/attachments/ocr-limits.js";
import { checkRenderedPage, parsePdfInfo, planPage, renderArgs } from "../src/attachments/ocr-pdf.js";
import { FONT_CHARACTERS, blankPdf, blankPng, pdfWithText, pngWithText, textAreaPoints, textCells } from "./ocr-real-fixtures.js";

const tessdataDir = process.env.OCR_TEST_TESSDATA_DIR;
const toolPath = (name: string): string | undefined => DEFAULT_SEARCH_DIRS.map((dir) => join(dir, name)).find((path) => existsSync(path));
const toolsPresent = ["tesseract", "pdfinfo", "pdftoppm"].every((name) => toolPath(name) !== undefined);
const runnable = toolsPresent && tessdataDir !== undefined && existsSync(join(tessdataDir, "eng.traineddata"));

/** Whitespace-collapsed upper case, so that line breaks and case do not matter when looking for words. */
const words = (text: string): string => text.replace(/\s+/g, " ").trim().toUpperCase();

// Four pages, each upright when displayed: unrotated, then rotated 90, 180 and 270 degrees by /Rotate.
const ROTATED = [
  { text: "HELLO", rotate: 0 },
  { text: "WORLD", rotate: 90 },
  { text: "PAGE", rotate: 180 },
  { text: "TEST", rotate: 270 },
] as const;

describe("synthetic OCR documents", () => {
  it("draw only letters the block font has, as non-empty ink", () => {
    for (const text of ["HELLO", "WORLD", "PAGE", "TEST", "PAGE TEST", "GOLD"]) {
      expect([...text].every((character) => FONT_CHARACTERS.includes(character))).toBe(true);
      expect(textCells(text).flat().some(Boolean)).toBe(true);
    }
  });

  it("produce a PNG whose header and pixels match the text", () => {
    const png = pngWithText("HELLO", 12, 60);
    const info = readImageInfo(png, "png");
    expect(info).toEqual({ format: "png", width: 29 * 12 + 120, height: 7 * 12 + 120 });
    const idat = png.indexOf("IDAT", 0, "latin1");
    const length = png.readUInt32BE(idat - 4);
    const raw = inflateSync(png.subarray(idat + 4, idat + 4 + length));
    expect(raw.length).toBe((1 + info.width) * info.height);
    const ink = [...raw].filter((value, index) => index % (1 + info.width) !== 0 && value === 0).length;
    expect(ink).toBeGreaterThan(5000);
    expect(blankPng(16).length).toBeGreaterThan(40);
  });

  it("produce a well-formed PDF: exact xref offsets, page count, rotation and crop box", () => {
    const bytes = pdfWithText([...ROTATED, { text: "HELLO", cropFromMediaBox: 1500 }]);
    const text = bytes.toString("latin1");
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 5)).toBe("xref\n");
    const entries = text.slice(startxref).match(/^(\d{10}) 00000 n $/gm) ?? [];
    expect(entries).toHaveLength(2 + 2 * 5);
    entries.forEach((entry, index) => {
      expect(text.slice(Number(entry.slice(0, 10))).startsWith(`${index + 1} 0 obj\n`)).toBe(true);
    });
    expect(text).toContain("/Count 5");
    for (const rotate of [0, 90, 180, 270]) expect(text).toContain(`/Rotate ${rotate}`);
    expect(text).toContain("/MediaBox [0 0 1500 1500] /CropBox [0 0 ");
    expect(textAreaPoints("HELLO")).toEqual({ width: 29 * 5 + 48, height: 7 * 5 + 48 });
    expect(blankPdf().toString("latin1")).toContain("%%EOF");
  });
});

describe.skipIf(!runnable)("offline OCR with the real tools", () => {
  let tempDir = "";
  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ocr-real-")); // created only when the suite actually runs
  });
  afterAll(() => rmSync(tempDir, { recursive: true, force: true }));
  const service = (maxPages = 5) =>
    createOcrService({ tessdataDir: tessdataDir as string, languages: ["eng"], tempDir, limits: { maxPages, timeoutMs: 30_000, deadlineMs: 120_000 } });
  const jobDirs = (): string[] => readdirSync(tempDir);

  /** Runs one of the real Poppler tools directly with the production runner. */
  async function poppler(name: "pdfinfo" | "pdftoppm", args: string[]): Promise<string> {
    const out = await spawnRunner({
      file: toolPath(name) as string,
      args,
      cwd: tempDir,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C", HOME: tempDir, TMPDIR: tempDir },
      timeoutMs: 30_000,
      maxStdoutBytes: 256 * 1024,
      maxStderrBytes: 16 * 1024,
    });
    expect(out.exitCode).toBe(0);
    return out.stdout.toString("utf8");
  }

  it("reports itself ready", async () => {
    expect(await service().status()).toEqual({ ready: true, missing: [] });
  });

  it("reads a blank image and a blank one-page PDF without text", async () => {
    const image = await service().recognize({ bytes: blankPng(128) });
    expect(image).toMatchObject({ format: "png", pagesTotal: 1, pagesProcessed: 1, truncated: false });
    expect(words(image.text)).toBe("");
    const document = await service().recognize({ bytes: blankPdf() });
    expect(document).toMatchObject({ format: "pdf", pagesTotal: 1, pagesProcessed: 1, truncated: false });
    expect(jobDirs()).toEqual([]);
  });

  it("reads known text from an image", async () => {
    const out = await service().recognize({ bytes: pngWithText("PAGE TEST") });
    expect(out).toMatchObject({ format: "png", pagesTotal: 1, pagesProcessed: 1, truncated: false });
    expect(words(out.text)).toContain("PAGE TEST");
    expect(jobDirs()).toEqual([]);
  });

  it("reads known text from every page of a multi-page PDF, in order", async () => {
    const bytes = pdfWithText([{ text: "HELLO" }, { text: "WORLD" }, { text: "PAGE" }]);
    const out = await service(5).recognize({ bytes });
    expect(out).toMatchObject({ format: "pdf", pagesTotal: 3, pagesProcessed: 3, truncated: false });
    const text = words(out.text);
    expect(text).toContain("HELLO");
    expect(text).toContain("WORLD");
    expect(text).toContain("PAGE");
    expect(text.indexOf("HELLO")).toBeLessThan(text.indexOf("WORLD"));
    expect(text.indexOf("WORLD")).toBeLessThan(text.indexOf("PAGE"));
    expect(jobDirs()).toEqual([]);
  });

  it("reads only maxPages of a longer PDF and marks the result truncated", async () => {
    const bytes = pdfWithText([{ text: "HELLO" }, { text: "WORLD" }, { text: "PAGE" }]);
    const out = await service(2).recognize({ bytes });
    expect(out).toMatchObject({ pagesTotal: 3, pagesProcessed: 2, truncated: true });
    const text = words(out.text);
    expect(text).toContain("HELLO");
    expect(text).toContain("WORLD");
    expect(text).not.toContain("PAGE");
    expect(jobDirs()).toEqual([]);
  });

  it("reads upright text from pages rotated by 0, 90, 180 and 270 degrees", async () => {
    const out = await service(4).recognize({ bytes: pdfWithText(ROTATED) });
    expect(out).toMatchObject({ pagesTotal: 4, pagesProcessed: 4, truncated: false });
    const text = words(out.text);
    for (const page of ROTATED) expect(text, `page rotated ${page.rotate}`).toContain(page.text);
    expect(jobDirs()).toEqual([]);
  });

  it("reads a page whose crop box is far smaller than its media box (the -cropbox flag)", async () => {
    // The media box is 1500 x 1500 pt. A render of the whole media box would be about 4167 px square, far
    // beyond the crop-sized plan, and the service would refuse it as larger than planned.
    const out = await service().recognize({ bytes: pdfWithText([{ text: "HELLO", cropFromMediaBox: 1500 }]) });
    expect(out).toMatchObject({ pagesTotal: 1, pagesProcessed: 1, truncated: false });
    expect(words(out.text)).toContain("HELLO");
    expect(jobDirs()).toEqual([]);
  });

  describe("the Poppler flags, run directly", () => {
    const limits = { dpi: 200, maxDimension: 8000, maxPixelsPerPage: 16_000_000, maxTotalPixels: 64_000_000 };
    const documents: Array<[string, Buffer]> = [
      ["rotated pages", pdfWithText(ROTATED)],
      ["a cropped page", pdfWithText([{ text: "HELLO", cropFromMediaBox: 1500 }])],
    ];

    it.each(documents)("renders every page of %s within its plan, with the long side at the scale", async (_name, bytes) => {
      const input = join(tempDir, "contract.pdf");
      writeFileSync(input, bytes);
      try {
        const pages = Number(/^Pages:\s+(\d+)/m.exec(await poppler("pdfinfo", [input]))?.[1]);
        const info = parsePdfInfo(await poppler("pdfinfo", ["-f", "1", "-l", String(pages), input]), pages);
        expect(info.sizes).toHaveLength(pages);
        let total = 0;
        for (const [index, size] of info.sizes.entries()) {
          const plan = planPage(size, limits);
          const target = join(tempDir, `contract-${index}`);
          await poppler("pdftoppm", renderArgs(input, target, index + 1, plan.scaleTo));
          const header = readFileSync(`${target}.png`).subarray(0, 24);
          const rendered = readImageInfo(header, "png");
          expect(Math.max(rendered.width, rendered.height), `page ${index + 1} long side`).toBeGreaterThanOrEqual(plan.scaleTo - 1);
          total = checkRenderedPage(rendered, plan, total, limits); // throws when larger than planned
        }
      } finally {
        for (const name of readdirSync(tempDir)) if (name.startsWith("contract")) rmSync(join(tempDir, name), { force: true });
      }
    });

    it("applies page rotation and the crop box when rendering", async () => {
      const input = join(tempDir, "contract-shape.pdf");
      writeFileSync(input, pdfWithText([{ text: "HELLO" }, { text: "HELLO", rotate: 90 }, { text: "HELLO", cropFromMediaBox: 1500 }]));
      try {
        const sizeOf = async (page: number): Promise<{ width: number; height: number }> => {
          const target = join(tempDir, `contract-shape-${page}`);
          await poppler("pdftoppm", renderArgs(input, target, page, 1000));
          return readImageInfo(readFileSync(`${target}.png`).subarray(0, 24), "png");
        };
        const upright = await sizeOf(1);
        const rotated = await sizeOf(2);
        const cropped = await sizeOf(3);
        const aspect = upright.width / upright.height;
        expect(aspect).toBeGreaterThan(1.5); // a wide text area
        // The /Rotate 90 page has a portrait media box; it is displayed landscape only if the rotation is applied.
        expect(Math.abs(rotated.width / rotated.height - aspect)).toBeLessThan(0.02);
        // The crop box has the aspect of the text area, not that of the square media box.
        expect(Math.abs(cropped.width / cropped.height - aspect)).toBeLessThan(0.02);
      } finally {
        for (const name of readdirSync(tempDir)) if (name.startsWith("contract")) rmSync(join(tempDir, name), { force: true });
      }
    });
  });

  it("refuses a file that only has an image header, with a fixed error, and cleans up", async () => {
    const broken = Buffer.concat([blankPng(128).subarray(0, 33), Buffer.alloc(64)]);
    await expect(service().recognize({ bytes: broken })).rejects.toBeInstanceOf(OcrError);
    expect(jobDirs()).toEqual([]);
  });
});
