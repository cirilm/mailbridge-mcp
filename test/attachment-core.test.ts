/**
 * Tests for the attachment building blocks: size limits, strict base64, text extraction, link keys and
 * the S3 storage. All data is synthetic and nothing leaves the process: the S3 client gets a fake HTTP
 * handler, and presigning is a local computation.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError, type AdapterErrorCode } from "../src/adapters/errors.js";
import {
  ATTACHMENT_JSON_OVERHEAD_BYTES,
  MAX_ATTACHMENT_BYTES,
  attachmentJsonLimit,
  decodeBase64Bounded,
  resolveMaxBytes,
} from "../src/attachments/limits.js";
import { createS3AttachmentStorage, type S3AttachmentStorageConfig } from "../src/attachments/s3.js";
import {
  MAX_LINK_TTL_SECONDS,
  attachmentObjectKey,
  resolveLinkConfig,
  type AttachmentStorage,
} from "../src/attachments/storage.js";
import { extractText, isTextMimeType } from "../src/attachments/text.js";

function codeOf(fn: () => unknown): AdapterErrorCode {
  try {
    fn();
  } catch (err) {
    if (err instanceof AdapterError) return err.code;
    throw err;
  }
  throw new Error("expected an AdapterError");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("limits", () => {
  it("resolves max bytes strictly", () => {
    expect(resolveMaxBytes()).toBe(MAX_ATTACHMENT_BYTES);
    expect(resolveMaxBytes(1)).toBe(1);
    expect(resolveMaxBytes(MAX_ATTACHMENT_BYTES)).toBe(MAX_ATTACHMENT_BYTES);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_ATTACHMENT_BYTES + 1]) {
      expect(codeOf(() => resolveMaxBytes(bad))).toBe("provider_error");
    }
  });

  it("derives the JSON stream cap from the padded base64 size plus a fixed overhead", () => {
    expect(attachmentJsonLimit(1)).toBe(4 + ATTACHMENT_JSON_OVERHEAD_BYTES);
    expect(attachmentJsonLimit(3)).toBe(4 + ATTACHMENT_JSON_OVERHEAD_BYTES);
    expect(attachmentJsonLimit(4)).toBe(8 + ATTACHMENT_JSON_OVERHEAD_BYTES);
    expect(attachmentJsonLimit(2_000_000)).toBe(2_666_668 + ATTACHMENT_JSON_OVERHEAD_BYTES);
  });
});

describe("decodeBase64Bounded", () => {
  const bytes = (n: number): Buffer => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff));

  it.each([0, 1, 2, 3, 4, 5, 100, 1001])("round-trips %i bytes in both alphabets, padded or not", (n) => {
    const raw = bytes(n);
    expect(decodeBase64Bounded(raw.toString("base64"), "base64", n).equals(raw)).toBe(true);
    expect(decodeBase64Bounded(raw.toString("base64url"), "base64url", n).equals(raw)).toBe(true);
    expect(decodeBase64Bounded(raw.toString("base64url") + "=".repeat((4 - (raw.toString("base64url").length % 4)) % 4), "base64url", n).equals(raw)).toBe(true);
  });

  it("is strict about the decoded size: exactly max is fine, one more is too_large", () => {
    const raw = bytes(10);
    expect(decodeBase64Bounded(raw.toString("base64"), "base64", 10).length).toBe(10);
    expect(codeOf(() => decodeBase64Bounded(raw.toString("base64"), "base64", 9))).toBe("too_large");
    expect(codeOf(() => decodeBase64Bounded(bytes(11).toString("base64"), "base64", 10))).toBe("too_large");
  });

  it("refuses an oversized value before scanning or allocating it", () => {
    const huge = "A".repeat(50_000_000);
    expect(codeOf(() => decodeBase64Bounded(huge, "base64", 1000))).toBe("too_large");
  });

  it.each([
    ["whitespace", "QUJD REVG"],
    ["newline", "QUJD\nREVG"],
    ["wrong alphabet (standard in url mode)", "a+b/", "base64url"],
    ["wrong alphabet (url in standard mode)", "a-b_", "base64"],
    ["impossible length", "QUJDR"],
    ["padding in the middle", "QU=D"],
    ["too much padding", "QQ==="],
    ["wrong amount of padding", "QUJDRA="],
    ["only padding", "===="],
  ] as const)("rejects %s as provider_error", (_name, value, alphabet = "base64") => {
    expect(codeOf(() => decodeBase64Bounded(value, alphabet, 1000))).toBe("provider_error");
  });

  it("rejects non-strings", () => {
    for (const value of [undefined, null, 5, {}, ["QUJD"]]) {
      expect(codeOf(() => decodeBase64Bounded(value, "base64", 10))).toBe("provider_error");
    }
  });
});

describe("text extraction", () => {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

  it("accepts only the allow-listed text types, ignoring parameters and case", () => {
    for (const ok of ["text/plain", "TEXT/CSV", "text/plain; charset=utf-8", "application/json", "text/html", "text/calendar"]) {
      expect(isTextMimeType(ok)).toBe(true);
    }
    for (const no of ["application/pdf", "application/octet-stream", "image/png", "text/x-shellscript", "text/rtf", "message/rfc822", ""]) {
      expect(isTextMimeType(no)).toBe(false);
    }
  });

  it("returns text that fits unchanged", () => {
    expect(extractText(enc("héllo €"), 100)).toEqual({ text: "héllo €", textBytes: 10, truncated: false });
    expect(extractText(enc(""), 10)).toEqual({ text: "", textBytes: 0, truncated: false });
    expect(extractText(enc("abc"), 3)).toEqual({ text: "abc", textBytes: 3, truncated: false });
  });

  it("drops a byte-order mark", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    expect(extractText(bom, 10).text).toBe("a");
  });

  it("cuts to max bytes and never inside a character", () => {
    const text = "a€b😀c"; // 1 + 3 + 1 + 4 + 1 bytes
    expect(extractText(enc(text), 1)).toEqual({ text: "a", textBytes: 1, truncated: true });
    expect(extractText(enc(text), 2)).toEqual({ text: "a", textBytes: 1, truncated: true });
    expect(extractText(enc(text), 3)).toEqual({ text: "a", textBytes: 1, truncated: true });
    expect(extractText(enc(text), 4)).toEqual({ text: "a€", textBytes: 4, truncated: true });
    expect(extractText(enc(text), 5)).toEqual({ text: "a€b", textBytes: 5, truncated: true });
    expect(extractText(enc(text), 8)).toEqual({ text: "a€b", textBytes: 5, truncated: true });
    expect(extractText(enc(text), 9)).toEqual({ text: "a€b😀", textBytes: 9, truncated: true });
    expect(extractText(enc(text), 10)).toEqual({ text: text, textBytes: 10, truncated: false });
    expect(extractText(enc("😀"), 3)).toEqual({ text: "", textBytes: 0, truncated: true });
  });

  it("refuses invalid UTF-8, other encodings and binary content", () => {
    expect(codeOf(() => extractText(new Uint8Array([0x61, 0xff, 0x62]), 10))).toBe("unsupported_content");
    expect(codeOf(() => extractText(Buffer.from("héllo", "latin1"), 10))).toBe("unsupported_content");
    expect(codeOf(() => extractText(Buffer.from("hi", "utf16le"), 10))).toBe("unsupported_content");
    expect(codeOf(() => extractText(enc("a\u0000b"), 10))).toBe("unsupported_content");
    // Invalid bytes past the cut still count: the whole attachment must be valid text.
    expect(codeOf(() => extractText(new Uint8Array([0x61, 0x62, 0xff]), 1))).toBe("unsupported_content");
  });
});

describe("link keys and configuration", () => {
  const random = new Uint8Array(32).map((_, i) => i + 1);

  it("builds an opaque key scoped to user and account without any identifier", () => {
    const key = attachmentObjectKey("attachments/", "user-secret-id", "acct-secret-id", random);
    expect(key).toMatch(/^attachments\/[0-9a-f]{32}\/[0-9a-f]{32}\/[A-Za-z0-9_-]{43}$/);
    expect(key).not.toContain("user-secret-id");
    expect(key).not.toContain("acct-secret-id");
    const other = attachmentObjectKey("attachments/", "user-secret-id", "other-account", random);
    const parts = key.split("/");
    const otherParts = other.split("/");
    expect(parts[1]).toBe(otherParts[1]); // same user
    expect(parts[2]).not.toBe(otherParts[2]); // different account
    expect(attachmentObjectKey("attachments/", "another-user", "acct-secret-id", random).split("/")[1]).not.toBe(parts[1]);
  });

  it("uses fresh randomness per key and refuses too little of it", () => {
    const a = attachmentObjectKey("p/", "u", "a", new Uint8Array(32).fill(1));
    const b = attachmentObjectKey("p/", "u", "a", new Uint8Array(32).fill(2));
    expect(a).not.toBe(b);
    expect(() => attachmentObjectKey("p/", "u", "a", new Uint8Array(31))).toThrow();
  });

  const storage: AttachmentStorage = { put: async () => undefined, presignGet: async () => "https://example.com/x" };

  it("validates the link configuration at registration time", () => {
    expect(resolveLinkConfig({ storage })).toMatchObject({ ttlSeconds: 300, keyPrefix: "attachments/" });
    expect(resolveLinkConfig({ storage, ttlSeconds: MAX_LINK_TTL_SECONDS, keyPrefix: "a/b/" }).ttlSeconds).toBe(900);
    for (const ttlSeconds of [0, -1, 901, 1.5, Number.NaN]) expect(() => resolveLinkConfig({ storage, ttlSeconds })).toThrow();
    for (const keyPrefix of ["", "x", "../", "a//", "a b/", "/a/", "a/b/c/d/e/", "a".repeat(40) + "/"]) {
      expect(() => resolveLinkConfig({ storage, keyPrefix })).toThrow();
    }
    expect(() => resolveLinkConfig({ storage: {} as AttachmentStorage })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// S3
// ---------------------------------------------------------------------------

interface Captured {
  method: string;
  hostname: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fake HTTP handler: records the request and answers with `status` without touching the network. */
