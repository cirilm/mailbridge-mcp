/**
 * Tests of the header-only input checks of offline OCR: type detection from bytes and declared image size.
 * All inputs are synthetic headers.
 */
import { describe, expect, it } from "vitest";
import { OcrError, type OcrErrorCode } from "../src/attachments/ocr-errors.js";
import { detectOcrKind, imageExtension, isOcrMimeType, readImageInfo, type OcrImageFormat } from "../src/attachments/ocr-image.js";
import { bmp, gif, gifExtension, jpeg, pdf, png, tiff, webp } from "./ocr-fixtures.js";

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

  it("uses the first image's offset when it reaches past the screen", () => {
    const shifted = gif(10, 10, 20, 20);
    shifted.writeUInt16LE(5000, shifted.indexOf(0x2c, 13) + 1); // left offset of the first image
    expect(readImageInfo(shifted, "gif")).toEqual({ format: "gif", width: 5020, height: 20 });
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

describe("readImageInfo for GIF", () => {
  const info = (bytes: Buffer): unknown => readImageInfo(bytes, "gif");

  it("accepts a complete single-frame GIF with colour tables and every kind of extension", () => {
    const extensions = [
      gifExtension(0xf9, Buffer.from([0, 0, 0, 0])),
      gifExtension(0xfe, Buffer.from("a comment")),
      gifExtension(0xff, Buffer.from("NETSCAPE2.0"), Buffer.from([1, 0, 0])),
      gifExtension(0x01, Buffer.alloc(12), Buffer.from("text")),
    ];
    expect(info(gif(30, 20, 30, 20, { globalTable: 3, localTable: 2, extensions }))).toEqual({ format: "gif", width: 30, height: 20 });
    expect(info(gif(30, 20, 30, 20, { globalTable: 7 }))).toEqual({ format: "gif", width: 30, height: 20 });
    expect(info(gif(30, 20, 30, 20, { extensions: [] }))).toEqual({ format: "gif", width: 30, height: 20 });
  });

  it("accepts an extension between the frame and the trailer", () => {
    const complete = gif(30, 20);
    const withTail = Buffer.concat([complete.subarray(0, complete.length - 1), gifExtension(0xfe, Buffer.from("end")), Buffer.from([0x3b])]);
    expect(info(withTail)).toEqual({ format: "gif", width: 30, height: 20 });
  });

  it("refuses a second frame as unsupported, however the file ends afterwards", () => {
    for (const frames of [2, 3]) expect(codeOf(() => readImageInfo(gif(30, 20, 30, 20, { frames }), "gif"))).toBe("ocr_unsupported");
    expect(codeOf(() => readImageInfo(gif(30, 20, 30, 20, { frames: 2, trailer: false }), "gif"))).toBe("ocr_unsupported");
    // The second frame hides behind a long extension chain and a local colour table.
    const hidden = gif(30, 20, 30, 20, { frames: 2, localTable: 7, extensions: [gifExtension(0xfe, Buffer.alloc(255, 0x41))] });
    expect(codeOf(() => readImageInfo(hidden, "gif"))).toBe("ocr_unsupported");
  });

  it("refuses every truncation of a complete GIF as invalid input", () => {
    const complete = gif(30, 20, 30, 20, { globalTable: 1, localTable: 1, extensions: [gifExtension(0xfe, Buffer.from("hi")), gifExtension(0xf9, Buffer.from([0, 0, 0, 0]))] });
    expect(info(complete)).toEqual({ format: "gif", width: 30, height: 20 });
    for (let length = 0; length < complete.length; length += 1) {
      expect(codeOf(() => readImageInfo(complete.subarray(0, length), "gif")), `cut at ${length}`).toBe("ocr_invalid_input");
    }
  });

  it("refuses a missing trailer, data after the trailer and trailing garbage", () => {
    expect(codeOf(() => readImageInfo(gif(30, 20, 30, 20, { trailer: false }), "gif"))).toBe("ocr_invalid_input");
    expect(codeOf(() => readImageInfo(gif(30, 20, 30, 20, { trailing: Buffer.from([0]) }), "gif"))).toBe("ocr_invalid_input");
    // A second GIF appended after the trailer is not read either.
    expect(codeOf(() => readImageInfo(gif(30, 20, 30, 20, { trailing: gif(30, 20) }), "gif"))).toBe("ocr_invalid_input");
  });

  it("refuses an unknown block, a bad LZW code size and an unterminated sub-block chain", () => {
    const complete = gif(30, 20);
    const frame = complete.indexOf(0x2c, 13);
    const unknownBlock = Buffer.from(complete);
    unknownBlock[frame] = 0x99;
    expect(codeOf(() => readImageInfo(unknownBlock, "gif"))).toBe("ocr_invalid_input");
    for (const size of [0, 1, 9, 255]) {
      const badCode = Buffer.from(complete);
      badCode[frame + 10] = size;
      expect(codeOf(() => readImageInfo(badCode, "gif")), `code size ${size}`).toBe("ocr_invalid_input");
    }
    const endless = Buffer.concat([complete.subarray(0, frame + 11), Buffer.from([0xff]), Buffer.alloc(10, 1)]);
    expect(codeOf(() => readImageInfo(endless, "gif"))).toBe("ocr_invalid_input");
  });

  it("refuses a GIF whose image has zero size", () => {
    expect(codeOf(() => readImageInfo(gif(0, 0, 0, 0), "gif"))).toBe("ocr_invalid_input");
  });
});
