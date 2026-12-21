/**
 * Tests of the offline OCR service with an injected runner (a fake of tesseract, pdfinfo and pdftoppm), plus
 * one end-to-end pass through the production runner with shell-script stand-ins. Everything is synthetic:
 * no OCR binary is needed and nothing leaves the process.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OcrError, createOcrService, normalizeOcrText, sweepStaleOcrDirs, type OcrConfig, type OcrErrorCode, type OcrLimits, type OcrService } from "../src/attachments/ocr.js";
import { bmp, fakeInstall, fakeRunner, gif, jpeg, pdf, png, result, tiff, webp, type FakeInstall, type FakeTools } from "./ocr-fixtures.js";

const installs: FakeInstall[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const install of installs.splice(0)) install.cleanup();
});

function setup(tools: FakeTools = {}, limits?: Partial<OcrLimits>, overrides: Partial<OcrConfig> = {}, languages?: string[]) {
  const install = fakeInstall({ ...(limits ? { limits } : {}), ...overrides }, languages);
  installs.push(install);
  const { runner, calls } = fakeRunner(tools);
  const service = createOcrService(install.config, { runner });
  return { install, service, calls };
}

async function errorOf(promise: Promise<unknown>): Promise<OcrError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof OcrError) return err;
    throw err;
  }
  throw new Error("expected an OcrError");
}

const codeOf = async (promise: Promise<unknown>): Promise<OcrErrorCode> => (await errorOf(promise)).code;

describe("images", () => {
  it("reads an image with fixed arguments, a private directory and an allow-listed environment", async () => {
    process.env.OCR_SERVICE_TEST_SECRET = "must-not-leak";
    try {
      let observed: { mode: number; uid: number; fileMode: number; parent: string } | undefined;
      const { install, service, calls } = setup({
        texts: () => "Hello\r\nWorld  \n\n\n\nEnd\n",
        override: {
          tesseract: (command) => {
            const info = lstatSync(command.cwd);
            observed = {
              mode: info.mode & 0o777,
              uid: info.uid,
              fileMode: lstatSync(join(command.cwd, "image.png")).mode & 0o777,
              parent: join(command.cwd, ".."),
            };
            return result("Hello\r\nWorld  \n\n\n\nEnd\n");
          },
        },
      });

      const out = await service.recognize({ bytes: png(800, 600) });
      expect(out).toEqual({ text: "Hello\nWorld\n\nEnd", textBytes: 16, truncated: false, format: "png", pagesTotal: 1, pagesProcessed: 1, languages: ["eng"] });

      expect(calls).toHaveLength(1);
      const { command } = calls[0] as (typeof calls)[number];
      expect(command.file).toBe(install.config.binaries?.tesseract);
      expect(command.args).toEqual([join(command.cwd, "image.png"), "stdout", "-l", "eng", "--tessdata-dir", install.tessdataDir, "--psm", "3"]);
      expect(Object.keys(command.env).sort()).toEqual(["HOME", "LANG", "LC_ALL", "OMP_THREAD_LIMIT", "PATH", "TESSDATA_PREFIX", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]);
      expect(command.env.HOME).toBe(command.cwd);
      expect(command.env.TMPDIR).toBe(command.cwd);
      expect(command.env.TESSDATA_PREFIX).toBe(install.tessdataDir);
      expect(command.env.PATH).toBe("/usr/bin:/bin");
      expect(Object.values(command.env)).not.toContain("must-not-leak");
      expect(command.timeoutMs).toBe(60_000);
      expect(command.maxStderrBytes).toBe(16 * 1024);
      expect(command.maxStdoutBytes).toBe(200_000 + 64 * 1024);
      expect(command.signal).toBeUndefined();

      expect(observed).toEqual({ mode: 0o700, uid: process.getuid?.() ?? observed?.uid, fileMode: 0o600, parent: install.tempDir });
      expect(command.cwd.startsWith(install.tempDir)).toBe(true);
      expect(install.jobDirs()).toEqual([]);
    } finally {
      delete process.env.OCR_SERVICE_TEST_SECRET;
    }
  });

  it.each([
    ["jpeg", jpeg(1000, 800), "image.jpg"],
    ["gif", gif(300, 200), "image.gif"],
    ["bmp", bmp(300, 200), "image.bmp"],
    ["webp", webp("VP8L", 300, 200), "image.webp"],
    ["tiff", tiff(1700, 2200), "image.tif"],
  ])("accepts %s by its bytes and names the input file safely", async (format, bytes, fileName) => {
    const { service, calls } = setup();
    const out = await service.recognize({ bytes });
    expect(out.format).toBe(format);
    expect((calls[0] as (typeof calls)[number]).command.args[0]).toMatch(new RegExp(`/${fileName.replace(".", "\\.")}$`));
  });

  it("uses several languages in the order given", async () => {
    const { service, calls } = setup();
    const out = await service.recognize({ bytes: png(10, 10), languages: ["deu", "eng"] });
    expect(out.languages).toEqual(["deu", "eng"]);
    const args = (calls[0] as (typeof calls)[number]).command.args;
    expect(args[args.indexOf("-l") + 1]).toBe("deu+eng");
  });
});

describe("input validation, before anything runs", () => {
  const nothingRan = (setupResult: ReturnType<typeof setup>): void => {
    expect(setupResult.calls).toHaveLength(0);
    expect(setupResult.install.jobDirs()).toEqual([]);
  };

  it.each([
    ["empty input", Buffer.alloc(0), "ocr_invalid_input"],
    ["a non-image", Buffer.from("just some text"), "ocr_unsupported"],
    ["svg", Buffer.from("<svg/>"), "ocr_unsupported"],
    ["a truncated png", png(10, 10).subarray(0, 12), "ocr_invalid_input"],
    ["an image wider than the dimension limit", png(8001, 10), "ocr_too_large"],
    ["an image over the pixel limit", png(5000, 5000), "ocr_too_large"],
    ["a gif whose first image exceeds the limits", gif(10, 10, 9000, 9000), "ocr_too_large"],
    ["a gif with a second frame", gif(10, 10, 10, 10, { frames: 2 }), "ocr_unsupported"],
    ["a gif cut off inside its image data", gif(10, 10).subarray(0, 30), "ocr_invalid_input"],
    ["a gif without a trailer", gif(10, 10, 10, 10, { trailer: false }), "ocr_invalid_input"],
    ["a gif with data after its trailer", gif(10, 10, 10, 10, { trailing: Buffer.from("tail") }), "ocr_invalid_input"],
    ["a multi-page tiff", tiff(10, 10, { nextIfd: 100 }), "ocr_unsupported"],
    ["an animated webp", webp("VP8X", 10, 10, true), "ocr_unsupported"],
  ] as const)("refuses %s", async (_name, bytes, code) => {
    const s = setup();
    expect(await codeOf(s.service.recognize({ bytes }))).toBe(code);
    nothingRan(s);
  });

  it("refuses input above the size limit", async () => {
    const s = setup({}, { maxInputBytes: 100 });
    expect(await codeOf(s.service.recognize({ bytes: Buffer.concat([png(10, 10), Buffer.alloc(100)]) }))).toBe("ocr_too_large");
    expect((await s.service.recognize({ bytes: png(10, 10) })).pagesProcessed).toBe(1);
  });

  it("refuses bad arguments", async () => {
    const s = setup();
    expect(await codeOf(s.service.recognize(null as unknown as { bytes: Uint8Array }))).toBe("ocr_invalid_input");
    expect(await codeOf(s.service.recognize(undefined as unknown as { bytes: Uint8Array }))).toBe("ocr_invalid_input");
    expect(await codeOf(s.service.recognize({ bytes: "not bytes" as unknown as Uint8Array }))).toBe("ocr_invalid_input");
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(await codeOf(s.service.recognize({ bytes: png(10, 10), maxTextBytes: bad }))).toBe("ocr_invalid_input");
    }
    nothingRan(s);
  });

  it("accepts only configured, well-formed languages (at most three, no repeats)", async () => {
    const s = setup({}, undefined, {}, ["eng", "deu", "fra", "spa"]);
    for (const languages of [["xxx"], ["eng+deu"], ["../eng"], ["-c"], ["eng", "eng"], ["eng", "deu", "fra", "spa"], [], ["ENG"]]) {
      expect(await codeOf(s.service.recognize({ bytes: png(10, 10), languages }))).toBe("ocr_invalid_input");
    }
    nothingRan(s);
  });

  it("rejects before using a tool when the signal is already aborted", async () => {
    const s = setup();
    const controller = new AbortController();
    controller.abort();
    expect(await codeOf(s.service.recognize({ bytes: png(10, 10), signal: controller.signal }))).toBe("ocr_aborted");
    nothingRan(s);
  });
});

describe("PDFs", () => {
  it("counts the real pages, validates sizes and then renders and reads one page at a time", async () => {
    const seen: string[][] = [];
    const { install, service, calls } = setup({
      pages: 3,
      override: {
        tesseract: (command, call) => {
          seen.push(readdirSync(command.cwd).sort());
          return result(`page ${call}\n`);
        },
      },
    });
    const out = await service.recognize({ bytes: pdf() });
    expect(out).toEqual({ text: "page 1\n\npage 2\n\npage 3", textBytes: 22, truncated: false, format: "pdf", pagesTotal: 3, pagesProcessed: 3, languages: ["eng"] });

    expect(calls.map((c) => c.tool)).toEqual(["pdfinfo", "pdfinfo", "pdftoppm", "tesseract", "pdftoppm", "tesseract", "pdftoppm", "tesseract"]);
    const cwd = (calls[0] as (typeof calls)[number]).command.cwd;
    const input = join(cwd, "input.pdf");
    expect((calls[0] as (typeof calls)[number]).command.args).toEqual([input]);
    expect((calls[1] as (typeof calls)[number]).command.args).toEqual(["-f", "1", "-l", "3", input]);
    expect((calls[2] as (typeof calls)[number]).command.args).toEqual(["-png", "-gray", "-singlefile", "-cropbox", "-q", "-f", "1", "-l", "1", "-scale-to", "2339", input, join(cwd, "page")]);
    expect((calls[4] as (typeof calls)[number]).command.args.slice(5, 9)).toEqual(["-f", "2", "-l", "2"]);
    expect((calls[3] as (typeof calls)[number]).command.args[0]).toBe(join(cwd, "page.png"));
    // Exactly one rendered page exists while tesseract runs, and it is removed before the next page.
    expect(seen).toEqual([["input.pdf", "page.png"], ["input.pdf", "page.png"], ["input.pdf", "page.png"]]);
    expect(install.jobDirs()).toEqual([]);
  });

  it("reads only the first pages of a long PDF and marks the result truncated", async () => {
    const { service, calls } = setup({ pages: 12 });
    const out = await service.recognize({ bytes: pdf() });
    expect(out).toMatchObject({ pagesTotal: 12, pagesProcessed: 5, truncated: true });
    expect(calls.filter((c) => c.tool === "pdftoppm")).toHaveLength(5);
    expect((calls[1] as (typeof calls)[number]).command.args.slice(0, 4)).toEqual(["-f", "1", "-l", "5"]);
  });

  it("refuses a page over the pixel limit before rendering anything", async () => {
    const { service, calls, install } = setup({ pages: 3, size: (page) => (page === 3 ? { width: 3000, height: 3000 } : { width: 595, height: 842 }) });
    expect(await codeOf(service.recognize({ bytes: pdf() }))).toBe("ocr_too_large");
    expect(calls.some((c) => c.tool === "pdftoppm" || c.tool === "tesseract")).toBe(false);
    expect(install.jobDirs()).toEqual([]);
  });

  it("stops reading pages once the total pixel budget is used", async () => {
    const { service, calls } = setup({ pages: 3 }, { maxPixelsPerPage: 4_000_000, maxTotalPixels: 8_000_000 });
    const out = await service.recognize({ bytes: pdf() });
    expect(out).toMatchObject({ pagesTotal: 3, pagesProcessed: 2, truncated: true });
    expect(calls.filter((c) => c.tool === "pdftoppm")).toHaveLength(2);
  });

  it("refuses a rendered page that is larger than planned", async () => {
    const { service, install } = setup({ pages: 1, rendered: () => ({ width: 9000, height: 100 }) });
    expect(await codeOf(service.recognize({ bytes: pdf() }))).toBe("ocr_too_large");
    expect(install.jobDirs()).toEqual([]);
    const pixels = setup({ pages: 1, rendered: () => ({ width: 7000, height: 7000 }) });
    expect(await codeOf(pixels.service.recognize({ bytes: pdf() }))).toBe("ocr_too_large");
  });

  it("refuses a rendered page larger than its plan before tesseract sees it, within the global limits", async () => {
    // Within maxDimension and maxPixelsPerPage, but beyond the A4 plan (2340 x 1655 at most).
    for (const dims of [{ width: 3000, height: 3000 }, { width: 2339, height: 2339 }, { width: 1654, height: 2400 }]) {
      const { service, calls, install } = setup({ pages: 1, rendered: () => dims });
      expect(await codeOf(service.recognize({ bytes: pdf() }))).toBe("ocr_too_large");
      expect(calls.some((c) => c.tool === "tesseract")).toBe(false);
      expect(install.jobDirs()).toEqual([]);
    }
  });

  it("refuses the media box when pdfinfo reported a small crop box", async () => {
    // pdfinfo: 200 x 100 pt (the crop box). A renderer that ignored the crop box would produce the 1200 x 1200 pt media box.
    const mismatch = setup({
      pages: 1,
      size: { width: 200, height: 100 },
      rendered: () => ({ width: Math.ceil((1200 * 200) / 72), height: Math.ceil((1200 * 200) / 72) }),
    });
    expect(await codeOf(mismatch.service.recognize({ bytes: pdf() }))).toBe("ocr_too_large");
    expect(mismatch.calls.some((c) => c.tool === "tesseract")).toBe(false);
    expect(mismatch.install.jobDirs()).toEqual([]);

    // The same document rendered from its crop box (556 x 278) is read.
    const ok = setup({ pages: 1, size: { width: 200, height: 100 } });
    expect(await ok.service.recognize({ bytes: pdf() })).toMatchObject({ pagesProcessed: 1, truncated: false });
    expect((ok.calls.find((c) => c.tool === "pdftoppm") as (typeof ok.calls)[number]).command.args).toContain("-cropbox");
  });

  it("accepts a rotated page whatever orientation the renderer produced", async () => {
    // pdfinfo reports a landscape page; the render is portrait (or the other way round). Only the sides matter.
    const { service } = setup({ pages: 1, size: { width: 842, height: 595 }, rendered: () => ({ width: 1654, height: 2339 }) });
    expect(await service.recognize({ bytes: pdf() })).toMatchObject({ pagesProcessed: 1 });
  });

  it("refuses a rendered page file that is too big, missing, a link or not a PNG", async () => {
    const big = setup(
      { pages: 1, override: { pdftoppm: (command) => (writeFileSync(`${command.args.at(-1)}.png`, Buffer.concat([png(10, 10), Buffer.alloc(2000)])), result()) } },
      { maxRenderedBytes: 1024 },
    );
    expect(await codeOf(big.service.recognize({ bytes: pdf() }))).toBe("ocr_too_large");

    const missing = setup({ pages: 1, override: { pdftoppm: () => result() } });
    expect(await codeOf(missing.service.recognize({ bytes: pdf() }))).toBe("ocr_failed");

    const link = setup({
      pages: 1,
      override: {
        pdftoppm: (command) => {
          const elsewhere = join(command.cwd, "elsewhere.png");
          writeFileSync(elsewhere, png(10, 10));
          symlinkSync(elsewhere, `${command.args.at(-1)}.png`);
          return result();
        },
      },
    });
    expect(await codeOf(link.service.recognize({ bytes: pdf() }))).toBe("ocr_failed");

    const notPng = setup({ pages: 1, override: { pdftoppm: (command) => (writeFileSync(`${command.args.at(-1)}.png`, Buffer.alloc(100, 0x41)), result()) } });
    expect(await codeOf(notPng.service.recognize({ bytes: pdf() }))).toBe("ocr_failed");

    for (const s of [big, missing, link, notPng]) expect(s.install.jobDirs()).toEqual([]);
  });

  it("treats a failing or nonsensical pdfinfo as invalid input", async () => {
    const failing = setup({ override: { pdfinfo: () => result("", 1) } });
    expect(await codeOf(failing.service.recognize({ bytes: pdf() }))).toBe("ocr_invalid_input");
    const noPages = setup({ pages: 0 });
    expect(await codeOf(noPages.service.recognize({ bytes: pdf() }))).toBe("ocr_invalid_input");
    const overflow = setup({ override: { pdfinfo: () => result("x", null, true) } });
    expect(await codeOf(overflow.service.recognize({ bytes: pdf() }))).toBe("ocr_invalid_input");
    for (const s of [failing, noPages, overflow]) expect(s.install.jobDirs()).toEqual([]);
  });

  it("fails when rendering fails and cleans up", async () => {
    const { service, install } = setup({ pages: 2, override: { pdftoppm: () => result("", 1) } });
    expect(await codeOf(service.recognize({ bytes: pdf() }))).toBe("ocr_failed");
    expect(install.jobDirs()).toEqual([]);
  });
});

describe("output bounds", () => {
  it("cuts the text at the budget without splitting a character", async () => {
    const { service } = setup({ texts: () => "é".repeat(9) });
    const out = await service.recognize({ bytes: png(10, 10), maxTextBytes: 11 });
    expect(out.text).toBe("é".repeat(5));
    expect(out.textBytes).toBe(10);
    expect(out.truncated).toBe(true);
  });

  it("does not mark text that exactly fits as truncated", async () => {
    const { service } = setup({ texts: () => "abcdefghij" });
    const out = await service.recognize({ bytes: png(10, 10), maxTextBytes: 10 });
    expect(out).toMatchObject({ text: "abcdefghij", truncated: false });
  });

  it("caps the budget at the configured limit", async () => {
    const { service, calls } = setup({ texts: () => "x".repeat(500) }, { maxTextBytes: 100 });
    const out = await service.recognize({ bytes: png(10, 10), maxTextBytes: 5000 });
    expect(out.textBytes).toBe(100);
    expect(out.truncated).toBe(true);
    expect((calls[0] as (typeof calls)[number]).command.maxStdoutBytes).toBe(100 + 64 * 1024);
  });

  it("treats a stdout overflow as truncation and stops reading further pages", async () => {
    const { service, calls } = setup({ pages: 3, override: { tesseract: () => result("partial text", null, true) } });
    const out = await service.recognize({ bytes: pdf() });
    expect(out).toMatchObject({ text: "partial text", truncated: true, pagesTotal: 3, pagesProcessed: 1 });
    expect(calls.filter((c) => c.tool === "tesseract")).toHaveLength(1);
  });

  it("stops reading pages when the text budget is used", async () => {
    const { service, calls } = setup({ pages: 4, texts: () => "x".repeat(60) }, { maxTextBytes: 100 });
    const out = await service.recognize({ bytes: pdf() });
    expect(out).toMatchObject({ textBytes: 100, truncated: true, pagesTotal: 4, pagesProcessed: 2 });
    expect(calls.filter((c) => c.tool === "tesseract")).toHaveLength(2);
  });

  it("returns empty text for a page without text", async () => {
    const { service } = setup({ texts: () => "\n\f\n" });
    expect(await service.recognize({ bytes: png(10, 10) })).toMatchObject({ text: "", textBytes: 0, truncated: false });
  });
});

describe("normalizeOcrText", () => {
  it("keeps plain text and layout newlines", () => {
    expect(normalizeOcrText("Invoice 12\n\nTotal: 5 €\n")).toBe("Invoice 12\n\nTotal: 5 €");
  });

  it("removes control characters, bidirectional overrides and the byte order mark", () => {
    expect(normalizeOcrText("a\u0000b\u0007c\u001bd\u007fe\u0085f\u202eg\u2066h\ufeffi")).toBe("abcde\nfghi");
  });

  it("normalises line endings and blank runs", () => {
    expect(normalizeOcrText("a\r\nb\rc\fd\u2028e   \n\n\n\n\nf")).toBe("a\nb\nc\nd\ne\n\nf");
  });

  it("decodes invalid UTF-8 lossily instead of failing", () => {
    expect(normalizeOcrText(Buffer.from([0x66, 0xff, 0x6f]))).toBe("f\ufffdo");
  });

  it("keeps joiners that scripts need", () => {
    expect(normalizeOcrText("a\u200db\u200cc")).toBe("a\u200db\u200cc");
  });
});

describe("failures, abort and cleanup", () => {
  it("removes the job directory after every kind of failure", async () => {
    const cases: Array<[string, FakeTools, OcrErrorCode]> = [
      ["tool exits non-zero", { override: { tesseract: () => result("", 1) } }, "ocr_failed"],
      ["tool times out", { override: { tesseract: () => Promise.reject(new OcrError("ocr_timeout")) } }, "ocr_timeout"],
      ["runner throws an unexpected error", { override: { tesseract: () => Promise.reject(new Error("/home/x/secret.png password=hunter2")) } }, "ocr_failed"],
    ];
    for (const [, tools, code] of cases) {
      const { service, install } = setup(tools);
      expect(await codeOf(service.recognize({ bytes: png(10, 10) }))).toBe(code);
      expect(install.jobDirs()).toEqual([]);
    }
  });

  it("returns fixed errors that carry nothing from the failure", async () => {
    const { service } = setup({ override: { tesseract: () => Promise.reject(Object.assign(new Error("/home/x/secret.png password=hunter2"), { code: "EACCES" })) } });
    const error = await errorOf(service.recognize({ bytes: png(10, 10) }));
    expect(error.code).toBe("ocr_failed");
    expect(error.cause).toBeUndefined();
    const dump = `${error.message} ${error.stack?.split("\n")[0]} ${JSON.stringify(error)}`;
    expect(dump).not.toMatch(/secret|hunter2|home/);
  });

  it("reports an abort during a tool as aborted and still cleans up", async () => {
    const controller = new AbortController();
    const { service, install, calls } = setup({
      pages: 2,
      override: {
        pdftoppm: async (command) => {
          writeFileSync(`${command.args.at(-1)}.png`, png(100, 100));
          controller.abort();
          throw new Error("killed"); // a runner that fails some other way after the abort
        },
      },
    });
    expect(await codeOf(service.recognize({ bytes: pdf(), signal: controller.signal }))).toBe("ocr_aborted");
    expect(install.jobDirs()).toEqual([]);
    expect(calls.filter((c) => c.tool === "tesseract")).toHaveLength(0);
  });

  it("does not start the next tool after an abort between tools", async () => {
    const controller = new AbortController();
    const { service, calls, install } = setup({ pages: 3, override: { tesseract: () => (controller.abort(), result("text")) } });
    expect(await codeOf(service.recognize({ bytes: pdf(), signal: controller.signal }))).toBe("ocr_aborted");
    expect(calls.filter((c) => c.tool === "pdftoppm")).toHaveLength(1);
    expect(install.jobDirs()).toEqual([]);
  });

  describe("cancellation and deadline after the last tool and after cleanup", () => {
    const answerAfter = (action: () => void, text = "text") => () => (action(), result(text));

    it("drops a single-image result when the abort fires during the last tool", async () => {
      const controller = new AbortController();
      const { service, install } = setup({ override: { tesseract: answerAfter(() => controller.abort()) } });
      expect(await codeOf(service.recognize({ bytes: png(10, 10), signal: controller.signal }))).toBe("ocr_aborted");
      expect(install.jobDirs()).toEqual([]);
    });

    it("drops the result of the final PDF page when the abort fires during its recognition", async () => {
      const controller = new AbortController();
      const { service, calls, install } = setup({
        pages: 3,
        override: { tesseract: (_command, call) => (call === 3 ? (controller.abort(), result("last page")) : result(`page ${call}`)) },
      });
      expect(await codeOf(service.recognize({ bytes: pdf(), signal: controller.signal }))).toBe("ocr_aborted");
      expect(calls.filter((c) => c.tool === "tesseract")).toHaveLength(3);
      expect(install.jobDirs()).toEqual([]);
    });

    it("drops the result when the abort fires during the final render of a one-page PDF", async () => {
      const controller = new AbortController();
      const { service, calls } = setup({
        pages: 1,
        override: {
          pdftoppm: (command) => (writeFileSync(`${command.args.at(-1)}.png`, png(100, 100)), controller.abort(), result()),
        },
      });
      expect(await codeOf(service.recognize({ bytes: pdf(), signal: controller.signal }))).toBe("ocr_aborted");
      expect(calls.some((c) => c.tool === "tesseract")).toBe(false);
    });

    it("drops a single-image result when the deadline passes during the last tool", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const { service, install } = setup({ override: { tesseract: answerAfter(() => vi.setSystemTime(Date.now() + 1_500)) } }, { timeoutMs: 1_000, deadlineMs: 1_000 });
      expect(await codeOf(service.recognize({ bytes: png(10, 10) }))).toBe("ocr_timeout");
      expect(install.jobDirs()).toEqual([]);
    });

    it("drops the result of the final PDF page when the deadline passes during its recognition", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const { service, calls } = setup(
        { pages: 2, override: { tesseract: (_command, call) => (call === 2 ? (vi.setSystemTime(Date.now() + 5_000), result("late")) : result("on time")) } },
        { timeoutMs: 4_000, deadlineMs: 4_000 },
      );
      expect(await codeOf(service.recognize({ bytes: pdf() }))).toBe("ocr_timeout");
      expect(calls.filter((c) => c.tool === "tesseract")).toHaveLength(2);
    });

    it("drops the result when the abort fires only after the cleanup, for an image and for the last PDF page", async () => {
      for (const [bytes, pages] of [[png(10, 10), 1], [pdf(), 2]] as const) {
        let started = false;
        const { service, install } = setup({ pages, override: { tesseract: () => ((started = true), result("text")) } });
        // The signal reads as aborted only once the job directory is gone, i.e. after the cleanup finished.
        const signal = new AbortController().signal;
        Object.defineProperty(signal, "aborted", { get: () => started && install.jobDirs().length === 0 });
        expect(await codeOf(service.recognize({ bytes, signal }))).toBe("ocr_aborted");
        expect(install.jobDirs()).toEqual([]);
      }
    });

    it("drops the result when the deadline passes only during the cleanup", async () => {
      for (const [bytes, pages] of [[png(10, 10), 1], [pdf(), 2]] as const) {
        let started = false;
        const { service, install } = setup({ pages, override: { tesseract: () => ((started = true), result("text")) } }, { timeoutMs: 1_000, deadlineMs: 1_000 });
        const realNow = Date.now.bind(Date);
        const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + (started && install.jobDirs().length === 0 ? 60_000 : 0));
        try {
          expect(await codeOf(service.recognize({ bytes }))).toBe("ocr_timeout");
        } finally {
          spy.mockRestore();
        }
        expect(install.jobDirs()).toEqual([]);
      }
    });

    it("still returns the result when nothing was cancelled and the deadline held", async () => {
      const controller = new AbortController();
      const { service } = setup({ pages: 2 });
      expect(await service.recognize({ bytes: pdf(), signal: controller.signal })).toMatchObject({ pagesProcessed: 2, truncated: false });
    });
  });

  it("passes the signal to every tool", async () => {
    const controller = new AbortController();
    const { service, calls } = setup({ pages: 1 });
    await service.recognize({ bytes: pdf(), signal: controller.signal });
    expect(calls.every((c) => c.command.signal === controller.signal)).toBe(true);
  });

  it("gives each tool only the time left before the deadline and stops when it is spent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const inner = fakeRunner({ pages: 2 });
    const timeouts: number[] = [];
    const install = fakeInstall({ limits: { timeoutMs: 4_000, deadlineMs: 5_000 } });
    installs.push(install);
    const service = createOcrService(install.config, {
      runner: async (command) => {
        timeouts.push(command.timeoutMs);
        vi.setSystemTime(Date.now() + 1_500); // every tool "takes" 1.5 seconds
        return inner.runner(command);
      },
    });
    await expect(service.recognize({ bytes: pdf() })).rejects.toMatchObject({ code: "ocr_timeout" });
    // pdfinfo: 4000 (the per-tool cap); pdfinfo: 5000-1500; pdftoppm: 5000-3000; tesseract: 5000-4500.
    // After that the deadline is spent, so the second page's renderer is never started.
    expect(timeouts).toEqual([4_000, 3_500, 2_000, 500]);
    expect(install.jobDirs()).toEqual([]);
  });
});

describe("cleanup failure reporting", () => {
  const stuckDirs: string[] = [];
  afterEach(() => {
    for (const dir of stuckDirs.splice(0)) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // already gone
      }
    }
  });

  /** A tesseract stand-in that leaves a read-only directory with a file behind, so removing the job directory fails. */
  const leavesUndeletable = (command: { cwd: string }) => {
    const stuck = join(command.cwd, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "scan-fragment.txt"), "private text");
    chmodSync(stuck, 0o500);
    stuckDirs.push(stuck);
    return result("recognised");
  };
  const itRuns = it.skipIf(process.getuid?.() === 0); // root removes read-only directories anyway

  itRuns("reports a job directory that could not be removed, with a fixed code and nothing else", async () => {
    const install = fakeInstall();
    installs.push(install);
    const events: unknown[] = [];
    const service = createOcrService(install.config, {
      runner: fakeRunner({ override: { tesseract: leavesUndeletable } }).runner,
      onCleanupFailure: (event) => events.push(event),
    });
    expect(service.cleanupFailures()).toBe(0);
    const out = await service.recognize({ bytes: png(10, 10) });
    expect(out.text).toBe("recognised"); // the recognised text is still returned
    expect(events).toEqual([{ code: "ocr_cleanup_failed" }]);
    expect(service.cleanupFailures()).toBe(1);
    const dump = JSON.stringify(events);
    expect(dump).not.toContain(install.root);
    expect(dump).not.toMatch(/mbocr|stuck|scan-fragment|private/);
    // The leftover is only what the failed removal could not delete; the stale sweep can take it later.
    expect(install.jobDirs()).toHaveLength(1);
  });

  itRuns("reports the failure when the job also failed, and keeps the job's own error", async () => {
    const install = fakeInstall();
    installs.push(install);
    const events: unknown[] = [];
    const service = createOcrService(install.config, {
      runner: fakeRunner({ override: { tesseract: (command) => (leavesUndeletable(command), result("", 1)) } }).runner,
      onCleanupFailure: (event) => events.push(event),
    });
    expect(await codeOf(service.recognize({ bytes: png(10, 10) }))).toBe("ocr_failed");
    expect(events).toEqual([{ code: "ocr_cleanup_failed" }]);
  });

  itRuns("is not affected by a callback that throws", async () => {
    const install = fakeInstall();
    installs.push(install);
    const service = createOcrService(install.config, {
      runner: fakeRunner({ override: { tesseract: leavesUndeletable } }).runner,
      onCleanupFailure: () => {
        throw new Error("/secret/path from the logger");
      },
    });
    expect((await service.recognize({ bytes: png(10, 10) })).text).toBe("recognised");
    expect(service.cleanupFailures()).toBe(1);
  });

  it("reports nothing when the cleanup succeeds", async () => {
    const install = fakeInstall();
    installs.push(install);
    const events: unknown[] = [];
    const service = createOcrService(install.config, { runner: fakeRunner().runner, onCleanupFailure: (event) => events.push(event) });
    await service.recognize({ bytes: png(10, 10) });
    expect(events).toEqual([]);
    expect(service.cleanupFailures()).toBe(0);
  });
});

