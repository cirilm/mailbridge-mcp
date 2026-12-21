/**
 * Errors of the offline OCR module.
 *
 * An OcrError carries only a code and a fixed message. It never keeps the original error, a path, a
 * command line, tool output or any document content, so it can be returned to MCP clients and logged
 * unchanged. `ocrErrorToAdapterCode` maps a code to the adapter error contract for the later
 * `get_attachment` wiring.
 */
import type { AdapterErrorCode } from "../adapters/errors.js";

export type OcrErrorCode =
  /** OCR is configured but a binary, the language data or the temp directory is missing or unsafe. */
  | "ocr_unavailable"
  /** Too many OCR jobs are running or queued. */
  | "ocr_busy"
  /** The bytes are not a PDF or an image format OCR accepts, or use a feature it refuses (multi-page TIFF, animated WebP). */
  | "ocr_unsupported"
  /** Corrupt, truncated, encrypted or otherwise unreadable input, or an unusable argument. */
  | "ocr_invalid_input"
  /** A size, page, pixel or dimension limit was exceeded. */
  | "ocr_too_large"
  /** A tool or the whole job ran out of time. */
  | "ocr_timeout"
  /** The caller's AbortSignal fired. */
  | "ocr_aborted"
  /** A tool failed, crashed or produced unusable output. */
  | "ocr_failed";

const SAFE_MESSAGES: Readonly<Record<OcrErrorCode, string>> = {
  ocr_unavailable: "Offline OCR is not available on this server.",
  ocr_busy: "Offline OCR is busy. Try again later.",
  ocr_unsupported: "This file type cannot be read with offline OCR.",
  ocr_invalid_input: "The file cannot be read as a valid scanned document.",
  ocr_too_large: "The file exceeds the offline OCR limits.",
  ocr_timeout: "Offline OCR ran out of time.",
  ocr_aborted: "Offline OCR was cancelled.",
  ocr_failed: "Offline OCR failed.",
};

export class OcrError extends Error {
  readonly code: OcrErrorCode;

  constructor(code: OcrErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = "OcrError";
    this.code = code;
  }
}

/**
 * Suggested mapping onto the adapter error codes. `ocr_aborted` has no adapter code: the caller should
 * rethrow the abort instead of translating it.
 */
export function ocrErrorToAdapterCode(code: Exclude<OcrErrorCode, "ocr_aborted">): AdapterErrorCode {
  switch (code) {
    case "ocr_too_large":
      return "too_large";
    case "ocr_busy":
      return "rate_limited";
    case "ocr_unsupported":
    case "ocr_invalid_input":
      return "unsupported_content";
    case "ocr_unavailable":
    case "ocr_timeout":
    case "ocr_failed":
      return "provider_error";
  }
}
