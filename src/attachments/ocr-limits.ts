/**
 * Limits and operator configuration of offline OCR. Nothing here performs I/O.
 *
 * OCR is opt-in: there is no default configuration. An operator supplies the directory that holds the
 * language data (`<lang>.traineddata`) and the allow-list of languages; nothing is downloaded. Every limit
 * has a default and a hard maximum, and an out-of-range value is a configuration error (never silently
 * clamped), so a typo cannot widen the limits.
 */
import { isAbsolute } from "node:path";
import { MAX_ATTACHMENT_BYTES } from "./limits.js";

export interface OcrLimits {
  /** Largest input file in bytes. */
  maxInputBytes: number;
  /** Most PDF pages rendered and read. A longer PDF is read up to this page and the result is marked truncated. */
  maxPages: number;
  /** Render resolution for PDF pages. */
  dpi: number;
  /** Largest pixel count of one image or rendered page. Larger is refused before anything is rendered or read. */
  maxPixelsPerPage: number;
  /** Largest width or height in pixels. */
  maxDimension: number;
  /** Pixel budget over all pages of one PDF. Pages that would exceed it are not read and the result is truncated. */
  maxTotalPixels: number;
  /** Largest rendered page file in bytes. */
  maxRenderedBytes: number;
  /** Largest returned text in UTF-8 bytes. */
  maxTextBytes: number;
  /** Time allowed for one tool process. */
  timeoutMs: number;
  /** Time allowed for the whole job, from the moment it gets a slot. */
  deadlineMs: number;
  /** OCR jobs running at the same time. Each job runs its tools one after the other. */
  maxConcurrent: number;
  /** Jobs allowed to wait for a slot. More are refused with `ocr_busy`. */
  maxQueued: number;
}

interface Range {
  default: number;
  min: number;
  max: number;
}

const RANGES: Readonly<Record<keyof OcrLimits, Range>> = {
  maxInputBytes: { default: MAX_ATTACHMENT_BYTES, min: 1, max: MAX_ATTACHMENT_BYTES },
  maxPages: { default: 5, min: 1, max: 20 },
  dpi: { default: 200, min: 72, max: 300 },
  maxPixelsPerPage: { default: 16_000_000, min: 10_000, max: 40_000_000 },
  maxDimension: { default: 8_000, min: 100, max: 16_000 },
  maxTotalPixels: { default: 64_000_000, min: 10_000, max: 200_000_000 },
  maxRenderedBytes: { default: 32 * 1024 * 1024, min: 1024, max: 128 * 1024 * 1024 },
  maxTextBytes: { default: 200_000, min: 1, max: 2_000_000 },
  timeoutMs: { default: 60_000, min: 1_000, max: 300_000 },
  deadlineMs: { default: 120_000, min: 1_000, max: 600_000 },
  maxConcurrent: { default: 1, min: 1, max: 4 },
  maxQueued: { default: 4, min: 0, max: 32 },
};

/** Throws a configuration error (an operator-facing message that names the setting, never a value). */
export class OcrConfigError extends Error {
  readonly setting: string;

  constructor(setting: string) {
    super(`Invalid offline OCR configuration: ${setting}`);
    this.name = "OcrConfigError";
    this.setting = setting;
  }
}

export function resolveOcrLimits(partial: Partial<OcrLimits> = {}): OcrLimits {
  const out = {} as Record<keyof OcrLimits, number>;
  for (const key of Object.keys(RANGES) as (keyof OcrLimits)[]) {
    const range = RANGES[key];
    const value = partial[key] ?? range.default;
    if (!Number.isSafeInteger(value) || value < range.min || value > range.max) throw new OcrConfigError(key);
    out[key] = value;
  }
  if (out.maxTotalPixels < out.maxPixelsPerPage) throw new OcrConfigError("maxTotalPixels");
  if (out.deadlineMs < out.timeoutMs) throw new OcrConfigError("deadlineMs");
  return Object.freeze(out);
}

export interface OcrBinaryPaths {
  tesseract?: string;
  pdfinfo?: string;
  pdftoppm?: string;
}

