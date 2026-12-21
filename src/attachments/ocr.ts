/**
 * Opt-in, bounded, offline OCR for scanned PDFs and images.
 *
 * Integration surface for the later `get_attachment` wiring: `createOcrService(config, deps?)` returns an
 * `OcrService`; `recognize({ bytes, languages?, maxTextBytes?, signal? })` returns the recognised text, a
 * truncation flag and page counts, or throws an `OcrError` with a fixed code (`ocrErrorToAdapterCode` maps
 * it onto the adapter codes). Nothing is enabled by default: without an `OcrConfig` there is no service.
 *
 * The engine is the preinstalled `tesseract` and, for PDFs, `pdfinfo` and `pdftoppm` (poppler). Nothing is
 * installed or downloaded, language data comes from the operator's local directory only, and nothing is
 * cached or kept: every job runs in its own private (0700) temporary directory that is removed in a
 * `finally`, including after a timeout, an abort or a failure.
 *
 * Before a tool sees the input, the module checks the size, the type from the bytes, the declared image
 * size, the real PDF page count and the pixel size each page would be rendered at. Tools run with argument
 * arrays and an allow-listed environment (see `ocr-runner.ts`) under a per-tool timeout and an overall
 * deadline, with capped output and a bounded number of concurrent jobs. The recognised text is untrusted.
 */
import { constants } from "node:fs";
import { access, chmod, lstat, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OcrError } from "./ocr-errors.js";
import { detectOcrKind, imageExtension, isOcrMimeType, readImageInfo, type OcrImageFormat, type OcrInputKind } from "./ocr-image.js";
import {
  MAX_REQUEST_LANGUAGES,
  isValidLanguageCode,
  resolveOcrConfig,
  type OcrConfig,
  type OcrLimits,
  type ResolvedOcrConfig,
} from "./ocr-limits.js";
import { checkRenderedPage, parsePdfInfo, planPage, renderArgs, type PagePlan } from "./ocr-pdf.js";
import { spawnRunner, type OcrCommandResult, type OcrRunner } from "./ocr-runner.js";
import { extractText } from "./text.js";

export { OcrError, ocrErrorToAdapterCode, type OcrErrorCode } from "./ocr-errors.js";
export { isOcrMimeType } from "./ocr-image.js";
export {
  OcrConfigError,
  ocrConfigFromEnv,
  resolveOcrLimits,
  type OcrConfig,
  type OcrLimits,
} from "./ocr-limits.js";
export { spawnRunner, type OcrCommand, type OcrCommandResult, type OcrRunner } from "./ocr-runner.js";

export interface OcrRequest {
  /** The decoded attachment. Its size is limited by `limits.maxInputBytes`. */
  bytes: Uint8Array;
  /** Languages to use, each from the operator's allow-list (at most 3). Default: the configured defaults. */
  languages?: readonly string[];
  /** The caller's text budget in UTF-8 bytes (for example `max_bytes`). Capped by `limits.maxTextBytes`. */
  maxTextBytes?: number;
  signal?: AbortSignal;
}

export interface OcrResult {
  /** Untrusted text recognised in the document. May be empty (a blank page, or no text found). */
  text: string;
  /** UTF-8 size of `text`. At most the effective text budget. */
  textBytes: number;
  /** True when the text was cut, the tool output was capped, or pages were left unread (page, pixel or text budget). */
  truncated: boolean;
  format: OcrInputKind;
  /** Pages in the document (1 for an image). */
  pagesTotal: number;
  /** Pages that were read. */
  pagesProcessed: number;
  languages: string[];
}

export interface OcrStatus {
  ready: boolean;
  /** Names of what is missing or unsafe, for example `tesseract` or `language:eng`. Never paths or content. */
  missing: string[];
}

export interface OcrService {
  readonly limits: OcrLimits;
  /** The operator's language allow-list. */
  readonly languages: readonly string[];
  readonly defaultLanguages: readonly string[];
  /** Whether a declared media type is worth offering OCR for. `recognize` decides by the bytes. */
  supportsMimeType(mimeType: string): boolean;
  /** Read-only check that the tools, language data and temp directory are usable. For startup logging. */
  status(): Promise<OcrStatus>;
  /** How many job directories could not be removed since this service was created. */
  cleanupFailures(): number;
  recognize(request: OcrRequest): Promise<OcrResult>;
}

/**
 * Reported when the private job directory could not be removed. It carries a fixed code and nothing else: no
 * path, no file name, no error text, no content. `sweepStaleOcrDirs` removes what is left on its next run.
 */
