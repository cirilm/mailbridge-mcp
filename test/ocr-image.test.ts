/**
 * Tests of the header-only input checks of offline OCR: type detection from bytes and declared image size.
 * All inputs are synthetic headers.
 */
import { describe, expect, it } from "vitest";
import { OcrError, type OcrErrorCode } from "../src/attachments/ocr-errors.js";
import { detectOcrKind, imageExtension, isOcrMimeType, readImageInfo, type OcrImageFormat } from "../src/attachments/ocr-image.js";
import { bmp, gif, jpeg, pdf, png, tiff, webp } from "./ocr-fixtures.js";

function codeOf(fn: () => unknown): OcrErrorCode {
  try {
    fn();
  } catch (err) {
    if (err instanceof OcrError) return err.code;
    throw err;
  }
  throw new Error("expected an OcrError");
}

describe("detectOcrKind", () => {
  it.each([
    ["png", png(10, 10)],
    ["jpeg", jpeg(10, 10)],
    ["gif", gif(10, 10)],
    ["bmp", bmp(10, 10)],
    ["webp", webp("VP8L", 10, 10)],
    ["tiff", tiff(10, 10)],
    ["tiff", tiff(10, 10, { bigEndian: true })],
    ["pdf", pdf()],
  ])("recognises %s from its bytes", (kind, bytes) => {
    expect(detectOcrKind(bytes)).toBe(kind);
  });

  it("finds the PDF marker within the first kilobyte only", () => {
    expect(detectOcrKind(Buffer.concat([Buffer.alloc(900, 0x20), Buffer.from("%PDF-1.7")]))).toBe("pdf");
    expect(detectOcrKind(Buffer.concat([Buffer.alloc(1100, 0x20), Buffer.from("%PDF-1.7")]))).toBeUndefined();
  });

  it.each([
    ["empty", Buffer.alloc(0)],
    ["text", Buffer.from("hello world")],
    ["html", Buffer.from("<html><body>hi</body></html>")],
    ["zip", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])],
    ["svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ["bigtiff", Buffer.from([0x49, 0x49, 0x2b, 0x00, 8, 0, 0, 0])],
    ["short png signature", Buffer.from([0x89, 0x50, 0x4e, 0x47])],
  ])("does not accept %s", (_name, bytes) => {
    expect(detectOcrKind(bytes)).toBeUndefined();
  });

  it("decides by content, not by a declared type", () => {
    expect(isOcrMimeType("image/png")).toBe(true);
    expect(isOcrMimeType("Application/PDF; charset=binary")).toBe(true);
    expect(isOcrMimeType("image/svg+xml")).toBe(false);
    expect(isOcrMimeType("text/plain")).toBe(false);
    // A PNG mislabelled as text is still a PNG for the detector.
    expect(detectOcrKind(png(5, 5))).toBe("png");
  });
});