function fakeHandler(captured: Captured[], status = 200): S3AttachmentStorageConfig["requestHandler"] {
  const handler = {
    metadata: { handlerProtocol: "http/1.1" },
    async handle(
      request: Captured,
      options?: { abortSignal?: AbortSignal },
    ): Promise<{ response: { statusCode: number; headers: Record<string, string>; body: undefined } }> {
      // Like the real Node handler: an aborted signal ends the request before anything is sent.
      if (options?.abortSignal?.aborted === true) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      captured.push({
        method: request.method,
        hostname: request.hostname,
        path: request.path,
        headers: { ...request.headers },
        body: request.body,
      });
      return { response: { statusCode: status, headers: {}, body: undefined } };
    },
    updateHttpClientConfig(): void {},
    httpHandlerConfigs(): Record<string, never> {
      return {};
    },
    destroy(): void {},
  };
  return handler as unknown as S3AttachmentStorageConfig["requestHandler"];
}

function s3Config(over: Partial<S3AttachmentStorageConfig> = {}): S3AttachmentStorageConfig {
  return {
    bucket: "synthetic-bucket",
    region: "eu-central-1",
    accessKeyId: "SYNTHETICEXPLICITKEYID",
    secretAccessKey: "synthetic-explicit-secret",
    ...over,
  };
}