export interface OcrCleanupFailure {
  code: "ocr_cleanup_failed";
}

export interface OcrDeps {
  /** Test seam. Default: `spawnRunner`. */
  runner?: OcrRunner;
  /**
   * Called (at most once per job) when a job directory could not be removed. Wire it to a content-free log
   * line or metric. An exception thrown by the callback is ignored.
   */
  onCleanupFailure?: (event: OcrCleanupFailure) => void;
}

/** Capture caps of the tools. */
const STDERR_CAP_BYTES = 16 * 1024;
const PDFINFO_STDOUT_CAP_BYTES = 256 * 1024;
const PDFTOPPM_STDOUT_CAP_BYTES = 4 * 1024;
/** Extra bytes of tesseract output beyond the text budget, so that stripping blanks can still fill the budget. */
const TEXT_SLACK_BYTES = 64 * 1024;
const PNG_HEADER_BYTES = 24;
const WORK_DIR_PREFIX = "mbocr-";

export function createOcrService(config: OcrConfig, deps: OcrDeps = {}): OcrService {
  const resolved = resolveOcrConfig(config);
  const runner = deps.runner ?? spawnRunner;
  const limiter = new Limiter(resolved.limits.maxConcurrent, resolved.limits.maxQueued);
  let cleanupFailures = 0;
  const reportCleanupFailure = (): void => {
    cleanupFailures += 1;
    try {
      deps.onCleanupFailure?.({ code: "ocr_cleanup_failed" });
    } catch {
      // A failing callback must not change the outcome of the job.
    }
  };

  return {
    limits: resolved.limits,
    languages: resolved.languages,
    defaultLanguages: resolved.defaultLanguages,
    supportsMimeType: isOcrMimeType,
    status: async () => {
      const missing = await findMissing(resolved, ["tesseract", "pdfinfo", "pdftoppm"], resolved.defaultLanguages.concat(resolved.languages));
      const tempOk = await usableDirectory(resolved.tempDir ?? tmpdir());
      if (!tempOk) missing.push("tempDir");
      return { ready: missing.length === 0, missing };
    },
    cleanupFailures: () => cleanupFailures,
    recognize: async (request) => {
      const signal = typeof request === "object" && request !== null ? request.signal : undefined;
      try {
        if (typeof request !== "object" || request === null) throw new OcrError("ocr_invalid_input");
        return await recognize(resolved, runner, limiter, request, reportCleanupFailure);
      } catch (err) {
        if (signal?.aborted) throw new OcrError("ocr_aborted");
        if (err instanceof OcrError) throw err;
        throw new OcrError("ocr_failed"); // the original error is dropped: it may carry paths or content
      }
    },
  };
}

type ToolName = "tesseract" | "pdfinfo" | "pdftoppm";

async function recognize(config: ResolvedOcrConfig, runner: OcrRunner, limiter: Limiter, request: OcrRequest, reportCleanupFailure: () => void): Promise<OcrResult> {
  const { limits } = config;
  const { signal } = request;
  throwIfAborted(signal);

  // --- Arguments and input, before a slot or a tool is used ---
  const bytes = request.bytes;
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new OcrError("ocr_invalid_input");
  if (bytes.length > limits.maxInputBytes) throw new OcrError("ocr_too_large");

  let textBudget = limits.maxTextBytes;
  if (request.maxTextBytes !== undefined) {
    if (!Number.isSafeInteger(request.maxTextBytes) || request.maxTextBytes < 1) throw new OcrError("ocr_invalid_input");
    textBudget = Math.min(request.maxTextBytes, limits.maxTextBytes);
  }
  const languages = resolveLanguages(config, request.languages);

  const kind = detectOcrKind(bytes);
  if (kind === undefined) throw new OcrError("ocr_unsupported");
  if (kind !== "pdf") {
    const info = readImageInfo(bytes, kind);
    checkImageSize(info.width, info.height, limits);
  }

  const release = await limiter.acquire(signal);
  try {
    const deadlineAt = Date.now() + limits.deadlineMs;
    const needed: ToolName[] = kind === "pdf" ? ["tesseract", "pdfinfo", "pdftoppm"] : ["tesseract"];
    const tools = await locateTools(config, needed, languages);
    const workDir = await createWorkDir(config.tempDir ?? tmpdir());
    let outcome: OcrResult;
    try {
      const job = new Job(config, runner, tools, workDir, deadlineAt, signal, languages, textBudget);
      outcome = kind === "pdf" ? await job.pdf(bytes) : await job.image(bytes, kind);
    } finally {
      if (!(await removeDirectory(workDir))) reportCleanupFailure();
    }
    // Cancellation and the deadline are honoured up to the moment the result is returned, so also after the
    // last tool and after the cleanup: a result that arrives late or after an abort is never handed back.
    throwIfAborted(signal);
    if (Date.now() > deadlineAt) throw new OcrError("ocr_timeout");
    return outcome;
  } finally {
    release();
  }
}