describe("concurrency", () => {
  it("runs at most maxConcurrent jobs, queues a bounded number and lets queued jobs leave on abort", async () => {
    let running = 0;
    let maxRunning = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { service, calls } = setup(
      {
        override: {
          tesseract: async () => {
            running += 1;
            maxRunning = Math.max(maxRunning, running);
            await gate;
            running -= 1;
            return result("ok");
          },
        },
      },
      { maxConcurrent: 1, maxQueued: 1 },
    );

    const first = service.recognize({ bytes: png(10, 10) });
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const controller = new AbortController();
    const queued = service.recognize({ bytes: png(10, 10), signal: controller.signal });
    const rejected = await codeOf(service.recognize({ bytes: png(10, 10) }));
    expect(rejected).toBe("ocr_busy");

    controller.abort();
    expect(await codeOf(queued)).toBe("ocr_aborted");

    const replacement = service.recognize({ bytes: png(10, 10) }); // the queue slot is free again
    release();
    expect((await first).text).toBe("ok");
    expect((await replacement).text).toBe("ok");
    expect(maxRunning).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it("frees the slot after a failed job", async () => {
    let first = true;
    const { service } = setup({ override: { tesseract: () => (first ? ((first = false), result("", 1)) : result("fine")) } }, { maxConcurrent: 1, maxQueued: 0 });
    expect(await codeOf(service.recognize({ bytes: png(10, 10) }))).toBe("ocr_failed");
    expect((await service.recognize({ bytes: png(10, 10) })).text).toBe("fine");
  });
});

describe("availability and configuration", () => {
  it("reports what is ready without exposing paths", async () => {
    const ok = setup();
    expect(await ok.service.status()).toEqual({ ready: true, missing: [] });

    const broken = setup({}, undefined, {}, ["eng", "fra"]);
    chmodSync(join(broken.install.tessdataDir, "fra.traineddata"), 0o666);
    chmodSync(broken.install.config.binaries?.pdfinfo as string, 0o666); // world-writable tools are not trusted
    const status = await broken.service.status();
    expect(status.ready).toBe(false);
    expect(status.missing).toEqual(expect.arrayContaining(["pdfinfo", "language:fra"]));
    expect(JSON.stringify(status)).not.toContain(broken.install.root);
  });

  it("is unavailable, before any directory or process is created, when a tool is missing", async () => {
    const { service, install, calls } = setup({}, undefined, { binaries: { tesseract: "/nonexistent/tesseract" } });
    expect(await codeOf(service.recognize({ bytes: png(10, 10) }))).toBe("ocr_unavailable");
    expect(calls).toHaveLength(0);
    expect(install.jobDirs()).toEqual([]);
    expect((await service.status()).missing).toContain("tesseract");
  });

  it("needs the PDF tools only for PDFs", async () => {
    const { service } = setup({}, undefined, { binaries: { pdfinfo: "/nonexistent/pdfinfo" } });
    expect((await service.recognize({ bytes: png(10, 10) })).pagesProcessed).toBe(1);
    expect(await codeOf(service.recognize({ bytes: pdf() }))).toBe("ocr_unavailable");
  });

  it("is unavailable when language data is missing or the data directory is world-writable", async () => {
    const missing = setup({}, undefined, { languages: ["eng", "fra"] });
    expect(await codeOf(missing.service.recognize({ bytes: png(10, 10), languages: ["fra"] }))).toBe("ocr_unavailable");

    const open = setup();
    chmodSync(open.install.tessdataDir, 0o777);
    expect(await codeOf(open.service.recognize({ bytes: png(10, 10) }))).toBe("ocr_unavailable");

    const empty = setup();
    writeFileSync(join(empty.install.tessdataDir, "eng.traineddata"), "");
    expect(await codeOf(empty.service.recognize({ bytes: png(10, 10) }))).toBe("ocr_unavailable");
  });

  it("is unavailable when the temp directory cannot be used", async () => {
    const { service } = setup({}, undefined, { tempDir: "/nonexistent/tmp" });
    expect(await codeOf(service.recognize({ bytes: png(10, 10) }))).toBe("ocr_unavailable");
    expect((await service.status()).missing).toContain("tempDir");
  });

  it("refuses bad configuration when the service is created, naming the setting only", () => {
    const install = fakeInstall();
    installs.push(install);
    expect(() => createOcrService({ ...install.config, tessdataDir: "relative" })).toThrow("Invalid offline OCR configuration: tessdataDir");
    expect(() => createOcrService({ ...install.config, limits: { maxPages: 500 } })).toThrow("Invalid offline OCR configuration: maxPages");
  });

  it("exposes its limits, languages and media types", () => {
    const { service } = setup();
    expect(service.limits.maxPages).toBe(5);
    expect(service.languages).toEqual(["eng", "deu"]);
    expect(service.defaultLanguages).toEqual(["eng"]);
    expect(service.supportsMimeType("image/jpeg")).toBe(true);
    expect(service.supportsMimeType("text/plain")).toBe(false);
  });
});

describe("sweepStaleOcrDirs", () => {
  it("removes only old, private job directories of this user", async () => {
    const install = fakeInstall();
    installs.push(install);
    const old = new Date(Date.now() - 2 * 3_600_000);
    const makeDir = (name: string, mode: number, age?: Date): string => {
      const path = join(install.tempDir, name);
      mkdirSync(path);
      writeFileSync(join(path, "scan.png"), "x");
      chmodSync(path, mode);
      if (age) utimesSync(path, age, age);
      return path;
    };
    makeDir("mbocr-AAAAAA", 0o700, old);
    makeDir("mbocr-BBBBBB", 0o700); // too fresh
    makeDir("mbocr-DDDDDD", 0o755, old); // not private
    makeDir("other-EEEEEE", 0o700, old); // not ours by name
    makeDir("mbocr-short", 0o700, old); // not a job directory name
    const target = makeDir("target", 0o700, old);
    symlinkSync(target, join(install.tempDir, "mbocr-CCCCCC"));

    expect(await sweepStaleOcrDirs(install.tempDir)).toBe(1);
    expect(readdirSync(install.tempDir).sort()).toEqual(["mbocr-BBBBBB", "mbocr-CCCCCC", "mbocr-DDDDDD", "mbocr-short", "other-EEEEEE", "target"]);
    expect(existsSync(join(target, "scan.png"))).toBe(true);
  });

  it("validates its arguments and tolerates a missing directory", async () => {
    expect(await sweepStaleOcrDirs("/nonexistent/dir")).toBe(0);
    expect(await codeOf(sweepStaleOcrDirs("/tmp", 1000))).toBe("ocr_invalid_input");
  });
});

describe("production runner, end to end with script stand-ins", () => {
  function scripted(): { install: FakeInstall; service: OcrService; fixture: string } {
    const install = fakeInstall();
    installs.push(install);
    const fixture = join(install.root, "page.fixture.png");
    writeFileSync(fixture, png(1000, 1400));
    const bin = (name: string): string => install.config.binaries?.[name as "tesseract"] as string;
    const write = (name: string, body: string): void => {
      writeFileSync(bin(name), `#!/bin/sh\n${body}\n`);
      chmodSync(bin(name), 0o755);
    };
    write("tesseract", `printf 'text from %s|%s\\n' "$(basename "$1")" "$(basename "$HOME" | cut -c1-6)"`);
    write(
      "pdfinfo",
      `if [ "$1" = "-f" ]; then printf 'Pages: 2\\nPage 1 size: 595 x 842 pts (A4)\\nPage 1 rot: 0\\nPage 2 size: 595 x 842 pts (A4)\\nPage 2 rot: 0\\n'; else printf 'Title: x\\nPages: 2\\nPage size: 595 x 842 pts (A4)\\n'; fi`,
    );
    write("pdftoppm", `for a; do last="$a"; done\ncp '${fixture}' "$last.png"`);
    return { install, service: createOcrService(install.config), fixture };
  }

  it("reads an image and a PDF through real processes and leaves nothing behind", async () => {
    const { install, service } = scripted();
    const image = await service.recognize({ bytes: png(100, 100) });
    expect(image.text).toBe("text from image.png|mbocr-");
    const document = await service.recognize({ bytes: pdf() });
    expect(document).toMatchObject({ pagesTotal: 2, pagesProcessed: 2, truncated: false, format: "pdf" });
    expect(document.text).toBe("text from page.png|mbocr-\n\ntext from page.png|mbocr-");
    expect(install.jobDirs()).toEqual([]);
  });

  it("times a stuck tool out through the real runner and cleans up", async () => {
    const { install } = scripted();
    writeFileSync(install.config.binaries?.tesseract as string, "#!/bin/sh\nsleep 30\n");
    const service = createOcrService({ ...install.config, limits: { timeoutMs: 1_000, deadlineMs: 2_000 } });
    const started = Date.now();
    expect(await codeOf(service.recognize({ bytes: png(10, 10) }))).toBe("ocr_timeout");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(install.jobDirs()).toEqual([]);
  }, 15_000);

  it("aborts a running tool through the real runner and cleans up", async () => {
    const { install } = scripted();
    writeFileSync(install.config.binaries?.tesseract as string, "#!/bin/sh\nsleep 30\n");
    const service = createOcrService(install.config);
    const controller = new AbortController();
    const running = service.recognize({ bytes: png(10, 10), signal: controller.signal });
    await vi.waitFor(() => expect(install.jobDirs().length).toBe(1));
    controller.abort();
    expect(await codeOf(running)).toBe("ocr_aborted");
    expect(install.jobDirs()).toEqual([]);
  }, 15_000);
});
