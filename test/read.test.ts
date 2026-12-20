import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError, errorFromStatus, toAdapterError, type AdapterErrorCode } from "../src/adapters/errors.js";
import {
  DEFAULT_PAGE_SIZE,
  GMAIL_CONCURRENCY,
  MAX_BODY_CHARS,
  MAX_CONTINUATION_CHARS,
  MAX_CURSOR_CHARS,
  MAX_PAGE_SIZE,
  assertBodyWithinLimit,
  decodeCursor,
  encodeCursor,
  getJson,
  resolveLimit,
  type Continuation,
  type CursorScope,
  type FetchFn,
} from "../src/adapters/read.js";
import { NotImplementedError, type SearchQuery } from "../src/adapters/types.js";

const GMAIL_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=20";
const GRAPH_URL = "https://graph.microsoft.com/v1.0/me/messages?$top=20";
const TOKEN = "synthetic-token-123";
const SECRET_BODY = "SYNTHETIC-SECRET-BODY";

afterEach(() => {
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function fetchReturning(res: () => Response | Promise<Response>) {
  return vi.fn<FetchFn>(async () => res());
}

async function codeOf(promise: Promise<unknown>): Promise<AdapterErrorCode> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AdapterError) return err.code;
    throw err;
  }
  throw new Error("expected an AdapterError");
}

function codeOfSync(fn: () => unknown): AdapterErrorCode {
  try {
    fn();
  } catch (err) {
    if (err instanceof AdapterError) return err.code;
    throw err;
  }
  throw new Error("expected an AdapterError");
}

describe("AdapterError", () => {
  it("has a fixed safe message per code and no cause", () => {
    const codes: AdapterErrorCode[] = [
      "auth_expired",
      "not_found",
      "rate_limited",
      "too_large",
      "provider_error",
      "not_implemented",
    ];
    const messages = new Set(codes.map((c) => new AdapterError(c).message));
    expect(messages.size).toBe(codes.length);
    for (const code of codes) {
      const err = new AdapterError(code);
      expect(err.code).toBe(code);
      expect(err.name).toBe("AdapterError");
      expect(err.cause).toBeUndefined();
    }
  });

  it.each([
    [401, "auth_expired"],
    [403, "provider_error"],
    [404, "not_found"],
    [413, "too_large"],
    [429, "rate_limited"],
    [400, "provider_error"],
    [500, "provider_error"],
    [503, "provider_error"],
    [200, "provider_error"],
  ] as const)("maps HTTP %i to %s", (status, code) => {
    expect(errorFromStatus(status).code).toBe(code);
  });

  it("maps unknown errors without keeping their text", () => {
    const original = new Error(`Bearer ${TOKEN} failed for alex@example.com`);
    const mapped = toAdapterError(original);
    expect(mapped.code).toBe("provider_error");
    expect(mapped.message).not.toContain(TOKEN);
    expect(mapped.message).not.toContain("alex@example.com");
    expect(mapped.cause).toBeUndefined();
    expect(toAdapterError("boom").code).toBe("provider_error");
    expect(toAdapterError(null).code).toBe("provider_error");
  });

  it("maps NotImplementedError, passes AdapterError through and reads SDK-style statuses", () => {
    expect(toAdapterError(new NotImplementedError("gmail", "search")).code).toBe("not_implemented");
    const existing = new AdapterError("rate_limited");
    expect(toAdapterError(existing)).toBe(existing);
    expect(toAdapterError({ status: 401 }).code).toBe("auth_expired");
    expect(toAdapterError({ status: 403 }).code).toBe("provider_error");
    expect(toAdapterError({ statusCode: 403 }).code).toBe("provider_error");
    expect(toAdapterError({ code: "403" }).code).toBe("provider_error");
    expect(toAdapterError({ code: 403 }).code).toBe("provider_error");
    expect(toAdapterError({ statusCode: 404 }).code).toBe("not_found");
    expect(toAdapterError({ code: "429" }).code).toBe("rate_limited");
    expect(toAdapterError({ code: "ECONNRESET" }).code).toBe("provider_error");
    expect(toAdapterError({ status: 200 }).code).toBe("provider_error");
  });
});

