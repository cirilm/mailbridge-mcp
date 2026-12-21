/**
 * Synthetic documents with KNOWN text for the optional real-tool OCR test. Nothing is read from disk and no
 * font or rendering library is used: the text is drawn from a built-in 5x7 block font, as pixels for a PNG
 * and as filled rectangles for a PDF (so the PDF needs no embedded or system font). The words use only the
 * letters in `GLYPHS`.
 */
import { crc32, deflateSync } from "node:zlib";

/** 5x7 block capitals; `#` is ink. */
const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
  D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  N: ["#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"],
  " ": ["....", "....", "....", "....", "....", "....", "...."],
};

/** The letters the fixtures can draw, for tests that check their own words. */
export const FONT_CHARACTERS: string = Object.keys(GLYPHS).join("");

const ROWS = 7;

/** Rows of ink cells (`true`) for a word: glyphs one blank column apart. */
export function textCells(text: string): boolean[][] {
  const rows: boolean[][] = Array.from({ length: ROWS }, () => []);
  [...text].forEach((character, index) => {
    const glyph = GLYPHS[character];
    if (glyph === undefined) throw new Error(`no glyph for ${JSON.stringify(character)}`);
    for (let row = 0; row < ROWS; row += 1) {
      if (index > 0) (rows[row] as boolean[]).push(false);
      for (const cell of (glyph[row] as string).split("")) (rows[row] as boolean[]).push(cell === "#");
    }
  });
  return rows;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

/** A grayscale PNG of black text on white: `cell` pixels per font cell and `margin` pixels around the text. */
export function pngWithText(text: string, cell = 12, margin = 60): Buffer {
  const cells = textCells(text);
  const columns = (cells[0] as boolean[]).length;
  const width = columns * cell + 2 * margin;
  const height = ROWS * cell + 2 * margin;
  const rowBytes = 1 + width;
  const raw = Buffer.alloc(rowBytes * height, 0xff);
  for (let y = 0; y < height; y += 1) raw[y * rowBytes] = 0; // filter type "none"
  cells.forEach((row, r) => {
    row.forEach((ink, c) => {
      if (!ink) return;
      for (let dy = 0; dy < cell; dy += 1) {
        const y = margin + r * cell + dy;
        raw.fill(0, y * rowBytes + 1 + margin + c * cell, y * rowBytes + 1 + margin + (c + 1) * cell);
      }
    });
  });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export interface PdfTextPage {
  /** The word or words drawn on the page. */
  text: string;
  /** Page rotation, applied by the viewer. The text is drawn so that it reads upright once rotated. */
  rotate?: 0 | 90 | 180 | 270;
  /** Make the media box this many points on each side (square) and crop the page to the text area. */
  cropFromMediaBox?: number;
}

const CELL_PTS = 5;
const MARGIN_PTS = 24;

/** The size in points of the text area of a page (the displayed size when the page is upright). */
export function textAreaPoints(text: string): { width: number; height: number } {
  const columns = (textCells(text)[0] as boolean[]).length;
  return { width: columns * CELL_PTS + 2 * MARGIN_PTS, height: ROWS * CELL_PTS + 2 * MARGIN_PTS };
}

function pageContent(text: string, rotate: 0 | 90 | 180 | 270): string {
  const { width, height } = textAreaPoints(text);
  // Maps the upright text area (width x height) onto the unrotated page so that /Rotate shows it upright.
  const matrix = { 0: "1 0 0 1 0 0", 90: `0 1 -1 0 ${height} 0`, 180: `-1 0 0 -1 ${width} ${height}`, 270: `0 -1 1 0 0 ${width}` }[rotate];
  const rects: string[] = [];
  textCells(text).forEach((row, r) => {
    row.forEach((ink, c) => {
      if (ink) rects.push(`${MARGIN_PTS + c * CELL_PTS} ${MARGIN_PTS + (ROWS - 1 - r) * CELL_PTS} ${CELL_PTS} ${CELL_PTS} re`);
    });
  });
  return `q\n${matrix} cm\n0 g\n${rects.join("\n")}\nf\nQ\n`;
}

/** A PDF with one page per entry, drawn with rectangles only (no fonts). Offsets are exact, so no repair is needed. */
export function pdfWithText(pages: readonly PdfTextPage[]): Buffer {
  const objects: string[] = [];
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  objects.push("<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  pages.forEach((page, index) => {
    const rotate = page.rotate ?? 0;
    const { width, height } = textAreaPoints(page.text);
    const upright = rotate === 90 || rotate === 270 ? { width: height, height: width } : { width, height };
    const media = page.cropFromMediaBox === undefined ? `[0 0 ${upright.width} ${upright.height}]` : `[0 0 ${page.cropFromMediaBox} ${page.cropFromMediaBox}]`;
    const crop = page.cropFromMediaBox === undefined ? "" : ` /CropBox [0 0 ${upright.width} ${upright.height}]`;
    const content = pageContent(page.text, rotate);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox ${media}${crop} /Rotate ${rotate} /Contents ${4 + index * 2} 0 R /Resources << >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    );
  });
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

/** A one-page PDF without any content, for pipeline checks that need no text. */
export function blankPdf(): Buffer {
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

/** A blank white grayscale PNG of `size` x `size` pixels. */
export function blankPng(size: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size, 0xff)]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