/** Operator configuration. Absent configuration means OCR is off. */
export interface OcrConfig {
  /** Absolute directory with `<lang>.traineddata` files. Supplied by the operator, never downloaded. */
  tessdataDir: string;
  /** Allow-list of language codes, each with a `<lang>.traineddata` in `tessdataDir`. */
  languages: readonly string[];
  /** Languages used when a request names none. Default: the first allowed language. */
  defaultLanguages?: readonly string[];
  /** Absolute paths of the preinstalled tools. Missing ones are looked up in `searchDirs`. */
  binaries?: OcrBinaryPaths;
  /** Absolute directories searched for missing binaries, in order. Default: the standard system directories. Never `PATH`. */
  searchDirs?: readonly string[];
  /** Absolute directory for the private per-job directories. Default: the OS temp directory. */
  tempDir?: string;
  limits?: Partial<OcrLimits>;
}

export interface ResolvedOcrConfig {
  tessdataDir: string;
  languages: readonly string[];
  defaultLanguages: readonly string[];
  binaries: Readonly<OcrBinaryPaths>;
  searchDirs: readonly string[];
  tempDir: string | undefined;
  limits: OcrLimits;
}

/** Where missing binaries are looked up. The process `PATH` is deliberately not consulted. */
export const DEFAULT_SEARCH_DIRS: readonly string[] = ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/bin"];

/** A language code such as `eng`, `deu` or `chi_sim`. Script-style names with `/` are not accepted. */
const LANGUAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{1,31}$/;
export const MAX_REQUEST_LANGUAGES = 3;

export function isValidLanguageCode(value: unknown): value is string {
  return typeof value === "string" && LANGUAGE_PATTERN.test(value);
}

function absolutePath(value: unknown, setting: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 || value.includes("\0") || !isAbsolute(value)) {
    throw new OcrConfigError(setting);
  }
  return value;
}

function languageList(value: unknown, setting: string, max: number): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) throw new OcrConfigError(setting);
  const seen = new Set<string>();
  for (const item of value) {
    if (!isValidLanguageCode(item) || seen.has(item)) throw new OcrConfigError(setting);
    seen.add(item);
  }
  return Object.freeze([...seen]);
}

export function resolveOcrConfig(config: OcrConfig): ResolvedOcrConfig {
  const languages = languageList(config.languages, "languages", 32);
  const defaultLanguages = config.defaultLanguages === undefined
    ? Object.freeze([languages[0] as string])
    : languageList(config.defaultLanguages, "defaultLanguages", MAX_REQUEST_LANGUAGES);
  if (!defaultLanguages.every((language) => languages.includes(language))) throw new OcrConfigError("defaultLanguages");

  const binaries: OcrBinaryPaths = {};
  for (const name of ["tesseract", "pdfinfo", "pdftoppm"] as const) {
    const path = config.binaries?.[name];
    if (path !== undefined) binaries[name] = absolutePath(path, `binaries.${name}`);
  }
  const searchDirs = (config.searchDirs ?? DEFAULT_SEARCH_DIRS).map((dir) => absolutePath(dir, "searchDirs"));

  return {
    tessdataDir: absolutePath(config.tessdataDir, "tessdataDir"),
    languages,
    defaultLanguages,
    binaries: Object.freeze(binaries),
    searchDirs: Object.freeze(searchDirs),
    tempDir: config.tempDir === undefined ? undefined : absolutePath(config.tempDir, "tempDir"),
    limits: resolveOcrLimits(config.limits),
  };
}

type OcrEnv = Readonly<Record<string, string | undefined>>;

const ENV_LIMITS: Readonly<Record<string, keyof OcrLimits>> = {
  OCR_MAX_INPUT_BYTES: "maxInputBytes",
  OCR_MAX_PAGES: "maxPages",
  OCR_DPI: "dpi",
  OCR_MAX_PIXELS: "maxPixelsPerPage",
  OCR_MAX_DIMENSION: "maxDimension",
  OCR_MAX_TOTAL_PIXELS: "maxTotalPixels",
  OCR_MAX_TEXT_BYTES: "maxTextBytes",
  OCR_TIMEOUT_MS: "timeoutMs",
  OCR_DEADLINE_MS: "deadlineMs",
  OCR_MAX_CONCURRENT: "maxConcurrent",
  OCR_MAX_QUEUED: "maxQueued",
};