function resolveLanguages(config: ResolvedOcrConfig, requested: readonly string[] | undefined): string[] {
  const list = requested === undefined ? config.defaultLanguages : requested;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_REQUEST_LANGUAGES) throw new OcrError("ocr_invalid_input");
  const out: string[] = [];
  for (const language of list) {
    if (!isValidLanguageCode(language) || !config.languages.includes(language) || out.includes(language)) throw new OcrError("ocr_invalid_input");
    out.push(language);
  }
  return out;
}

function checkImageSize(width: number, height: number, limits: OcrLimits): void {
  if (width > limits.maxDimension || height > limits.maxDimension || width * height > limits.maxPixelsPerPage) {
    throw new OcrError("ocr_too_large");
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new OcrError("ocr_aborted");
}

/** One OCR job: runs the tools one after the other inside its private directory. */
class Job {
  constructor(
    private readonly config: ResolvedOcrConfig,
    private readonly runner: OcrRunner,
    private readonly tools: Readonly<Record<string, string>>,
    private readonly workDir: string,
    private readonly deadlineAt: number,
    private readonly signal: AbortSignal | undefined,
    private readonly languages: readonly string[],
    private readonly textBudget: number,
  ) {}

  async image(bytes: Uint8Array, format: OcrImageFormat): Promise<OcrResult> {
    const path = join(this.workDir, `image.${imageExtension(format)}`);
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    const page = await this.recognizePage(path, this.textBudget);
    return this.result(format, 1, 1, [page.text], page.capped);
  }

  async pdf(bytes: Uint8Array): Promise<OcrResult> {
    const { limits } = this.config;
    const path = join(this.workDir, "input.pdf");
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });

    // 1. The real page count, then the size of every page that may be read. Nothing is rendered yet.
    const countOutput = await this.tool("pdfinfo", [path], PDFINFO_STDOUT_CAP_BYTES, "ocr_invalid_input");
    const { pages } = parsePdfInfo(countOutput.toString("utf8"), 0);
    const toRead = Math.min(pages, limits.maxPages);
    const sizeOutput = await this.tool("pdfinfo", ["-f", "1", "-l", String(toRead), path], PDFINFO_STDOUT_CAP_BYTES, "ocr_invalid_input");
    const info = parsePdfInfo(sizeOutput.toString("utf8"), toRead);
    if (info.pages !== pages) throw new OcrError("ocr_invalid_input");

    const plans: PagePlan[] = [];
    let totalPixels = 0;
    for (const size of info.sizes) {
      const plan = planPage(size, limits); // throws for a page over the per-page limits, before anything is rendered
      if (totalPixels + plan.pixels > limits.maxTotalPixels) break;
      totalPixels += plan.pixels;
      plans.push(plan);
    }

    // 2. Render and read one page at a time, so at most one rendered page exists on disk.
    const texts: string[] = [];
    let usedBytes = 0;
    let capped = false;
    let processed = 0;
    let renderedPixels = 0;
    for (const [index, plan] of plans.entries()) {
      if (usedBytes >= this.textBudget) break; // the budget is spent; the remaining pages stay unread
      const target = join(this.workDir, "page");
      const rendered = `${target}.png`;
      await this.tool("pdftoppm", renderArgs(path, target, index + 1, plan.scaleTo), PDFTOPPM_STDOUT_CAP_BYTES, "ocr_failed");
      // What was really rendered must match the plan and the running total before tesseract sees it.
      const size = await this.checkRenderedFile(rendered);
      renderedPixels = checkRenderedPage(size, plan, renderedPixels, limits);
      const page = await this.recognizePage(rendered, this.textBudget - usedBytes);
      await removeFile(rendered);
      processed += 1;
      texts.push(page.text);
      usedBytes = Buffer.byteLength(joinPages(texts));
      if (page.capped) {
        capped = true;
        break;
      }
    }
    return this.result("pdf", pages, processed, texts, capped);
  }

  /** The rendered page must be a small regular file whose PNG header stays within the limits. Returns the header's size. */
  private async checkRenderedFile(path: string): Promise<{ width: number; height: number }> {
    const { limits } = this.config;
    let size: number;
    try {
      const info = await lstat(path);
      if (!info.isFile()) throw new OcrError("ocr_failed");
      size = info.size;
    } catch (err) {
      if (err instanceof OcrError) throw err;
      throw new OcrError("ocr_failed");
    }
    if (size > limits.maxRenderedBytes) throw new OcrError("ocr_too_large");
    if (size < PNG_HEADER_BYTES) throw new OcrError("ocr_failed");

    const header = Buffer.alloc(PNG_HEADER_BYTES);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await handle.read(header, 0, PNG_HEADER_BYTES, 0);
    } finally {
      await handle.close();
    }
    if (detectOcrKind(header) !== "png") throw new OcrError("ocr_failed");
    const info = readImageInfo(header, "png");
    checkImageSize(info.width, info.height, limits);
    return { width: info.width, height: info.height };
  }

  /** Runs tesseract on one image file. The output is capped, so `capped` means the page had more text than fits. */
  private async recognizePage(imagePath: string, remainingBytes: number): Promise<{ text: string; capped: boolean }> {
    const cap = remainingBytes + TEXT_SLACK_BYTES;
    const result = await this.run("tesseract", [imagePath, "stdout", "-l", this.languages.join("+"), "--tessdata-dir", this.config.tessdataDir, "--psm", "3"], cap);
    if (!result.stdoutOverflow && result.exitCode !== 0) throw new OcrError("ocr_failed");
    return { text: normalizeOcrText(result.stdout), capped: result.stdoutOverflow };
  }

  /** A tool that must exit 0 with its whole output; `failure` is the error for a non-zero exit. */
  private async tool(name: ToolName, args: string[], maxStdoutBytes: number, failure: "ocr_failed" | "ocr_invalid_input"): Promise<Buffer> {
    const result = await this.run(name, args, maxStdoutBytes);
    if (result.stdoutOverflow || result.exitCode !== 0) throw new OcrError(failure);
    return result.stdout;
  }

  private async run(name: ToolName, args: string[], maxStdoutBytes: number): Promise<OcrCommandResult> {
    throwIfAborted(this.signal);
    const remaining = this.deadlineAt - Date.now();
    if (remaining <= 0) throw new OcrError("ocr_timeout");
    const output = await this.runner({
      file: this.tools[name] as string,
      args,
      cwd: this.workDir,
      env: childEnvironment(this.workDir, this.config.tessdataDir),
      timeoutMs: Math.min(this.config.limits.timeoutMs, remaining),
      maxStdoutBytes,
      maxStderrBytes: STDERR_CAP_BYTES,
      ...(this.signal ? { signal: this.signal } : {}),
    });
    // The response of the last tool counts too: a result that arrives after an abort or past the deadline is dropped.
    throwIfAborted(this.signal);
    if (Date.now() > this.deadlineAt) throw new OcrError("ocr_timeout");
    return output;
  }

  private result(format: OcrInputKind, pagesTotal: number, pagesProcessed: number, texts: string[], capped: boolean): OcrResult {
    const cut = extractText(Buffer.from(joinPages(texts), "utf8"), this.textBudget);
    return {
      text: cut.text,
      textBytes: cut.textBytes,
      truncated: capped || cut.truncated || pagesProcessed < pagesTotal,
      format,
      pagesTotal,
      pagesProcessed,
      languages: [...this.languages],
    };
  }
}