const KEY = "attachments/0123456789abcdef0123456789abcdef/fedcba9876543210fedcba9876543210/" + "A".repeat(43);

describe("S3 attachment storage", () => {
  it("presigns a private, forced-download GET link that expires within the limit", async () => {
    const storage = createS3AttachmentStorage(s3Config());
    const url = new URL(await storage.presignGet(KEY, 600));
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("synthetic-bucket.s3.eu-central-1.amazonaws.com");
    expect(url.pathname).toBe(`/${KEY}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^SYNTHETICEXPLICITKEYID\/\d{8}\/eu-central-1\/s3\/aws4_request$/);
    expect(url.searchParams.get("response-content-type")).toBe("application/octet-stream");
    expect(url.searchParams.get("response-content-disposition")).toBe("attachment");
    expect(url.searchParams.get("response-cache-control")).toBe("private, no-store");
    expect(url.search).not.toContain("filename");
    expect(url.search).not.toContain("synthetic-explicit-secret");
  });

  it("refuses an expiry above 900 seconds, below 1 or fractional, and unsafe keys", async () => {
    const storage = createS3AttachmentStorage(s3Config());
    for (const ttl of [0, 901, 3600, 1.5, Number.NaN]) await expect(storage.presignGet(KEY, ttl)).rejects.toThrow();
    for (const key of ["", "a b", "a?x=1", "../x", "a%2fb", "x".repeat(600)]) {
      await expect(storage.presignGet(key, 60)).rejects.toThrow();
      await expect(storage.put(key, new Uint8Array(1))).rejects.toThrow();
    }
  });

  it("uses only the explicit configuration, never the ambient AWS environment", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "SYNTHETICAMBIENTKEYID");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
    vi.stubEnv("AWS_SESSION_TOKEN", "ambient-session");
    vi.stubEnv("AWS_REGION", "ap-southeast-2");
    vi.stubEnv("AWS_DEFAULT_REGION", "ap-southeast-2");
    vi.stubEnv("AWS_ENDPOINT_URL", "https://ambient.example.invalid");
    vi.stubEnv("AWS_ENDPOINT_URL_S3", "https://ambient-s3.example.invalid");
    vi.stubEnv("AWS_PROFILE", "ambient-profile");
    vi.stubEnv("AWS_USE_FIPS_ENDPOINT", "true");
    vi.stubEnv("AWS_USE_DUALSTACK_ENDPOINT", "true");
    const storage = createS3AttachmentStorage(s3Config());
    const url = new URL(await storage.presignGet(KEY, 60));
    expect(url.hostname).toBe("synthetic-bucket.s3.eu-central-1.amazonaws.com");
    expect(url.searchParams.get("X-Amz-Credential")).toContain("SYNTHETICEXPLICITKEYID/");
    expect(url.searchParams.get("X-Amz-Credential")).toContain("/eu-central-1/");
    expect(url.searchParams.get("X-Amz-Security-Token")).toBeNull();
    expect(url.href).not.toContain("ambient");
  });

  it("includes a session token only when one is configured", async () => {
    const storage = createS3AttachmentStorage(s3Config({ sessionToken: "synthetic-session-token" }));
    const url = new URL(await storage.presignGet(KEY, 60));
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("synthetic-session-token");
  });

  it("honours an explicit https endpoint and path style, and has no default other than the regional AWS endpoint", async () => {
    const custom = createS3AttachmentStorage(s3Config({ endpoint: "https://storage.example.test", forcePathStyle: true }));
    const url = new URL(await custom.presignGet(KEY, 60));
    expect(url.origin).toBe("https://storage.example.test");
    expect(url.pathname).toBe(`/synthetic-bucket/${KEY}`);
    const regional = new URL(await createS3AttachmentStorage(s3Config({ region: "eu-west-1" })).presignGet(KEY, 60));
    expect(regional.hostname).toBe("synthetic-bucket.s3.eu-west-1.amazonaws.com");
    expect(regional.hostname).not.toContain("r2");
  });

  it("accepts an endpoint at the root and rejects any path instead of dropping it silently", async () => {
    for (const endpoint of ["https://storage.example.test", "https://storage.example.test/"]) {
      const url = new URL(await createS3AttachmentStorage(s3Config({ endpoint, forcePathStyle: true })).presignGet(KEY, 60));
      expect(url.origin).toBe("https://storage.example.test");
    }
    for (const endpoint of ["https://storage.example.test/prefix", "https://storage.example.test/prefix/", "https://storage.example.test//", "https://storage.example.test/a/b"]) {
      expect(() => createS3AttachmentStorage(s3Config({ endpoint }))).toThrow("Invalid S3 attachment storage configuration.");
    }
  });

  it("uploads a private opaque object: octet-stream, attachment disposition, no filename, no metadata, no ACL", async () => {
    const captured: Captured[] = [];
    const storage = createS3AttachmentStorage(s3Config({ requestHandler: fakeHandler(captured) }));
    await storage.put(KEY, new Uint8Array([1, 2, 3]));
    expect(captured).toHaveLength(1);
    const request = captured[0] as Captured;
    expect(request.method).toBe("PUT");
    expect(request.hostname).toBe("synthetic-bucket.s3.eu-central-1.amazonaws.com");
    expect(request.path).toBe(`/${KEY}`);
    const headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]));
    expect(headers["content-type"]).toBe("application/octet-stream");
    expect(headers["content-disposition"]).toBe("attachment");
    expect(headers["cache-control"]).toBe("private, no-store");
    expect(headers["content-length"]).toBe("3");
    expect(Object.keys(headers).filter((h) => h.startsWith("x-amz-meta-") || h === "x-amz-acl")).toEqual([]);
    expect(headers["x-amz-server-side-encryption"]).toBeUndefined();
  });

  it("requests server-side encryption only when configured", async () => {
    const captured: Captured[] = [];
    const storage = createS3AttachmentStorage(s3Config({ requestHandler: fakeHandler(captured), serverSideEncryption: "AES256" }));
    await storage.put(KEY, new Uint8Array([1]));
    const headers = Object.fromEntries(Object.entries((captured[0] as Captured).headers).map(([k, v]) => [k.toLowerCase(), v]));
    expect(headers["x-amz-server-side-encryption"]).toBe("AES256");
  });

  it("deletes with a plain DELETE of the key", async () => {
    const captured: Captured[] = [];
    const storage = createS3AttachmentStorage(s3Config({ requestHandler: fakeHandler(captured, 204) }));
    await storage.remove?.(KEY);
    expect(captured.map((c) => [c.method, c.path])).toEqual([["DELETE", `/${KEY}`]]);
  });

  it("fails an upload the service rejects, and one aborted by the caller, without making a request after abort", async () => {
    const captured: Captured[] = [];
    const rejecting = createS3AttachmentStorage(s3Config({ requestHandler: fakeHandler(captured, 403), }));
    await expect(rejecting.put(KEY, new Uint8Array([1]))).rejects.toThrow();

    const controller = new AbortController();
    controller.abort();
    const before = captured.length;
    const aborted = createS3AttachmentStorage(s3Config({ requestHandler: fakeHandler(captured) }));
    await expect(aborted.put(KEY, new Uint8Array([1]), controller.signal)).rejects.toThrow();
    expect(captured.length).toBe(before);
  });

  it.each([
    ["short bucket", { bucket: "ab" }],
    ["upper-case bucket", { bucket: "Synthetic-Bucket" }],
    ["empty region", { region: "" }],
    ["region with path", { region: "eu/central" }],
    ["empty access key", { accessKeyId: "" }],
    ["whitespace in secret", { secretAccessKey: "a b" }],
    ["http endpoint", { endpoint: "http://storage.example.test" }],
    ["endpoint with credentials", { endpoint: "https://user:pw@storage.example.test" }],
    ["endpoint with query", { endpoint: "https://storage.example.test/?x=1" }],
    ["unparsable endpoint", { endpoint: "not a url" }],
  ] as const)("rejects an invalid configuration (%s) with a fixed message", (_name, over) => {
    let message = "";
    try {
      createS3AttachmentStorage(s3Config(over as Partial<S3AttachmentStorageConfig>));
    } catch (err) {
      message = err instanceof Error ? err.message : "";
    }
    expect(message).toBe("Invalid S3 attachment storage configuration.");
  });
});
