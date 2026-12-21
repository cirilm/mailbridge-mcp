# Offline OCR for scanned attachments

Opt-in, bounded, offline text recognition for scanned PDFs and images, built on tools that are already
installed on the host: `tesseract`, and for PDFs `pdfinfo` and `pdftoppm` (poppler). **Status: module and
tests only.** It is not yet wired into `get_attachment` and nothing starts it; see
[Integration notes](#integration-notes-for-get_attachment).

- Nothing is installed or downloaded by this module, and nothing is sent to a network. Language data is a
  local directory the operator provides.
- Off by default: without an `OcrConfig` there is no service.
- Nothing is cached or kept. Each job works in its own private temporary directory that is removed when the
  job ends, whatever the outcome.
- The recognised text is **untrusted** sender-controlled content, like every other attachment text.

Code: `src/attachments/ocr.ts` (service, re-exports), `ocr-limits.ts` (limits, configuration),
`ocr-runner.ts` (process runner), `ocr-image.ts` (type and header checks), `ocr-pdf.ts` (`pdfinfo` parsing and
page planning), `ocr-errors.ts` (error codes).

## Host requirements (operator)

| What | Notes |
| --- | --- |
| `tesseract` | Any recent 4.x or 5.x. Run with `--tessdata-dir` and `--psm 3`. |
| `pdfinfo`, `pdftoppm` | Poppler utilities. Needed only for PDFs. |
| Language data | A directory with `<lang>.traineddata` for every allowed language, supplied by you. |

Binaries are taken from the configured absolute paths or looked up in fixed system directories
(`/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `/bin`). The process `PATH` is not consulted. A binary, a
language file or the data directory that is writable by everyone is not trusted and counts as missing. Keep
the data directory writable only by its owner.

The provided Docker image does not contain these tools; enabling OCR in a container means adding them to the
image yourself.

## Configuration

`createOcrService(config, deps?)` takes an `OcrConfig`. `deps` is for tests and wiring: `runner` replaces the process
runner, and `onCleanupFailure` receives [cleanup failures](#cleanup-failures):

| Field | Meaning |
| --- | --- |
| `tessdataDir` | Absolute path of the language data directory. Required. |
| `languages` | Allow-list of language codes (`eng`, `deu`, `chi_sim`, …). Required. |
| `defaultLanguages` | Used when a request names none. Default: the first allowed language. |
| `binaries` | Absolute paths for `tesseract`, `pdfinfo`, `pdftoppm`. Missing ones are searched in `searchDirs`. |
| `searchDirs` | Absolute directories to search. Default: the system directories above. |
| `tempDir` | Absolute directory for the job directories. Default: the OS temp directory. A tmpfs is best. |
| `limits` | Partial limits, below. |

Bad configuration throws `OcrConfigError` when the service is created. The message names the setting, never
its value.

`ocrConfigFromEnv(env)` is an optional helper for the later wiring: it returns `undefined` unless
`OCR_ENABLED=true`, and then reads `OCR_TESSDATA_DIR`, `OCR_LANGUAGES` (comma separated),
`OCR_DEFAULT_LANGUAGES`, `OCR_TESSERACT_PATH`, `OCR_PDFINFO_PATH`, `OCR_PDFTOPPM_PATH`, `OCR_TEMP_DIR` and the
limit variables `OCR_MAX_INPUT_BYTES`, `OCR_MAX_PAGES`, `OCR_DPI`, `OCR_MAX_PIXELS`, `OCR_MAX_DIMENSION`,
`OCR_MAX_TOTAL_PIXELS`, `OCR_MAX_TEXT_BYTES`, `OCR_TIMEOUT_MS`, `OCR_DEADLINE_MS`, `OCR_MAX_CONCURRENT` and
`OCR_MAX_QUEUED`. The variable names are a proposal; `src/config.ts` is not changed.

## Limits

Every limit has a default and a hard maximum. A value outside its range is a configuration error; it is
never clamped.

| Limit | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `maxInputBytes` | 2,000,000 | 1 – 2,000,000 | Largest input file. |
| `maxPages` | 5 | 1 – 20 | PDF pages read. A longer PDF is read up to this page and the result is `truncated`. |
| `dpi` | 200 | 72 – 300 | Render resolution of PDF pages. |
| `maxPixelsPerPage` | 16,000,000 | 10,000 – 40,000,000 | Pixels of one image or rendered page. |
| `maxDimension` | 8,000 | 100 – 16,000 | Width or height in pixels. |
| `maxTotalPixels` | 64,000,000 | ≥ `maxPixelsPerPage`, up to 200,000,000 | Pixel budget over the pages of one PDF; pages beyond it are not read (`truncated`). |
| `maxRenderedBytes` | 32 MiB | 1 KiB – 128 MiB | Largest rendered page file. |
| `maxTextBytes` | 200,000 | 1 – 2,000,000 | Largest returned text (UTF-8 bytes). |
| `timeoutMs` | 60,000 | 1,000 – 300,000 | One tool process. |
| `deadlineMs` | 120,000 | ≥ `timeoutMs`, up to 600,000 | The whole job, from the moment it gets a slot. Each tool gets at most the time left. |
| `maxConcurrent` | 1 | 1 – 4 | Jobs running at once in this process. |
| `maxQueued` | 4 | 0 – 32 | Jobs waiting for a slot. More are refused with `ocr_busy`. |

Fixed internal caps: 16 KiB of captured stderr per tool (dropped, never returned or logged), 256 KiB of
`pdfinfo` output, and tesseract output up to the remaining text budget plus 64 KiB.

## What happens to a request

`recognize({ bytes, languages?, maxTextBytes?, signal? })`:

1. **Arguments and input.** `bytes` is non-empty and at most `maxInputBytes`. Languages come from the
   allow-list (at most three). The type is decided **from the bytes** (PNG, JPEG, GIF, BMP, WebP, TIFF, PDF); a
   declared media type is never trusted. For an image the header is parsed and the declared width, height and
   pixel count are checked against the limits. Multi-page TIFF and animated WebP are refused. A GIF is walked
   block by block to its trailer (see [GIF](#gif)). All of this happens before a slot, a directory or a process
   is used.
2. **Slot.** At most `maxConcurrent` jobs run; up to `maxQueued` wait; a waiting job leaves the queue when
   its `AbortSignal` fires.
3. **Readiness.** The needed binaries, the data directory and every requested `<lang>.traineddata` are checked
   (regular files, not world-writable, not empty). Otherwise `ocr_unavailable`, before any directory exists.
4. **Private directory.** `mkdtemp` in `tempDir`, mode 0700, owned by this user, verified; the input is
   written there with mode 0600 under a fixed name (`image.<ext>` or `input.pdf`, never `.txt`).
5. **Images.** One `tesseract` run.
6. **PDFs.** `pdfinfo` gives the real page count; a second `pdfinfo -f 1 -l N` gives the page sizes. Only the
   part of the output after the last `Pages:` line is parsed, because document metadata is attacker-controlled
   and can imitate a `Pages:` line. Every page to be read is planned **before anything is rendered**: the
   longest side and pixel count at the configured DPI must be within the limits, otherwise the whole file is
   refused as `ocr_too_large`. Pages then go one at a time:
   `pdftoppm -png -gray -singlefile -cropbox -q -f N -l N -scale-to <px>` renders one page, the file is checked
   (regular file, not a link, size, PNG header, dimensions), `tesseract` reads it and it is deleted. At most one
   rendered page exists on disk at a time. **Before `tesseract` sees the render**, the size in its PNG header is
   compared with the plan of that page (the longer side at most `scaleTo + 1`, the shorter side at most the
   planned short side + 1, pixels at most the plan's pixels; orientation is ignored) and added to a running
   total that must stay within `maxTotalPixels`. A page larger than planned, for example a media box rendered
   where the crop box was planned, is `ocr_too_large` and never reaches `tesseract`. `-cropbox` makes `pdftoppm`
   render the box whose size `pdfinfo` reports; the header check holds even if a Poppler version disagrees.
7. **Output.** Tesseract output is decoded leniently, normalised (one newline style, control characters,
   bidirectional overrides and the byte order mark removed, blank runs collapsed) and cut at the text budget
   on a character boundary. Reading stops when the budget is used or the tool output overflows.
8. **Cleanup.** The job directory is removed in a `finally`, after success, error, timeout and abort alike.
   A failed removal is reported without content (see [Cleanup failures](#cleanup-failures)).
9. **Last checks.** Cancellation and the deadline are checked after every tool response (including the last one
   of an image or of the final PDF page) and again after the cleanup, so an abort or a deadline that passes
   during the last tool or the cleanup yields `ocr_aborted` or `ocr_timeout`, never a result.

### GIF

The GIF is validated completely before any tool runs: header, screen descriptor, colour tables, every extension
(with all its data sub-blocks) and the image block up to the trailer, which must be the last byte. Accepted: one
frame. `ocr_unsupported`: a second image descriptor (animated or multi-image; Leptonica would decode them all).
`ocr_invalid_input`: truncated data, an unterminated sub-block chain, an LZW code size outside 2 to 8, an unknown
block, a missing trailer, bytes after the trailer. The size checked is the larger of the screen and the first
image's offset plus size. LZW pixel data is not decoded here, so a structurally valid GIF with corrupt pixel data
is left to the decoder.

### How tools are run

`spawn` with an argument array and `shell: false`; the executable is an absolute path. The child gets **only**
this environment: `PATH=/usr/bin:/bin`, `LC_ALL=C`, `LANG=C`, `OMP_THREAD_LIMIT=1`, `TESSDATA_PREFIX`, and
`HOME`, `TMPDIR`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME` all set to the job directory. The working directory is the
job directory, stdin is closed, and the child is a process-group leader. On timeout, abort or stdout overflow
the whole group is killed with `SIGKILL` (helpers included), **also when the leader has already exited**: helpers
it left behind are still members of the group (a group id is not reused while any member lives, and an empty
group just answers `ESRCH`, which is ignored). If a helper keeps the pipes open after the tool exited, the group
is killed when the pipe grace (0.5 s) is over. The runner settles even if the pipes never close. stdout is
capped; stderr is capped and discarded. Helpers that moved to their own session or group are out of reach.

### Cleanup failures

If the job directory cannot be removed, the job's own result or error is unchanged, `service.cleanupFailures()`
counts it and `deps.onCleanupFailure` is called once with `{ code: "ocr_cleanup_failed" }` and nothing else: no
path, name, error text or content. A throwing callback is ignored. Wire it to a log line or a metric and run
`sweepStaleOcrDirs` at startup; leftovers can hold the input and rendered pages of a document.

## Result and errors

`OcrResult`: `text`, `textBytes`, `truncated`, `format`, `pagesTotal`, `pagesProcessed`, `languages`.
`truncated` is true when the text was cut, a tool's output was capped, or pages were left unread (page count,
total pixels or text budget). Empty `text` with `truncated: false` means no text was found.

Failures are `OcrError` with one of these codes and a fixed message that never contains a path, a command
line, tool output or content. `ocrErrorToAdapterCode` gives a suggested mapping:

| Code | Meaning | Suggested adapter code |
| --- | --- | --- |
| `ocr_unavailable` | Tool, language data or temp directory missing or unsafe | `provider_error` |
| `ocr_busy` | Too many jobs running or queued | `rate_limited` |
| `ocr_unsupported` | Not a PDF or supported image; multi-page TIFF; animated WebP | `unsupported_content` |
| `ocr_invalid_input` | Corrupt, truncated or encrypted file; bad argument | `unsupported_content` |
| `ocr_too_large` | A size, page, pixel or dimension limit was exceeded | `too_large` |
| `ocr_timeout` | A tool or the whole job ran out of time | `provider_error` |
| `ocr_aborted` | The caller's `AbortSignal` fired | rethrow the abort |
| `ocr_failed` | A tool failed or produced unusable output | `provider_error` |

An abort always wins: if the signal has fired when a job fails, the error is `ocr_aborted`.

## Integration notes for `get_attachment`

Suggested wiring (not done here; the files are shared):

- Add an optional `ocr` service to `ToolDeps.attachments`, built once at startup from `ocrConfigFromEnv`.
  Log `await service.status()` (names only) and run `sweepStaleOcrDirs(tempDir)` at startup to remove job
  directories a crash left behind (only old, private, correctly named directories of this user).
- Offer OCR as an explicit choice (for example `mode: "ocr"` or text mode with `ocr: true`), never silently
  as a fallback. Use `service.supportsMimeType(mimeType)` to decide whether to offer it and let `recognize`
  decide by the bytes.
- Two different limits apply. The **download** cap must be `service.limits.maxInputBytes` (the file has to be
  fetched whole), while the caller's `max_bytes` is the **text budget** and goes in as `maxTextBytes`. Keep the
  existing strict base64 decode (`decodeBase64Bounded`) in front of it.
- Pass the request's `AbortSignal` as `signal`.
- Return the text with `untrusted: true`, the existing notice, and the `truncated`, `pagesTotal` and
  `pagesProcessed` fields. The audit row must be written before content is returned, as for the other modes.
- Translate `OcrError` with `ocrErrorToAdapterCode`; rethrow `ocr_aborted`.
- Nothing from OCR may be logged: not the text, not file names, not tool output.

## Limitations

- **POSIX only.** Process-group termination needs POSIX semantics.
- **No memory or CPU limits.** Node cannot set resource limits on a child. Time, output size, input size and
  the pre-validated page size bound the work, but a hostile file can still use memory inside the decoders
  (for example an image embedded in a PDF) until the timeout. Run the server in a container or service unit
  with memory and CPU limits. The tools are not sandboxed beyond the private directory and the minimal
  environment; a seccomp/AppArmor profile or a separate user is recommended for untrusted mail.
- **Disk is bounded by the plan, not by a watchdog.** A rendered page is bounded by the validated pixel size
  and `maxRenderedBytes` is checked after the render; nothing polls the directory while `pdftoppm` runs.
- **Concurrency is per process.** Several server replicas each have their own limiter.
- **Page size is planned from `pdfinfo`, and the render is checked against the plan.** `pdftoppm -scale-to`
  fixes the longest side and `-cropbox` aligns the rendered box with the reported one. The rendered PNG header
  must fit the plan and the running pixel total before recognition, but only after `pdftoppm` has produced the
  file: its own memory use while rendering is bounded by the plan and the timeout, not by a hard limit.
- **Poppler behaviour was not run here.** The flags and the crop and rotation handling are exercised by the
  optional real-tool tests, which need the tools and language data on the host.
- **A page over the limits refuses the whole PDF**, rather than rendering it at a lower resolution. Large
  format scans need a higher `maxPixelsPerPage` and `maxDimension`.
- **Encrypted PDFs** that need a password fail with `ocr_invalid_input`; passwords are never accepted.
- **Recognition quality** depends on the language data and the scan. Handwriting, low resolution and complex
  layouts give poor text. The result is a best-effort transcript, not a faithful copy.
- Stale job directories after a hard kill are removed only when `sweepStaleOcrDirs` runs.

## Tests

`test/ocr-*.test.ts` use an injected fake runner and synthetic headers; the process-runner tests use the Node
binary as a stand-in tool, and one end-to-end test runs the production runner against shell-script stand-ins.
`test/ocr-real.test.ts` runs against the real tools and is skipped unless `tesseract`, `pdfinfo` and
`pdftoppm` are in the system directories and `OCR_TEST_TESSDATA_DIR` points to a directory with
`eng.traineddata`. Its documents are generated by `test/ocr-real-fixtures.ts` (a built-in block font, no fonts or
files): an image with known text, a three-page PDF (also cut at `maxPages`), a four-page PDF with pages rotated
by 0, 90, 180 and 270 degrees, and a page with a 1500 x 1500 pt media box cropped to the text. They check the
recognised words, the Poppler flags (by running `pdfinfo` and `pdftoppm` directly with `renderArgs` and comparing
the PNG header with the plan, rotation and crop aspect), truncation and cleanup. The generators themselves are
checked by tests that always run. Skipped tests are reported by Vitest as skipped.
