/**
 * Shared fixtures of the OCR tests. Everything is synthetic: image files are headers plus padding (the module
 * only reads headers), the "tools" are empty executable files that the fake runner stands in for, and no
 * real OCR binary is started unless a test says so.
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { OcrConfig } from "../src/attachments/ocr-limits.js";
import type { OcrCommand, OcrCommandResult, OcrRunner } from "../src/attachments/ocr-runner.js";

export function be32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}
export function le16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
export function le32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

const pad = (b: Buffer, to = 64): Buffer => (b.length >= to ? b : Buffer.concat([b, Buffer.alloc(to - b.length)]));

export function png(width: number, height: number): Buffer {
  return pad(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), be32(13), Buffer.from("IHDR"), be32(width), be32(height), Buffer.from([8, 0, 0, 0, 0]), Buffer.alloc(4)]));
}

export function jpeg(width: number, height: number): Buffer {
  const jfif = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.from("JFIF\0"), Buffer.alloc(9)]);
  const sof = Buffer.concat([Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03]), Buffer.alloc(9)]);
  return pad(Buffer.concat([Buffer.from([0xff, 0xd8]), jfif, sof]));
}

export interface GifOptions {
  /** Image frames. Default 1. */
  frames?: number;
  /** Colour table sizes (`2 << n` entries) for the global and the first local table. Default: none. */
  globalTable?: number;
  localTable?: number;
  /** Extra extension blocks (comment, application, plain text) before the first frame. Default: a graphic control extension. */
  extensions?: Buffer[];
  /** Write the trailer. Default true. */
  trailer?: boolean;
  /** Bytes after the trailer. */
  trailing?: Buffer;
}

/** A complete, well-formed GIF structure (the LZW data is a few arbitrary bytes: the module never decodes pixels). */
export function gif(width: number, height: number, imageWidth = width, imageHeight = height, options: GifOptions = {}): Buffer {
  const global = options.globalTable;
  const screen = Buffer.concat([
    Buffer.from("GIF89a"),
    le16(width),
    le16(height),
    Buffer.from([global === undefined ? 0x00 : 0x80 | global, 0, 0]),
    global === undefined ? Buffer.alloc(0) : Buffer.alloc(3 * (2 << global), 0x11),
  ]);
  const gce = Buffer.from([0x21, 0xf9, 0x04, 0, 0, 0, 0, 0x00]); // graphic control extension
  const parts: Buffer[] = [screen, ...(options.extensions ?? [gce])];
  const local = options.localTable;
  for (let frame = 0; frame < (options.frames ?? 1); frame += 1) {
    parts.push(
      Buffer.concat([
        Buffer.from([0x2c]),
        le16(0),
        le16(0),
        le16(imageWidth),
        le16(imageHeight),
        Buffer.from([local === undefined || frame > 0 ? 0 : 0x80 | local]),
        local === undefined || frame > 0 ? Buffer.alloc(0) : Buffer.alloc(3 * (2 << local), 0x22),
        Buffer.from([2, 3, 0x4c, 0x01, 0x44, 0x00]), // LZW minimum code size, one data sub-block, terminator
      ]),
    );
  }
  if (options.trailer !== false) parts.push(Buffer.from([0x3b]));
  if (options.trailing) parts.push(options.trailing);
  return Buffer.concat(parts);
}

/** An extension block: introducer, label, data sub-blocks and the terminator. */
export function gifExtension(label: number, ...blocks: Buffer[]): Buffer {
  return Buffer.concat([Buffer.from([0x21, label]), ...blocks.map((block) => Buffer.concat([Buffer.from([block.length]), block])), Buffer.from([0])]);
}

export function bmp(width: number, height: number): Buffer {
  const header = Buffer.alloc(54);
  header.write("BM", 0, "latin1");
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  return header;
}

export function webp(kind: "VP8 " | "VP8L" | "VP8X", width: number, height: number, animated = false): Buffer {
  const b = Buffer.alloc(40);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(32, 4);
  b.write("WEBP", 8, "latin1");
  b.write(kind, 12, "latin1");
  if (kind === "VP8 ") {
    b[23] = 0x9d;
    b[24] = 0x01;
    b[25] = 0x2a;
    b.writeUInt16LE(width, 26);
    b.writeUInt16LE(height, 28);
  } else if (kind === "VP8L") {
    b[20] = 0x2f;
    b.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 21);
  } else {
    b[20] = animated ? 0x02 : 0;
    b.writeUIntLE(width - 1, 24, 3);
    b.writeUIntLE(height - 1, 27, 3);
  }
  return b;
}

export function tiff(width: number, height: number, options: { bigEndian?: boolean; nextIfd?: number; types?: [number, number] } = {}): Buffer {
  const big = options.bigEndian === true;
  const b = Buffer.alloc(8 + 2 + 2 * 12 + 4);
  const w16 = (v: number, o: number): void => void (big ? b.writeUInt16BE(v, o) : b.writeUInt16LE(v, o));
  const w32 = (v: number, o: number): void => void (big ? b.writeUInt32BE(v, o) : b.writeUInt32LE(v, o));
  b.write(big ? "MM" : "II", 0, "latin1");
  w16(42, 2);
  w32(8, 4);
  w16(2, 8);
  const [widthType, heightType] = options.types ?? [3, 4];
  const entry = (index: number, tag: number, type: number, value: number): void => {
    const o = 10 + index * 12;
    w16(tag, o);
    w16(type, o + 2);
    w32(1, o + 4);
    if (type === 3) w16(value, o + 8);
    else w32(value, o + 8);
  };
  entry(0, 256, widthType, width);
  entry(1, 257, heightType, height);
  w32(options.nextIfd ?? 0, 10 + 24);
  return b;
}