function envValue(env: OcrEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

function csv(value: string, setting: string): string[] {
  const items = value.split(",").map((item) => item.trim());
  if (items.some((item) => item === "")) throw new OcrConfigError(setting);
  return items;
}

/**
 * Optional helper for the later wiring: reads the OCR settings from environment variables.
 *
 * Returns `undefined` unless `OCR_ENABLED=true` (`false` or unset is off; anything else is an error).
 * When enabled, `OCR_TESSDATA_DIR` and `OCR_LANGUAGES` (comma separated) are required. Optional:
 * `OCR_DEFAULT_LANGUAGES`, `OCR_TESSERACT_PATH`, `OCR_PDFINFO_PATH`, `OCR_PDFTOPPM_PATH`, `OCR_TEMP_DIR` and the
 * limit variables in `ENV_LIMITS`. Errors name the setting, never its value.
 */
export function ocrConfigFromEnv(env: OcrEnv): OcrConfig | undefined {
  const enabled = envValue(env, "OCR_ENABLED");
  if (enabled === undefined || enabled === "false") return undefined;
  if (enabled !== "true") throw new OcrConfigError("OCR_ENABLED");

  const tessdataDir = envValue(env, "OCR_TESSDATA_DIR");
  if (tessdataDir === undefined) throw new OcrConfigError("OCR_TESSDATA_DIR");
  const languages = envValue(env, "OCR_LANGUAGES");
  if (languages === undefined) throw new OcrConfigError("OCR_LANGUAGES");

  const config: OcrConfig = { tessdataDir, languages: csv(languages, "OCR_LANGUAGES") };
  const defaults = envValue(env, "OCR_DEFAULT_LANGUAGES");
  if (defaults !== undefined) config.defaultLanguages = csv(defaults, "OCR_DEFAULT_LANGUAGES");
  const tempDir = envValue(env, "OCR_TEMP_DIR");
  if (tempDir !== undefined) config.tempDir = tempDir;

  const binaries: OcrBinaryPaths = {};
  const tesseract = envValue(env, "OCR_TESSERACT_PATH");
  if (tesseract !== undefined) binaries.tesseract = tesseract;
  const pdfinfo = envValue(env, "OCR_PDFINFO_PATH");
  if (pdfinfo !== undefined) binaries.pdfinfo = pdfinfo;
  const pdftoppm = envValue(env, "OCR_PDFTOPPM_PATH");
  if (pdftoppm !== undefined) binaries.pdftoppm = pdftoppm;
  if (Object.keys(binaries).length > 0) config.binaries = binaries;

  const limits: Partial<OcrLimits> = {};
  for (const [name, key] of Object.entries(ENV_LIMITS)) {
    const raw = envValue(env, name);
    if (raw === undefined) continue;
    if (!/^[0-9]{1,12}$/.test(raw)) throw new OcrConfigError(name);
    limits[key] = Number(raw);
  }
  if (Object.keys(limits).length > 0) config.limits = limits;

  try {
    resolveOcrConfig(config); // validate now so a bad value fails at startup
  } catch (err) {
    if (err instanceof OcrConfigError) throw new OcrConfigError(envNameOf(err.setting));
    throw err;
  }
  return config;
}

/** The environment variable behind a setting, so startup errors name what the operator actually set. */
function envNameOf(setting: string): string {
  const fixed: Readonly<Record<string, string>> = {
    tessdataDir: "OCR_TESSDATA_DIR",
    languages: "OCR_LANGUAGES",
    defaultLanguages: "OCR_DEFAULT_LANGUAGES",
    "binaries.tesseract": "OCR_TESSERACT_PATH",
    "binaries.pdfinfo": "OCR_PDFINFO_PATH",
    "binaries.pdftoppm": "OCR_PDFTOPPM_PATH",
    tempDir: "OCR_TEMP_DIR",
  };
  if (fixed[setting] !== undefined) return fixed[setting];
  for (const [name, key] of Object.entries(ENV_LIMITS)) {
    if (key === setting) return name;
  }
  return setting;
}
