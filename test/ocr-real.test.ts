/**
 * Optional test against the real preinstalled tools. It is skipped unless `tesseract`, `pdfinfo` and
 * `pdftoppm` are installed in the standard system directories AND `OCR_TEST_TESSDATA_DIR` names a local
 * directory with `eng.traineddata`. Nothing is installed or downloaded by this test.
 *
 * The documents are generated here: a blank PNG and a blank one-page PDF. They contain no text, so the test
 * checks the whole pipeline (limits, rendering, recognition, cleanup) rather than recognition quality.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OcrError, createOcrService } from "../src/attachments/ocr.js";
import { DEFAULT_SEARCH_DIRS } from "../src/attachments/ocr-limits.js";

const tessdataDir = process.env.OCR_TEST_TESSDATA_DIR;
const toolsPresent = ["tesseract", "pdfinfo", "pdftoppm"].every((name) => DEFAULT_SEARCH_DIRS.some((dir) => existsSync(join(dir, name))));
const runnable = toolsPresent && tessdataDir !== undefined && existsSync(join(tessdataDir, "eng.traineddata"));

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

function blankPng(size: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size, 0xff)]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function blankPdf(): Buffer {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

describe.skipIf(!runnable)("offline OCR with the real tools", () => {
  let tempDir = "";
  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ocr-real-")); // created only when the suite actually runs
  });
  afterAll(() => rmSync(tempDir, { recursive: true, force: true }));
  const service = () => createOcrService({ tessdataDir: tessdataDir as string, languages: ["eng"], tempDir, limits: { maxPages: 2, timeoutMs: 30_000, deadlineMs: 90_000 } });

  it("reports itself ready", async () => {
    expect(await service().status()).toEqual({ ready: true, missing: [] });
  });

  it("reads a blank image", async () => {
    const out = await service().recognize({ bytes: blankPng(128) });
    expect(out).toMatchObject({ format: "png", pagesTotal: 1, pagesProcessed: 1, truncated: false });
    expect(typeof out.text).toBe("string");
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it("reads a blank one-page PDF through pdfinfo, pdftoppm and tesseract", async () => {
    const out = await service().recognize({ bytes: blankPdf() });
    expect(out).toMatchObject({ format: "pdf", pagesTotal: 1, pagesProcessed: 1, truncated: false });
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it("refuses a file that only has an image header, with a fixed error, and cleans up", async () => {
    const broken = Buffer.concat([blankPng(128).subarray(0, 33), Buffer.alloc(64)]);
    await expect(service().recognize({ bytes: broken })).rejects.toBeInstanceOf(OcrError);
    expect(readdirSync(tempDir)).toEqual([]);
  });
});
