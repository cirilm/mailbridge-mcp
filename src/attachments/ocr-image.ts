/**
 * Header-only inspection of the input before any tool sees it: what kind of file it is and how large an
 * image would be once decoded. Nothing here decodes pixels, runs a tool or touches the file system.
 *
 * Only the bytes decide the type; a declared media type is never trusted. Images with several frames or
 * pages are refused where the OCR engine would otherwise read them all (multi-page TIFF, animated WebP,
 * multi-frame GIF).
 */
import { OcrError } from "./ocr-errors.js";

export type OcrImageFormat = "png" | "jpeg" | "gif" | "bmp" | "webp" | "tiff";
export type OcrInputKind = "pdf" | OcrImageFormat;

export interface OcrImageInfo {
  format: OcrImageFormat;
  width: number;
  height: number;
}

/** Media types the tool layer can use to decide whether OCR is worth offering. Detection itself uses the bytes. */
const OCR_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/pdf",
  "application/x-pdf",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/pjpeg",
  "image/gif",
  "image/bmp",
  "image/x-ms-bmp",
  "image/webp",
  "image/tiff",
]);

export function isOcrMimeType(mimeType: string): boolean {
  return OCR_MIME_TYPES.has(mimeType.split(";")[0]?.trim().toLowerCase() ?? "");
}

const PDF_SEARCH_BYTES = 1024;
/** Largest image side a header may declare before it is refused as corrupt (a 31-bit value). */
const MAX_DECLARED_SIDE = 0x7fffffff;

/** The input kind from the leading bytes, or undefined when it is neither a PDF nor a supported image. */
export function detectOcrKind(bytes: Uint8Array): OcrInputKind | undefined {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return "png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a") return "gif";
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "bmp";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "webp";
  if (b.length >= 4 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a))) {
    return "tiff";
  }
  const head = ascii(b, 0, Math.min(b.length, PDF_SEARCH_BYTES));
  if (head.includes("%PDF-")) return "pdf";
  return undefined;
}

function ascii(b: Uint8Array, start: number, end: number): string {
  if (b.length < end) return "";
  let out = "";
  for (let i = start; i < end; i += 1) out += String.fromCharCode(b[i] as number);
  return out;
}

const u16le = (b: Uint8Array, o: number): number => (b[o] as number) | ((b[o + 1] as number) << 8);
const u16be = (b: Uint8Array, o: number): number => ((b[o] as number) << 8) | (b[o + 1] as number);
const u32le = (b: Uint8Array, o: number): number => ((b[o] as number) | ((b[o + 1] as number) << 8) | ((b[o + 2] as number) << 16) | ((b[o + 3] as number) << 24)) >>> 0;
const u32be = (b: Uint8Array, o: number): number => (((b[o] as number) << 24) | ((b[o + 1] as number) << 16) | ((b[o + 2] as number) << 8) | (b[o + 3] as number)) >>> 0;

function checked(format: OcrImageFormat, width: number, height: number): OcrImageInfo {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > MAX_DECLARED_SIDE || height > MAX_DECLARED_SIDE) {
    throw new OcrError("ocr_invalid_input");
  }
  return { format, width, height };
}

function need(bytes: Uint8Array, length: number): void {
  if (bytes.length < length) throw new OcrError("ocr_invalid_input");
}

/**
 * The format and pixel size an image declares in its header. Throws `ocr_invalid_input` for a truncated or
 * implausible header and `ocr_unsupported` for a variant OCR refuses. The result is what the file claims, so
 * callers apply their limits to it before handing the file to a decoder.
 */
export function readImageInfo(bytes: Uint8Array, format: OcrImageFormat): OcrImageInfo {
  switch (format) {
    case "png":
      return readPng(bytes);
    case "jpeg":
      return readJpeg(bytes);
    case "gif":
      return readGif(bytes);
    case "bmp":
      return readBmp(bytes);
    case "webp":
      return readWebp(bytes);
    case "tiff":
      return readTiff(bytes);
  }
}

function readPng(b: Uint8Array): OcrImageInfo {
  need(b, 24);
  if (u32be(b, 8) !== 13 || ascii(b, 12, 16) !== "IHDR") throw new OcrError("ocr_invalid_input");
  return checked("png", u32be(b, 16), u32be(b, 20));
}

function readJpeg(b: Uint8Array): OcrImageInfo {
  let offset = 2;
  while (offset + 4 <= b.length) {
    if (b[offset] !== 0xff) throw new OcrError("ocr_invalid_input");
    let marker = b[offset + 1] as number;
    offset += 2;
    while (marker === 0xff && offset < b.length) {
      // Fill bytes before a marker.
      marker = b[offset] as number;
      offset += 1;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // no length
    if (marker === 0xd9 || marker === 0xda) throw new OcrError("ocr_invalid_input"); // end or scan before any frame header
    need(b, offset + 2);
    const length = u16be(b, offset);
    if (length < 2) throw new OcrError("ocr_invalid_input");
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      need(b, offset + 7);
      if (length < 8) throw new OcrError("ocr_invalid_input");
      return checked("jpeg", u16be(b, offset + 5), u16be(b, offset + 3));
    }
    offset += length;
  }
  throw new OcrError("ocr_invalid_input");
}

/** Walks data sub-blocks (a size byte, that many bytes, ... ended by a zero size) and returns the offset after them. */
function skipSubBlocks(b: Uint8Array, start: number): number {
  let offset = start;
  for (;;) {
    need(b, offset + 1);
    const size = b[offset] as number;
    offset += 1;
    if (size === 0) return offset;
    need(b, offset + size);
    offset += size;
  }
}

