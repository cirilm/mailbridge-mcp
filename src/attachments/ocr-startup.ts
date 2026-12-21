import { lstat, mkdir } from "node:fs/promises";
import { ConfigError } from "../config.js";
import { createOcrService, sweepStaleOcrDirs, type OcrConfig } from "./ocr.js";

export async function startOcr(config: OcrConfig, warn: (message: string) => void) {
  const root = config.tempDir?.replace(/\/+$/, "");
  if (!root || root.split("/").some(part => part === "." || part === "..") || !process.getuid) throw new ConfigError("OCR_TEMP_DIR requires a private POSIX directory");
  try {
    await mkdir(root, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
    const info = await lstat(root);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) throw new Error();
  } catch {
    throw new ConfigError("OCR_TEMP_DIR must be a private directory owned by the service user");
  }
  await sweepStaleOcrDirs(root);
  const service = createOcrService(config, { onCleanupFailure: () => warn("ocr_cleanup_failed") });
  const status = await service.status();
  if (!status.ready) {
    const tools = ["tesseract", "pdfinfo", "pdftoppm"].filter(name => status.missing.includes(name));
    warn(["ocr_unavailable", ...tools].join(" "));
  }
  return service;
}
