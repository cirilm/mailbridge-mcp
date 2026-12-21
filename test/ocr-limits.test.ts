/**
 * Tests of the OCR limits, operator configuration and the optional environment reader.
 */
import { describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "../src/attachments/limits.js";
import { OcrConfigError, ocrConfigFromEnv, resolveOcrConfig, resolveOcrLimits, type OcrConfig } from "../src/attachments/ocr-limits.js";
import { OcrError, ocrErrorToAdapterCode, type OcrErrorCode } from "../src/attachments/ocr-errors.js";

function configError(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof OcrConfigError) return err.message;
    throw err;
  }
  throw new Error("expected an OcrConfigError");
}

describe("resolveOcrLimits", () => {
  it("has bounded defaults", () => {
    const limits = resolveOcrLimits();
    expect(limits).toMatchObject({ maxInputBytes: MAX_ATTACHMENT_BYTES, maxPages: 5, dpi: 200, maxConcurrent: 1, maxQueued: 4, maxTextBytes: 200_000 });
    expect(Object.isFrozen(limits)).toBe(true);
  });

  it("accepts values on the range boundaries", () => {
    expect(resolveOcrLimits({ maxPages: 1, dpi: 72, maxConcurrent: 4, maxQueued: 0 })).toMatchObject({ maxPages: 1, dpi: 72, maxConcurrent: 4, maxQueued: 0 });
    expect(resolveOcrLimits({ maxPages: 20, dpi: 300 })).toMatchObject({ maxPages: 20, dpi: 300 });
  });

  it.each([
    ["maxPages", 0],
    ["maxPages", 21],
    ["dpi", 71],
    ["dpi", 301],
    ["maxInputBytes", MAX_ATTACHMENT_BYTES + 1],
    ["maxTextBytes", 2_000_001],
    ["maxConcurrent", 5],
    ["maxQueued", -1],
    ["timeoutMs", 999],
    ["maxPixelsPerPage", 40_000_001],
    ["maxPages", 1.5],
    ["maxPages", Number.NaN],
    ["maxPages", Number.POSITIVE_INFINITY],
  ] as const)("refuses %s = %s instead of clamping it", (key, value) => {
    expect(configError(() => resolveOcrLimits({ [key]: value }))).toBe(`Invalid offline OCR configuration: ${key}`);
  });

  it("keeps the budgets consistent", () => {
    expect(configError(() => resolveOcrLimits({ maxPixelsPerPage: 20_000_000, maxTotalPixels: 10_000_000 }))).toContain("maxTotalPixels");
    expect(configError(() => resolveOcrLimits({ timeoutMs: 60_000, deadlineMs: 30_000 }))).toContain("deadlineMs");
  });
});

describe("resolveOcrConfig", () => {
  const base: OcrConfig = { tessdataDir: "/srv/tessdata", languages: ["eng", "deu"] };

  it("applies defaults", () => {
    const resolved = resolveOcrConfig(base);
    expect(resolved.defaultLanguages).toEqual(["eng"]);
    expect(resolved.searchDirs).toEqual(["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/bin"]);
    expect(resolved.binaries).toEqual({});
    expect(resolved.tempDir).toBeUndefined();
  });

  it.each([
    ["a relative tessdata directory", { ...base, tessdataDir: "tessdata" }, "tessdataDir"],
    ["an empty tessdata directory", { ...base, tessdataDir: "" }, "tessdataDir"],
    ["a NUL in the tessdata directory", { ...base, tessdataDir: "/srv/\0x" }, "tessdataDir"],
    ["no languages", { ...base, languages: [] }, "languages"],
    ["a language with a path", { ...base, languages: ["../eng"] }, "languages"],
    ["a language with an option prefix", { ...base, languages: ["-c"] }, "languages"],
    ["a duplicate language", { ...base, languages: ["eng", "eng"] }, "languages"],
    ["a default outside the allow-list", { ...base, defaultLanguages: ["fra"] }, "defaultLanguages"],
    ["a relative binary", { ...base, binaries: { tesseract: "tesseract" } }, "binaries.tesseract"],
    ["a relative search directory", { ...base, searchDirs: ["bin"] }, "searchDirs"],
    ["a relative temp directory", { ...base, tempDir: "tmp" }, "tempDir"],
  ] as const)("rejects %s", (_name, config, setting) => {
    expect(configError(() => resolveOcrConfig(config as OcrConfig))).toBe(`Invalid offline OCR configuration: ${setting}`);
  });
});