/**
 * Walks the whole GIF structure: header, screen descriptor, colour tables, every extension and image block
 * with its data sub-blocks, up to the trailer, which must be the last byte. A single frame is accepted; a
 * second image descriptor is `ocr_unsupported` (the engine would decode every frame); a truncated stream,
 * a missing trailer, data after the trailer or an unknown block is `ocr_invalid_input`. LZW data itself is
 * not decoded, so a file with a well-formed structure but corrupt pixel data is left to the decoder.
 */
function readGif(b: Uint8Array): OcrImageInfo {
  need(b, 13);
  let width = u16le(b, 6);
  let height = u16le(b, 8);
  const flags = b[10] as number;
  let offset = 13 + (flags & 0x80 ? 3 * (1 << ((flags & 0x07) + 1)) : 0);
  need(b, offset);
  let frames = 0;
  for (;;) {
    need(b, offset + 1);
    const block = b[offset] as number;
    if (block === 0x3b) {
      offset += 1;
      break;
    }
    if (block === 0x21) {
      need(b, offset + 2);
      offset = skipSubBlocks(b, offset + 2); // introducer, label, then the data sub-blocks
    } else if (block === 0x2c) {
      if (frames > 0) throw new OcrError("ocr_unsupported"); // a second frame: animated or multi-image
      need(b, offset + 10);
      // The first image can declare more than the logical screen. Use the larger extent.
      const left = u16le(b, offset + 1);
      const top = u16le(b, offset + 3);
      width = Math.max(width, u16le(b, offset + 5), left + u16le(b, offset + 5));
      height = Math.max(height, u16le(b, offset + 7), top + u16le(b, offset + 7));
      const local = b[offset + 9] as number;
      offset += 10 + (local & 0x80 ? 3 * (1 << ((local & 0x07) + 1)) : 0);
      need(b, offset + 1);
      const minCodeSize = b[offset] as number;
      if (minCodeSize < 2 || minCodeSize > 8) throw new OcrError("ocr_invalid_input");
      offset = skipSubBlocks(b, offset + 1);
      frames += 1;
    } else {
      throw new OcrError("ocr_invalid_input"); // garbage where a block should start
    }
  }
  if (frames === 0 || offset !== b.length) throw new OcrError("ocr_invalid_input"); // no image, or data after the trailer
  return checked("gif", width, height);
}

function readBmp(b: Uint8Array): OcrImageInfo {
  need(b, 26);
  const headerSize = u32le(b, 14);
  if (headerSize === 12) return checked("bmp", u16le(b, 18), u16le(b, 20));
  if (headerSize < 40) throw new OcrError("ocr_invalid_input");
  need(b, 26);
  const width = u32le(b, 18) | 0; // signed
  const height = u32le(b, 22) | 0;
  if (width < 1 || height === 0 || height === -0x80000000) throw new OcrError("ocr_invalid_input");
  return checked("bmp", width, Math.abs(height));
}

function readWebp(b: Uint8Array): OcrImageInfo {
  need(b, 30);
  const chunk = ascii(b, 12, 16);
  if (chunk === "VP8 ") {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) throw new OcrError("ocr_invalid_input");
    return checked("webp", u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
  }
  if (chunk === "VP8L") {
    if (b[20] !== 0x2f) throw new OcrError("ocr_invalid_input");
    const bits = u32le(b, 21);
    return checked("webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === "VP8X") {
    if ((b[20] as number) & 0x02) throw new OcrError("ocr_unsupported"); // animation
    const width = 1 + ((b[24] as number) | ((b[25] as number) << 8) | ((b[26] as number) << 16));
    const height = 1 + ((b[27] as number) | ((b[28] as number) << 8) | ((b[29] as number) << 16));
    return checked("webp", width, height);
  }
  throw new OcrError("ocr_invalid_input");
}

function readTiff(b: Uint8Array): OcrImageInfo {
  need(b, 8);
  const little = b[0] === 0x49;
  const u16 = (o: number): number => (little ? u16le(b, o) : u16be(b, o));
  const u32 = (o: number): number => (little ? u32le(b, o) : u32be(b, o));
  const ifd = u32(4);
  if (ifd < 8 || ifd + 2 > b.length) throw new OcrError("ocr_invalid_input");
  const count = u16(ifd);
  if (count === 0 || ifd + 2 + count * 12 + 4 > b.length) throw new OcrError("ocr_invalid_input");

  let width: number | undefined;
  let height: number | undefined;
  for (let i = 0; i < count; i += 1) {
    const entry = ifd + 2 + i * 12;
    const tag = u16(entry);
    if (tag !== 256 && tag !== 257) continue;
    const type = u16(entry + 2);
    if (u32(entry + 4) !== 1) throw new OcrError("ocr_invalid_input");
    let value: number;
    if (type === 3) value = u16(entry + 8); // SHORT, left-justified in the value field
    else if (type === 4) value = u32(entry + 8); // LONG
    else throw new OcrError("ocr_invalid_input");
    if (tag === 256) width = value;
    else height = value;
  }
  if (width === undefined || height === undefined) throw new OcrError("ocr_invalid_input");
  // A second directory is a second page, and the engine would read them all.
  if (u32(ifd + 2 + count * 12) !== 0) throw new OcrError("ocr_unsupported");
  return checked("tiff", width, height);
}

const EXTENSIONS: Readonly<Record<OcrImageFormat, string>> = {
  png: "png",
  jpeg: "jpg",
  gif: "gif",
  bmp: "bmp",
  webp: "webp",
  tiff: "tif",
};

/** The file extension used for the input file. Never `.txt`, which the engine would read as a list of images. */
export function imageExtension(format: OcrImageFormat): string {
  return EXTENSIONS[format];
}