function joinPages(texts: readonly string[]): string {
  return texts.filter((text) => text !== "").join("\n\n");
}

/** The only environment a tool gets: fixed values, and every writable location inside the job directory. */
function childEnvironment(workDir: string, tessdataDir: string): Record<string, string> {
  return {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    LANG: "C",
    HOME: workDir,
    TMPDIR: workDir,
    XDG_CACHE_HOME: workDir,
    XDG_CONFIG_HOME: workDir,
    TESSDATA_PREFIX: tessdataDir,
    OMP_THREAD_LIMIT: "1",
  };
}

/**
 * Turns tool output into plain text: lossy UTF-8 decoding, one newline style, no control characters, no
 * bidirectional overrides, no byte order mark, trailing blanks and runs of blank lines removed.
 */
export function normalizeOcrText(output: Uint8Array | string): string {
  const decoded = typeof output === "string" ? output : new TextDecoder("utf-8").decode(output);
  return decoded
    .replace(/\r\n|[\r\f\u0085\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// --- Binaries, language data and the work directory ---

async function isUsableFile(path: string, executable: boolean): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile() || (info.mode & 0o002) !== 0) return false; // not writable by everyone
    if (executable) {
      if ((info.mode & 0o111) === 0) return false;
      await access(path, constants.X_OK);
    } else if (info.size === 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function usableDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function locateTool(config: ResolvedOcrConfig, name: ToolName): Promise<string | undefined> {
  const explicit = config.binaries[name];
  const candidates = explicit === undefined ? config.searchDirs.map((dir) => join(dir, name)) : [explicit];
  for (const candidate of candidates) {
    if (await isUsableFile(candidate, true)) return candidate;
  }
  return undefined;
}

async function findMissing(config: ResolvedOcrConfig, names: readonly ToolName[], languages: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const name of names) {
    if ((await locateTool(config, name)) === undefined) missing.push(name);
  }
  try {
    const info = await stat(config.tessdataDir);
    if (!info.isDirectory() || (info.mode & 0o002) !== 0) missing.push("tessdata");
  } catch {
    missing.push("tessdata");
  }
  for (const language of new Set(languages)) {
    if (!(await isUsableFile(join(config.tessdataDir, `${language}.traineddata`), false))) missing.push(`language:${language}`);
  }
  return missing;
}

async function locateTools(config: ResolvedOcrConfig, names: readonly ToolName[], languages: readonly string[]): Promise<Record<string, string>> {
  const tools: Record<string, string> = {};
  for (const name of names) {
    const path = await locateTool(config, name);
    if (path === undefined) throw new OcrError("ocr_unavailable");
    tools[name] = path;
  }
  try {
    const info = await stat(config.tessdataDir);
    if (!info.isDirectory() || (info.mode & 0o002) !== 0) throw new OcrError("ocr_unavailable");
  } catch {
    throw new OcrError("ocr_unavailable");
  }
  for (const language of languages) {
    if (!(await isUsableFile(join(config.tessdataDir, `${language}.traineddata`), false))) throw new OcrError("ocr_unavailable");
  }
  return tools;
}

/** A new private directory (mode 0700, owned by this process), or `ocr_unavailable`. */
async function createWorkDir(base: string): Promise<string> {
  let dir: string;
  try {
    dir = await mkdtemp(join(base, WORK_DIR_PREFIX));
  } catch {
    throw new OcrError("ocr_unavailable");
  }
  try {
    await chmod(dir, 0o700);
    const info = await lstat(dir);
    const uid = process.getuid?.();
    if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)) throw new Error("unsafe");
    return dir;
  } catch {
    await removeDirectory(dir);
    throw new OcrError("ocr_unavailable");
  }
}