describe("limits", () => {
  it("pins the shared constants", () => {
    expect(DEFAULT_PAGE_SIZE).toBe(20);
    expect(MAX_PAGE_SIZE).toBe(100);
    expect(GMAIL_CONCURRENCY).toBe(5);
    expect(MAX_BODY_CHARS).toBe(200_000);
  });

  it("resolves page size to 1..100 with default 20", () => {
    expect(resolveLimit()).toBe(20);
    expect(resolveLimit(Number.NaN)).toBe(20);
    expect(resolveLimit(1)).toBe(1);
    expect(resolveLimit(100)).toBe(100);
    expect(resolveLimit(0)).toBe(1);
    expect(resolveLimit(-5)).toBe(1);
    expect(resolveLimit(101)).toBe(100);
    expect(resolveLimit(Number.POSITIVE_INFINITY)).toBe(100);
    expect(resolveLimit(7.9)).toBe(7);
  });

  it("rejects an oversize body representation instead of truncating", () => {
    expect(() => assertBodyWithinLimit("a".repeat(MAX_BODY_CHARS))).not.toThrow();
    expect(codeOfSync(() => assertBodyWithinLimit("a".repeat(MAX_BODY_CHARS + 1)))).toBe("too_large");
  });
});

describe("getJson", () => {
  it("returns parsed JSON from Gmail and Graph with a fixed request shape", async () => {
    const fetchImpl = fetchReturning(() => jsonResponse({ messages: [] }));
    await expect(getJson(GMAIL_URL, TOKEN, { fetchImpl })).resolves.toEqual({ messages: [] });
    await expect(getJson(GRAPH_URL, TOKEN, { fetchImpl })).resolves.toEqual({ messages: [] });
    await expect(
      getJson("https://graph.microsoft.com/v1.0/users/shared@example.com/messages", TOKEN, { fetchImpl }),
    ).resolves.toEqual({ messages: [] });

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(GMAIL_URL);
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(init?.headers).toEqual({ Accept: "application/json", Authorization: `Bearer ${TOKEN}` });
  });

  it.each([
    ["plain http", "http://gmail.googleapis.com/gmail/v1/users/me/messages"],
    ["other host", "https://example.com/gmail/v1/users/me/messages"],
    ["lookalike host", "https://gmail.googleapis.com.example.net/gmail/v1/users/me/messages"],
    ["credentials in URL", "https://user:pass@gmail.googleapis.com/gmail/v1/users/me/messages"],
    ["explicit port", "https://gmail.googleapis.com:8443/gmail/v1/users/me/messages"],
    ["other Gmail user", "https://gmail.googleapis.com/gmail/v1/users/other@example.com/messages"],
    ["other Gmail API", "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages"],
    ["Graph beta", "https://graph.microsoft.com/beta/me/messages"],
    ["Graph root", "https://graph.microsoft.com/v1.0/me"],
    ["dot-dot escape", "https://gmail.googleapis.com/gmail/v1/users/me/../../../../other"],
    ["encoded dot-dot escape", "https://gmail.googleapis.com/gmail/v1/users/me/%2e%2e/%2e%2e/other"],
    ["encoded slash", "https://gmail.googleapis.com/gmail/v1/users/me/messages%2F..%2Fx"],
    ["fragment", "https://gmail.googleapis.com/gmail/v1/users/me/messages#x"],
    ["not a URL", "messages"],
  ])("refuses %s before any request", async (_name, url) => {
    const fetchImpl = fetchReturning(() => jsonResponse({}));
    await expect(codeOf(getJson(url, TOKEN, { fetchImpl }))).resolves.toBe("provider_error");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats an empty token as expired credentials without a request", async () => {
    const fetchImpl = fetchReturning(() => jsonResponse({}));
    await expect(codeOf(getJson(GMAIL_URL, "", { fetchImpl }))).resolves.toBe("auth_expired");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [401, "auth_expired"],
    [403, "provider_error"],
    [404, "not_found"],
    [413, "too_large"],
    [429, "rate_limited"],
    [500, "provider_error"],
    [503, "provider_error"],
  ] as const)("maps HTTP %i to %s and never exposes the error body", async (status, code) => {
    const fetchImpl = fetchReturning(
      () => new Response(JSON.stringify({ error: { message: SECRET_BODY } }), { status }),
    );
    let thrown: unknown;
    try {
      await getJson(GMAIL_URL, TOKEN, { fetchImpl });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AdapterError);
    const err = thrown as AdapterError;
    expect(err.code).toBe(code);
    expect(err.message).not.toContain(SECRET_BODY);
    expect(err.message).not.toContain(TOKEN);
    expect(err.cause).toBeUndefined();
  });

  it.each([301, 302, 303, 307, 308])("does not follow a %i redirect", async (status) => {
    const fetchImpl = fetchReturning(
      () => new Response(null, { status, headers: { location: "https://attacker.example/steal" } }),
    );
    let thrown: unknown;
    try {
      await getJson(GMAIL_URL, TOKEN, { fetchImpl });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AdapterError);
    expect((thrown as AdapterError).code).toBe("provider_error");
    expect((thrown as AdapterError).message).not.toContain("attacker");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects a declared Content-Length over the cap without reading the body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = fetchReturning(
      () => new Response(body, { status: 200, headers: { "content-length": "1000" } }),
    );
    await expect(codeOf(getJson(GMAIL_URL, TOKEN, { fetchImpl, maxBytes: 100 }))).resolves.toBe("too_large");
    expect(cancelled).toBe(true);
  });

  it("stops streaming once the byte cap is passed, even without Content-Length", async () => {
    let cancelled = false;
    let chunksSent = 0;
    const chunk = new TextEncoder().encode("x".repeat(40));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = fetchReturning(() => new Response(body, { status: 200 }));
    await expect(codeOf(getJson(GMAIL_URL, TOKEN, { fetchImpl, maxBytes: 100 }))).resolves.toBe("too_large");
    expect(cancelled).toBe(true);
    expect(chunksSent).toBeLessThan(10);
  });

  it("accepts a body of exactly the cap", async () => {
    const text = JSON.stringify({ a: "x".repeat(20) });
    const fetchImpl = fetchReturning(() => new Response(text, { status: 200 }));
    await expect(getJson(GMAIL_URL, TOKEN, { fetchImpl, maxBytes: text.length })).resolves.toEqual({
      a: "x".repeat(20),
    });
    await expect(codeOf(getJson(GMAIL_URL, TOKEN, { fetchImpl, maxBytes: text.length - 1 }))).resolves.toBe(
      "too_large",
    );
  });

  it("treats unusable bodies as provider errors", async () => {
    const cases: Response[] = [
      new Response("not json", { status: 200 }),
      new Response("", { status: 200 }),
      new Response(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), { status: 200 }),
      new Response(null, { status: 200 }),
    ];
    for (const res of cases) {
      await expect(codeOf(getJson(GMAIL_URL, TOKEN, { fetchImpl: fetchReturning(() => res) }))).resolves.toBe(
        "provider_error",
      );
    }
  });

  it("enforces the deadline on a request that never answers", async () => {
    let signal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<FetchFn>((_url, init) => {
      signal = init.signal;
      return new Promise<Response>(() => undefined);
    });
    await expect(codeOf(getJson(GMAIL_URL, TOKEN, { fetchImpl, deadlineMs: 20 }))).resolves.toBe("provider_error");
    expect(signal?.aborted).toBe(true);
  });

  it("enforces the deadline on a body that stalls", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => undefined),
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = fetchReturning(() => new Response(body, { status: 200 }));
    await expect(codeOf(getJson(GMAIL_URL, TOKEN, { fetchImpl, deadlineMs: 20 }))).resolves.toBe("provider_error");
    expect(cancelled).toBe(true);
  });

  it("sanitizes network failures and logs nothing", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const fetchImpl = vi.fn<FetchFn>(async () => {
      throw new TypeError(`connect failed for ${GMAIL_URL} with Bearer ${TOKEN}`);
    });
    let thrown: unknown;
    try {
      await getJson(GMAIL_URL, TOKEN, { fetchImpl });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AdapterError);
    const err = thrown as AdapterError;
    expect(err.code).toBe("provider_error");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain("gmail.googleapis.com");
    expect(err.cause).toBeUndefined();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("search cursor", () => {
  const query: SearchQuery = { query: "invoice", from: "billing@example.com", unread: true, limit: 20 };
  const gmail: CursorScope = { provider: "gmail", accountId: "acc_1", query };
  const m365: CursorScope = { provider: "m365", accountId: "acc_2", query };
  const pageToken: Continuation = { kind: "pageToken", value: "08512345678901234567" };

  /** Builds a cursor from an arbitrary payload, as an attacker could. */
  function forge(payload: unknown): string {
    return Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8").toString("base64url");
  }

  /** A valid payload for `gmail` to mutate. */
  function validPayload(): Record<string, unknown> {
    return JSON.parse(Buffer.from(encodeCursor(gmail, pageToken), "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
  }

  it("round-trips Gmail pageToken and Graph skiptoken and skip", () => {
    expect(decodeCursor(encodeCursor(gmail, pageToken), gmail)).toEqual(pageToken);
    const skiptoken: Continuation = { kind: "skiptoken", value: "Zm9vYmFy+/=-_.~" };
    expect(decodeCursor(encodeCursor(m365, skiptoken), m365)).toEqual(skiptoken);
    const skip: Continuation = { kind: "skip", value: "40" };
    expect(decodeCursor(encodeCursor(m365, skip), m365)).toEqual(skip);
  });

  it("carries only version, binding fields and the continuation, never a URL", () => {
    const payload = validPayload();
    expect(Object.keys(payload).sort()).toEqual(["a", "h", "k", "p", "t", "v"]);
    expect(JSON.stringify(payload)).not.toMatch(/https?:/);
    expect(payload).toMatchObject({ v: 1, p: "gmail", a: "acc_1", k: "pageToken", t: pageToken.value });
    expect(encodeCursor(gmail, pageToken)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encodeCursor(gmail, pageToken).length).toBeLessThanOrEqual(MAX_CURSOR_CHARS);
  });

  it("ignores the cursor field and key order but binds every other search field", () => {
    const cursor = encodeCursor(gmail, pageToken);
    const reordered: SearchQuery = { limit: 20, unread: true, from: "billing@example.com", query: "invoice", cursor };
    expect(decodeCursor(cursor, { ...gmail, query: reordered })).toEqual(pageToken);
    expect(decodeCursor(cursor, { ...gmail, query: { ...query, folder: undefined } })).toEqual(pageToken);

    const changed: SearchQuery[] = [
      { ...query, query: "receipt" },
      { ...query, from: "other@example.com" },
      { ...query, unread: false },
      { ...query, limit: 50 },
      { ...query, folder: "INBOX" },
      { ...query, since: "2026-01-01" },
    ];
    for (const q of changed) {
      expect(codeOfSync(() => decodeCursor(cursor, { ...gmail, query: q }))).toBe("not_found");
    }
  });

  it("rejects a cursor used for another provider or account", () => {
    const cursor = encodeCursor(gmail, pageToken);
    expect(codeOfSync(() => decodeCursor(cursor, { ...gmail, provider: "m365" }))).toBe("not_found");
    expect(codeOfSync(() => decodeCursor(cursor, { ...gmail, accountId: "acc_other" }))).toBe("not_found");
    const graphCursor = encodeCursor(m365, { kind: "skip", value: "20" });
    expect(codeOfSync(() => decodeCursor(graphCursor, gmail))).toBe("not_found");
    expect(codeOfSync(() => decodeCursor(graphCursor, { ...m365, accountId: "acc_1" }))).toBe("not_found");
  });

  it("rejects malformed cursors with a fixed message that does not echo the input", () => {
    const good = encodeCursor(gmail, pageToken);
    const invalidUtf8 = Buffer.from([0x7b, 0xff, 0x7d]).toString("base64url");
    const inputs: string[] = [
      "",
      "not a cursor",
      "a+b/c=",
      `${good}=`,
      `${good}!`,
      good.slice(0, -3),
      `${good.slice(0, -1)}${good.endsWith("A") ? "B" : "A"}`,
      "A".repeat(MAX_CURSOR_CHARS + 1),
      forge("not json"),
      forge("null"),
      forge("[]"),
      forge("42"),
      forge('"text"'),
      invalidUtf8,
    ];
    for (const input of inputs) {
      let thrown: unknown;
      try {
        decodeCursor(input, gmail);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AdapterError);
      expect((thrown as AdapterError).code).toBe("not_found");
      expect((thrown as AdapterError).message).not.toContain(input.slice(0, 16) || "\u0000");
    }
  });

  it("rejects payloads with missing, extra or mistyped fields", () => {
    const base = validPayload();
    const without = (key: string): Record<string, unknown> => {
      const { [key]: _omit, ...rest } = base;
      return rest;
    };
    const payloads: unknown[] = [
      ...["v", "p", "a", "h", "k", "t"].map(without),
      { ...base, extra: "x" },
      { ...base, v: 2 },
      { ...base, v: "1" },
      { ...base, p: 1 },
      { ...base, a: 1 },
      { ...base, h: "0".repeat(43) },
      { ...base, k: 1 },
      { ...base, t: 1 },
      { ...base, t: ["x"] },
      { ...base, k: "skiptoken" }, // not a Gmail continuation
      { ...base, k: "skip", t: "20" }, // not a Gmail continuation
      { ...base, k: "url" },
      JSON.stringify(base).replace("{", '{"__proto__":{"polluted":true},'),
    ];
    for (const payload of payloads) {
      expect(codeOfSync(() => decodeCursor(forge(payload), gmail))).toBe("not_found");
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("validates the continuation value", () => {
    const hashOf = (scope: CursorScope): unknown => {
      const valid = scope.provider === "gmail" ? pageToken : ({ kind: "skip", value: "1" } as const);
      return (JSON.parse(Buffer.from(encodeCursor(scope, valid), "base64url").toString("utf8")) as { h: unknown }).h;
    };
    const withToken = (kind: string, value: string, scope: CursorScope): string =>
      forge({ v: 1, p: scope.provider, a: scope.accountId, h: hashOf(scope), k: kind, t: value });
    for (const bad of ["", "https://evil.example/x", "a://b", "has space", "a&b=c", "a?b", "a#b", "line\nbreak", "é"]) {
      expect(codeOfSync(() => decodeCursor(withToken("pageToken", bad, gmail), gmail))).toBe("not_found");
    }
    expect(codeOfSync(() => decodeCursor(withToken("pageToken", "a".repeat(MAX_CONTINUATION_CHARS + 1), gmail), gmail))).toBe("not_found");
    for (const bad of ["", "01", "-1", "1.5", "1e3", "0x10", " 1", "1 ", "1234567890", "abc"]) {
      expect(codeOfSync(() => decodeCursor(withToken("skip", bad, m365), m365))).toBe("not_found");
    }
    // Sanity: the same builder produces accepted cursors for valid values.
    expect(decodeCursor(withToken("skip", "0", m365), m365)).toEqual({ kind: "skip", value: "0" });
    expect(decodeCursor(withToken("skip", "123456789", m365), m365)).toEqual({ kind: "skip", value: "123456789" });
    expect(decodeCursor(withToken("pageToken", "a".repeat(MAX_CONTINUATION_CHARS), gmail), gmail).value).toHaveLength(
      MAX_CONTINUATION_CHARS,
    );
  });

  it("refuses to encode an unusable provider continuation", () => {
    const bad: [CursorScope, Continuation][] = [
      [gmail, { kind: "pageToken", value: "" }],
      [gmail, { kind: "pageToken", value: "https://gmail.googleapis.com/next" }],
      [gmail, { kind: "pageToken", value: "a".repeat(MAX_CONTINUATION_CHARS + 1) }],
      [gmail, { kind: "skiptoken", value: "abc" }],
      [gmail, { kind: "skip", value: "10" }],
      [m365, { kind: "pageToken", value: "abc" }],
      [m365, { kind: "skip", value: "ten" }],
      [{ ...gmail, accountId: "a".repeat(MAX_CURSOR_CHARS) }, pageToken],
    ];
    for (const [scope, continuation] of bad) {
      expect(codeOfSync(() => encodeCursor(scope, continuation))).toBe("provider_error");
    }
  });
});