export function pdf(): Buffer {
  return Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
}

/** A temporary installation: fake executables, language data and a private temp directory. */
export interface FakeInstall {
  root: string;
  tempDir: string;
  tessdataDir: string;
  config: OcrConfig;
  /** Names of entries currently in the job temp directory. */
  jobDirs(): string[];
  cleanup(): void;
}

export function fakeInstall(overrides: Partial<OcrConfig> = {}, languages: string[] = ["eng", "deu"]): FakeInstall {
  const root = mkdtempSync(join(tmpdir(), "ocr-test-"));
  const bin = join(root, "bin");
  const tessdataDir = join(root, "tessdata");
  const tempDir = join(root, "tmp");
  for (const dir of [bin, tessdataDir, tempDir]) mkdirSync(dir, { mode: 0o755 });
  const binaries: Record<string, string> = {};
  for (const name of ["tesseract", "pdfinfo", "pdftoppm"]) {
    const path = join(bin, name);
    writeFileSync(path, "#!/bin/sh\nexit 1\n");
    chmodSync(path, 0o755);
    binaries[name] = path;
  }
  for (const language of languages) writeFileSync(join(tessdataDir, `${language}.traineddata`), "synthetic language data");
  const config: OcrConfig = {
    tessdataDir,
    languages,
    binaries,
    tempDir,
    searchDirs: [bin],
    ...overrides,
  };
  return {
    root,
    tempDir,
    tessdataDir,
    config,
    jobDirs: () => readdirSync(tempDir),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export interface RecordedCall {
  tool: string;
  command: OcrCommand;
}

export interface FakeTools {
  /** Pages and sizes `pdfinfo` reports. Default: three A4 pages. */
  pages?: number;
  size?: { width: number; height: number } | ((page: number) => { width: number; height: number });
  /** Text per tesseract call, in call order. Default: `text <n>`. */
  texts?: (call: number) => string | Buffer;
  /** Pixel size of the PNG the fake `pdftoppm` writes. Default: from `-scale-to` with the page aspect ratio. */
  rendered?: (page: number, scaleTo: number) => { width: number; height: number };
  /** Overrides that fully replace a tool's behavior. */
  override?: Partial<Record<"pdfinfo" | "pdftoppm" | "tesseract", (command: OcrCommand, call: number) => Promise<OcrCommandResult> | OcrCommandResult>>;
}

export const result = (stdout: string | Buffer = "", exitCode: number | null = 0, stdoutOverflow = false): OcrCommandResult => ({
  exitCode,
  stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
  stdoutOverflow,
  stderr: Buffer.alloc(0),
});

/** A runner that stands in for the three tools and records every call. */
export function fakeRunner(tools: FakeTools = {}): { runner: OcrRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const counts: Record<string, number> = {};
  const sizeOf = (page: number): { width: number; height: number } => {
    const s = tools.size ?? { width: 595.276, height: 841.89 };
    return typeof s === "function" ? s(page) : s;
  };

  const runner: OcrRunner = async (command) => {
    const tool = basename(command.file);
    calls.push({ tool, command });
    counts[tool] = (counts[tool] ?? 0) + 1;
    const call = counts[tool] as number;
    const override = tools.override?.[tool as "pdfinfo"];
    if (override) return override(command, call);

    if (tool === "pdfinfo") {
      const pages = tools.pages ?? 3;
      const lines = ["Title:          imitation", "Producer:       synthetic", `Pages:          ${pages}`, "Encrypted:      no"];
      const fIndex = command.args.indexOf("-f");
      if (fIndex < 0) {
        const s = sizeOf(1);
        lines.push(`Page size:      ${s.width} x ${s.height} pts (A4)`);
      } else {
        const last = Number(command.args[command.args.indexOf("-l") + 1]);
        for (let page = 1; page <= Math.min(pages, last); page += 1) {
          const s = sizeOf(page);
          lines.push(`Page ${String(page).padStart(4)} size: ${s.width} x ${s.height} pts (A4)`, `Page ${String(page).padStart(4)} rot:  0`);
        }
      }
      lines.push("File size:      1234 bytes", "PDF version:    1.4");
      return result(lines.join("\n") + "\n");
    }

    if (tool === "pdftoppm") {
      const page = Number(command.args[command.args.indexOf("-f") + 1]);
      const scaleTo = Number(command.args[command.args.indexOf("-scale-to") + 1]);
      const target = command.args[command.args.length - 1] as string;
      const s = sizeOf(page);
      const aspect = Math.min(s.width, s.height) / Math.max(s.width, s.height);
      const dims = tools.rendered?.(page, scaleTo) ?? (s.width >= s.height ? { width: scaleTo, height: Math.round(scaleTo * aspect) } : { width: Math.round(scaleTo * aspect), height: scaleTo });
      writeFileSync(`${target}.png`, png(dims.width, dims.height), { mode: 0o600 });
      return result();
    }

    const text = tools.texts ? tools.texts(call) : `text ${call}\n`;
    return result(text);
  };
  return { runner, calls };
}