describe("ocrConfigFromEnv", () => {
  const dir = "/srv/tessdata";

  it("is off unless OCR_ENABLED is true", () => {
    expect(ocrConfigFromEnv({})).toBeUndefined();
    expect(ocrConfigFromEnv({ OCR_ENABLED: "false", OCR_TESSDATA_DIR: dir })).toBeUndefined();
    expect(ocrConfigFromEnv({ OCR_ENABLED: "  " })).toBeUndefined();
    expect(configError(() => ocrConfigFromEnv({ OCR_ENABLED: "yes" }))).toContain("OCR_ENABLED");
  });

  it("requires the data directory and languages when enabled", () => {
    expect(configError(() => ocrConfigFromEnv({ OCR_ENABLED: "true", OCR_LANGUAGES: "eng" }))).toContain("OCR_TESSDATA_DIR");
    expect(configError(() => ocrConfigFromEnv({ OCR_ENABLED: "true", OCR_TESSDATA_DIR: dir }))).toContain("OCR_LANGUAGES");
  });

  it("reads every setting", () => {
    const config = ocrConfigFromEnv({
      OCR_ENABLED: "true",
      OCR_TESSDATA_DIR: dir,
      OCR_LANGUAGES: "eng, deu",
      OCR_DEFAULT_LANGUAGES: "deu",
      OCR_TESSERACT_PATH: "/opt/t/tesseract",
      OCR_PDFINFO_PATH: "/opt/t/pdfinfo",
      OCR_PDFTOPPM_PATH: "/opt/t/pdftoppm",
      OCR_TEMP_DIR: "/var/tmp",
      OCR_MAX_PAGES: "3",
      OCR_DPI: "150",
      OCR_MAX_CONCURRENT: "2",
    });
    expect(config).toEqual({
      tessdataDir: dir,
      languages: ["eng", "deu"],
      defaultLanguages: ["deu"],
      tempDir: "/var/tmp",
      binaries: { tesseract: "/opt/t/tesseract", pdfinfo: "/opt/t/pdfinfo", pdftoppm: "/opt/t/pdftoppm" },
      limits: { maxPages: 3, dpi: 150, maxConcurrent: 2 },
    });
  });

  it("fails at startup on bad values and names the setting, never the value", () => {
    const good = { OCR_ENABLED: "true", OCR_TESSDATA_DIR: dir, OCR_LANGUAGES: "eng" };
    for (const [name, value] of [
      ["OCR_MAX_PAGES", "ten"],
      ["OCR_MAX_PAGES", "-1"],
      ["OCR_MAX_PAGES", "999"],
      ["OCR_DPI", "1e3"],
      ["OCR_LANGUAGES", "eng,,deu"],
      ["OCR_TESSDATA_DIR", "relative/secret-value"],
    ]) {
      const message = configError(() => ocrConfigFromEnv({ ...good, [name as string]: value }));
      expect(message).toContain(name as string);
      expect(message).not.toContain(value as string);
    }
  });
});

describe("OcrError", () => {
  const codes: OcrErrorCode[] = ["ocr_unavailable", "ocr_busy", "ocr_unsupported", "ocr_invalid_input", "ocr_too_large", "ocr_timeout", "ocr_aborted", "ocr_failed"];

  it("has a fixed message per code and keeps nothing else", () => {
    const messages = new Set<string>();
    for (const code of codes) {
      const error = new OcrError(code);
      expect(error.code).toBe(code);
      expect(error.cause).toBeUndefined();
      expect(Object.keys(error).sort()).toEqual(["code", "name"]);
      messages.add(error.message);
    }
    expect(messages.size).toBe(codes.length);
  });

  it("maps onto the adapter codes", () => {
    expect(ocrErrorToAdapterCode("ocr_too_large")).toBe("too_large");
    expect(ocrErrorToAdapterCode("ocr_busy")).toBe("rate_limited");
    expect(ocrErrorToAdapterCode("ocr_unsupported")).toBe("unsupported_content");
    expect(ocrErrorToAdapterCode("ocr_invalid_input")).toBe("unsupported_content");
    expect(ocrErrorToAdapterCode("ocr_timeout")).toBe("provider_error");
  });
});
