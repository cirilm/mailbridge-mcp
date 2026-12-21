import { chmod, mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startOcr } from "../src/attachments/ocr-startup.js";
import { loadConfig, ConfigError } from "../src/config.js";

const env = { PUBLIC_URL: "https://example.test", DATABASE_URL: "unused", MASTER_KEY: "unused", REDIS_URL: "unused" };
it("defaults both integrations off and rejects malformed switches and incomplete OCR settings", () => {
  expect(loadConfig(env)).toMatchObject({ IMAP_ENABLED: "false", OCR_ENABLED: "false" });
  for (const name of ["IMAP_ENABLED", "OCR_ENABLED"]) for (const value of ["", "TRUE", "0", " false"]) {
    expect(() => loadConfig({ ...env, [name]: value })).toThrow(ConfigError);
  }
  expect(() => loadConfig({ ...env, OCR_ENABLED: "true" })).toThrow(ConfigError);
});

it("requires private scratch, sweeps stale jobs and logs missing binary names only", async () => {
  const root = await mkdtemp(join(tmpdir(), "mb-test-"));
  try {
    const config = loadConfig({ ...env, OCR_ENABLED: "true", OCR_TEMP_DIR: root,
      OCR_TESSDATA_DIR: root, OCR_LANGUAGES: "eng", OCR_TESSERACT_PATH: join(root, "absent"),
      OCR_PDFINFO_PATH: join(root, "absent"), OCR_PDFTOPPM_PATH: join(root, "absent") }).ocr!;
    const warn = vi.fn();
    const stale = join(root, "mbocr-abc123");
    await mkdir(stale, { mode: 0o700 });
    await utimes(stale, 1, 1);
    await chmod(root, 0o755);
    await expect(startOcr(config, warn)).rejects.toThrow(ConfigError);
    await chmod(root, 0o700);
    await startOcr(config, warn);
    expect(await readdir(root)).toEqual([]);
    expect(warn.mock.calls).toEqual([["ocr_unavailable tesseract pdfinfo pdftoppm"]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