/** Removes a directory tree. Returns false when it could not be removed; `sweepStaleOcrDirs` removes what is left. */
async function removeDirectory(path: string): Promise<boolean> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 2 });
    return true;
  } catch {
    return false;
  }
}

async function removeFile(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // The job directory is removed afterwards anyway.
  }
}

/**
 * Removes job directories that a crashed or killed server left behind: only entries named like a job
 * directory (`mbocr-` plus six characters), owned by this user, mode 0700 and not modified for `maxAgeMs`.
 * Intended for startup. Returns how many were removed. Never follows symbolic links.
 */
export async function sweepStaleOcrDirs(tempDir: string = tmpdir(), maxAgeMs: number = 3_600_000): Promise<number> {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 60_000) throw new OcrError("ocr_invalid_input");
  let removed = 0;
  let names: string[];
  try {
    names = await readdir(tempDir);
  } catch {
    return 0;
  }
  const uid = process.getuid?.();
  for (const name of names) {
    if (!/^mbocr-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(tempDir, name);
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)) continue;
      if (Date.now() - info.mtimeMs < maxAgeMs) continue;
      await rm(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Leave it for the next sweep.
    }
  }
  return removed;
}

/** At most `max` jobs at once and `maxQueued` waiting; a waiting job leaves the queue when its signal aborts. */
class Limiter {
  private active = 0;
  private readonly queue: Array<{ grant: () => void; reject: (error: OcrError) => void }> = [];

  constructor(
    private readonly max: number,
    private readonly maxQueued: number,
  ) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new OcrError("ocr_aborted"));
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(this.releaser());
    }
    if (this.queue.length >= this.maxQueued) return Promise.reject(new OcrError("ocr_busy"));
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.releaser());
        },
        reject,
      };
      const onAbort = (): void => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new OcrError("ocr_aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next.grant(); // the slot passes to the next job without being freed
      else this.active -= 1;
    };
  }
}