describe("readImageInfo", () => {
  it.each<[OcrImageFormat, Buffer, number, number]>([
    ["png", png(1234, 567), 1234, 567],
    ["jpeg", jpeg(2480, 3508), 2480, 3508],
    ["gif", gif(300, 200), 300, 200],
    ["bmp", bmp(640, 480), 640, 480],
    ["webp", webp("VP8 ", 800, 600), 800, 600],
    ["webp", webp("VP8L", 801, 601), 801, 601],
    ["webp", webp("VP8X", 4000, 3000), 4000, 3000],
    ["tiff", tiff(1700, 2200), 1700, 2200],
    ["tiff", tiff(1700, 2200, { bigEndian: true }), 1700, 2200],
    ["tiff", tiff(1700, 2200, { types: [4, 3] }), 1700, 2200],
  ])("reads the declared size of %s", (format, bytes, width, height) => {
    expect(readImageInfo(bytes, format)).toEqual({ format, width, height });
  });

  it("reads a bottom-up BMP (negative height) as its absolute size", () => {
    expect(readImageInfo(bmp(100, -50), "bmp")).toEqual({ format: "bmp", width: 100, height: 50 });
  });

  it("uses the larger of a GIF's screen and first image descriptor", () => {
    expect(readImageInfo(gif(10, 10, 60000, 50000), "gif")).toEqual({ format: "gif", width: 60000, height: 50000 });
  });

  it("finds the JPEG frame header after other segments", () => {
    const comment = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x06]), Buffer.from("test")]);
    const base = jpeg(111, 222);
    const withComment = Buffer.concat([base.subarray(0, 2), comment, base.subarray(2)]);
    expect(readImageInfo(withComment, "jpeg")).toEqual({ format: "jpeg", width: 111, height: 222 });
  });

  it.each<[string, OcrImageFormat, Buffer]>([
    ["truncated png", "png", png(10, 10).subarray(0, 20)],
    ["png without IHDR", "png", Buffer.concat([png(10, 10).subarray(0, 12), Buffer.from("XXXX"), png(10, 10).subarray(16)])],
    ["zero-width png", "png", png(0, 10)],
    ["png beyond 31 bits", "png", png(0x80000000, 10)],
    ["truncated jpeg", "jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])],
    ["jpeg with a scan before any frame", "jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0, 0])],
    ["jpeg with a bad marker", "jpeg", Buffer.from([0xff, 0xd8, 0x00, 0x00, 0x00, 0x00])],
    ["zero-height jpeg", "jpeg", jpeg(10, 0)],
    ["truncated gif", "gif", gif(10, 10).subarray(0, 8)],
    ["gif without an image", "gif", Buffer.concat([Buffer.from("GIF89a"), Buffer.from([10, 0, 10, 0, 0, 0, 0]), Buffer.from([0x3b])])],
    ["truncated bmp", "bmp", Buffer.from("BM")],
    ["bmp with a tiny header", "bmp", Buffer.concat([bmp(10, 10).subarray(0, 14), Buffer.from([8, 0, 0, 0]), Buffer.alloc(40)])],
    ["bmp with zero width", "bmp", bmp(0, 10)],
    ["truncated webp", "webp", webp("VP8L", 10, 10).subarray(0, 20)],
    ["webp with a bad lossy signature", "webp", Buffer.concat([webp("VP8 ", 10, 10).subarray(0, 23), Buffer.from([0, 0, 0]), webp("VP8 ", 10, 10).subarray(26)])],
    ["webp with an unknown chunk", "webp", Buffer.concat([webp("VP8L", 10, 10).subarray(0, 12), Buffer.from("ZZZZ"), webp("VP8L", 10, 10).subarray(16)])],
    ["tiff pointing outside the file", "tiff", Buffer.concat([tiff(10, 10).subarray(0, 4), Buffer.from([0xff, 0xff, 0, 0]), tiff(10, 10).subarray(8)])],
    ["tiff with a bad field type", "tiff", tiff(10, 10, { types: [5, 5] })],
    ["tiff without dimensions", "tiff", Buffer.concat([tiff(10, 10).subarray(0, 10), Buffer.alloc(24), Buffer.alloc(4)])],
  ])("rejects %s as invalid input", (_name, format, bytes) => {
    expect(codeOf(() => readImageInfo(bytes, format))).toBe("ocr_invalid_input");
  });

  it("refuses variants the engine would expand into many images", () => {
    expect(codeOf(() => readImageInfo(tiff(10, 10, { nextIfd: 100 }), "tiff"))).toBe("ocr_unsupported");
    expect(codeOf(() => readImageInfo(webp("VP8X", 10, 10, true), "webp"))).toBe("ocr_unsupported");
  });

  it("never uses `.txt` as an input extension", () => {
    for (const format of ["png", "jpeg", "gif", "bmp", "webp", "tiff"] as const) {
      expect(imageExtension(format)).not.toBe("txt");
      expect(imageExtension(format)).toMatch(/^[a-z]+$/);
    }
  });
});
