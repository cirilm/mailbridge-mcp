/**
 * Contract tests for the Gmail read path. Everything runs against a synthetic `fetch`: no network, no
 * credentials, no real mail. The fake records every request so the tests can pin exactly what is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterError, errorFromStatus, type AdapterErrorCode } from "../src/adapters/errors.js";
import { GmailAdapter } from "../src/adapters/gmail.js";
import {
  decodeHtmlEntities,
  decodeMimeWords,
  htmlToText,
  parseAddressList,
} from "../src/adapters/gmail-mime.js";
import { buildGmailFilters } from "../src/adapters/gmail-query.js";
import { MAX_BODY_CHARS, MAX_PROVIDER_JSON_BYTES, decodeCursor, type FetchFn } from "../src/adapters/read.js";
import { NotImplementedError, type Account, type AdapterCredentials, type SearchQuery } from "../src/adapters/types.js";

const ORIGIN = "https://gmail.googleapis.com";
const BASE = `${ORIGIN}/gmail/v1/users/me`;
const TOKEN = "synthetic-access-token-123";
const CREDS: AdapterCredentials = { accessToken: TOKEN };
const SECRET = "SYNTHETIC-SECRET-BODY";
const INTERNAL_DATE = "1767225600000"; // 2026-01-01T00:00:00.000Z
const ISO_DATE = "2026-01-01T00:00:00.000Z";

function account(overrides: Partial<Account> = {}): Account {
  return {
    accountId: "acc1",
    userId: "user1",
    provider: "gmail",
    address: "me@example.com",
    label: "Test",
    mailboxType: "own",
    sendPolicy: "draft_only",
    isDefault: true,
    status: "ok",
    ...overrides,
  };
}

function query(overrides: Partial<SearchQuery> = {}): SearchQuery {
  return { limit: 20, ...overrides };
}

const b64 = (value: string | Buffer): string => Buffer.from(value).toString("base64url");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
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

// ---------------------------------------------------------------------------
// Synthetic Gmail
// ---------------------------------------------------------------------------

const seen: string[] = [];

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function gmail(handler: Handler) {
  return vi.fn<FetchFn>(async (url, init) => {
    seen.push(url);
    return handler(new URL(url), init);
  });
}

const header = (name: string, value: string) => ({ name, value });

function listBody(ids: string[], nextPageToken?: string): unknown {
  return {
    ...(ids.length > 0 ? { messages: ids.map((id) => ({ id, threadId: `t${id}` })) } : {}),
    ...(nextPageToken === undefined ? {} : { nextPageToken }),
    resultSizeEstimate: ids.length,
  };
}

function metaMessage(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    threadId: `t${id}`,
    labelIds: ["INBOX"],
    snippet: "A snippet",
    internalDate: INTERNAL_DATE,
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        header("From", "Alice <alice@example.com>"),
        header("To", "bob@example.com"),
        header("Subject", "Hello"),
      ],
    },
    ...extra,
  };
}

/** A router for the two Gmail endpoints used by search. */
function searchRouter(ids: string[], next?: string, detail?: (id: string) => Response | Promise<Response>) {
  return gmail((url) => {
    const m = /\/messages\/([^/]+)$/.exec(url.pathname);
    if (m === null) return json(listBody(ids, next));
    const id = decodeURIComponent(m[1] as string);
    return detail === undefined ? json(metaMessage(id)) : detail(id);
  });
}

function listUrl(fetchFn: ReturnType<typeof gmail>): URL {
  return new URL(fetchFn.mock.calls[0]?.[0] as string);
}

function textPart(text: string | Buffer, extra: Record<string, unknown> = {}, type = "text/plain; charset=UTF-8") {
  return {
    mimeType: type.split(";")[0],
    filename: "",
    headers: [header("Content-Type", type)],
    body: { size: Buffer.byteLength(text), data: b64(text) },
    ...extra,
  };
}

function fullMessage(payload: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "abc123",
    threadId: "tabc123",
    labelIds: ["INBOX", "STARRED"],
    snippet: "It&#39;s &amp; fine",
    internalDate: INTERNAL_DATE,
    sizeEstimate: 1000,
    payload,
    ...extra,
  };
}

function singlePart(part: Record<string, unknown>): Record<string, unknown> {
  return fullMessage({
    ...part,
    headers: [
      ...((part.headers as unknown[] | undefined) ?? []),
      header("From", "Alice <alice@example.com>"),
      header("Subject", "Subject"),
    ],
  });
}

async function getMessageFrom(raw: unknown, id = "abc123") {
  const fetchFn = gmail(() => json(raw));
  return new GmailAdapter({ fetchImpl: fetchFn }).getMessage(account(), CREDS, id);
}

let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  seen.length = 0;
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
});

afterEach(() => {
  // The adapter only ever talks to the fixed Gmail origin and never downloads attachments or raw mail.
  for (const url of seen) {
    expect(url.startsWith(`${BASE}/messages`)).toBe(true);
    expect(url).not.toContain("/attachments/");
    expect(url).not.toContain("format=raw");
    expect(url).not.toContain(TOKEN);
  }
  for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// search: requests, filters, dates
// ---------------------------------------------------------------------------

describe("Gmail search requests", () => {
  it("lists IDs, then fetches metadata, using only fixed Gmail targets and a bearer token", async () => {
    const f = searchRouter(["a1", "b2"]);
    await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query());

    expect(f).toHaveBeenCalledTimes(3);
    const list = listUrl(f);
    expect(list.origin + list.pathname).toBe(`${BASE}/messages`);
    expect(list.searchParams.get("maxResults")).toBe("20");
    expect(list.searchParams.get("fields")).toBe("messages(id,threadId),nextPageToken");
    expect([...list.searchParams.keys()].sort()).toEqual(["fields", "maxResults"]);

    const details = f.mock.calls.slice(1).map(([url]) => new URL(url));
    expect(details.map((u) => u.origin + u.pathname).sort()).toEqual([`${BASE}/messages/a1`, `${BASE}/messages/b2`]);
    for (const u of details) {
      expect(u.searchParams.get("format")).toBe("metadata");
      expect(u.searchParams.getAll("metadataHeaders")).toEqual(["From", "To", "Subject", "Date", "Content-Type"]);
    }
    for (const [, init] of f.mock.calls) {
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("manual");
      expect(init.headers).toEqual({ Accept: "application/json", Authorization: `Bearer ${TOKEN}` });
    }
  });

  it("builds structured filters with escaped, quoted values and epoch dates", async () => {
    const f = searchRouter([]);
    await new GmailAdapter({ fetchImpl: f }).search(
      account(),
      CREDS,
      query({
        query: "invoice 2024",
        from: "alice@example.com",
        to: "bob@example.com",
        subject: "Q4 report",
        since: "2026-01-01",
        until: "2026-02-01T10:30:00Z",
        folder: "Inbox",
        hasAttachment: true,
        unread: false,
        limit: 7,
      }),
    );
    const params = listUrl(f).searchParams;
    expect(params.get("q")).toBe(
      '"invoice" "2024" from:"alice@example.com" to:"bob@example.com" subject:"Q4 report" ' +
        "after:1767225599 before:1769941801 has:attachment -is:unread",
    );
    expect(params.get("labelIds")).toBe("INBOX");
    expect(params.get("maxResults")).toBe("7");
    expect(params.has("includeSpamTrash")).toBe(false);
  });

  it("uses the unread and no-attachment forms and omits q when there is no filter", async () => {
    expect(buildGmailFilters(query({ unread: true, hasAttachment: false })).q).toBe("-has:attachment is:unread");
    expect(buildGmailFilters(query({ query: "   ", from: "", subject: "  " }))).toEqual({ includeSpamTrash: false });

    const f = searchRouter([]);
    await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query());
    expect(listUrl(f).searchParams.has("q")).toBe(false);
  });

  it("maps folders to system label IDs, custom label IDs or a quoted label filter", () => {
    expect(buildGmailFilters(query({ folder: "SENT" }))).toEqual({ labelId: "SENT", includeSpamTrash: false });
    expect(buildGmailFilters(query({ folder: "drafts" })).labelId).toBe("DRAFT");
    expect(buildGmailFilters(query({ folder: "Label_123" }))).toEqual({ labelId: "Label_123", includeSpamTrash: false });
    expect(buildGmailFilters(query({ folder: "Project X" }))).toEqual({ q: 'label:"Project X"', includeSpamTrash: false });
    expect(buildGmailFilters(query({ folder: "Trash" }))).toEqual({ labelId: "TRASH", includeSpamTrash: true });
    expect(buildGmailFilters(query({ folder: "spam" }))).toEqual({ labelId: "SPAM", includeSpamTrash: true });
  });

  it("sends includeSpamTrash only for Trash and Spam", async () => {
    const f = searchRouter([]);
    await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query({ folder: "trash" }));
    const params = listUrl(f).searchParams;
    expect(params.get("labelIds")).toBe("TRASH");
    expect(params.get("includeSpamTrash")).toBe("true");
  });

  it("keeps hostile values inside a single quoted phrase", () => {
    const hostile = [
      'x" OR in:anywhere -label:secret "',
      "back\\slash\" more",
      "line\nbreak\r\nand\ttab",
      "\u201csmart quotes\u201d and \u00abguillemets\u00bb",
      "{a OR b} (c) -d in:trash",
      "a\u2028b\u2029c\u0000d",
      "\\",
      '"',
    ];
    for (const value of hostile) {
      const { q } = buildGmailFilters(query({ subject: value, from: value, to: value }));
      if (q === undefined) continue; // nothing left after cleaning
      for (const term of q.split(/ (?=(?:from|to|subject):)/)) {
        // field:"phrase" where the phrase holds no quote, backslash or control character
        expect(term).toMatch(/^(?:from|to|subject):"[^"\\\u0000-\u001f\u007f-\u009f\u2028\u2029\u201c\u201d\u00ab\u00bb]*"$/);
      }
    }
    expect(buildGmailFilters(query({ subject: 'x" OR in:anywhere' })).q).toBe('subject:"x OR in:anywhere"');
    // Free text is split into one literal phrase per word: operators and OR are never live.
    expect(buildGmailFilters(query({ query: 'OR in:trash {a b} (c) -d "e' })).q).toBe(
      '"OR" "in:trash" "{a" "b}" "(c)" "-d" "e"',
    );
    expect(buildGmailFilters(query({ folder: 'x" in:trash' })).q).toBe('label:"x in:trash"');
  });

  it("rejects oversized free text and fields instead of truncating", () => {
    expect(() => buildGmailFilters(query({ query: "a".repeat(513) }))).toThrow(AdapterError);
    expect(() => buildGmailFilters(query({ query: Array(40).fill("w").join(" ") }))).toThrow(AdapterError);
    expect(() => buildGmailFilters(query({ subject: "s".repeat(257) }))).toThrow(AdapterError);
    expect(() => buildGmailFilters(query({ folder: "f".repeat(257) }))).toThrow(AdapterError);
    expect(buildGmailFilters(query({ subject: "s".repeat(256) })).q).toBe(`subject:"${"s".repeat(256)}"`);
  });

  it("clamps the page size to 1..100 and defaults to 20", async () => {
    const sizes: [number, string][] = [
      [500, "100"],
      [100, "100"],
      [0, "1"],
      [-5, "1"],
      [7.9, "7"],
      [Number.NaN, "20"],
    ];
    for (const [limit, expected] of sizes) {
      const f = searchRouter([]);
      await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query({ limit }));
      expect(listUrl(f).searchParams.get("maxResults")).toBe(expected);
    }
  });

  it("rejects a list with more IDs than the limit instead of cutting it, and fetches no details", async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `m${i}`);
    const f = searchRouter(ids, "NEXT");
    expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query({ limit: 5 })))).toBe("provider_error");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("accepts a list with exactly the limit", async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `m${i}`);
    const f = searchRouter(ids);
    const result = await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query({ limit: 5 }));
    expect(result.messages).toHaveLength(5);
    expect(f).toHaveBeenCalledTimes(6);
  });
});

describe("date bounds", () => {
  const dayQuery = (over: Partial<SearchQuery>): SearchQuery => query(over);

  it("sends after one second early and before as the exclusive end: a date-only until covers its whole UTC day", () => {
    // 2026-03-05 UTC is 1772668800 .. 1772755199.
    expect(buildGmailFilters(dayQuery({ since: "2026-03-05", until: "2026-03-05" })).q).toBe("after:1772668799 before:1772755200");
    expect(buildGmailFilters(dayQuery({ until: "2026-03-05T10:00:00Z" })).q).toBe("before:1772704801");
    expect(buildGmailFilters(dayQuery({ since: "2026-03-05T12:00:00+02:00" })).q).toBe("after:1772704799");
    expect(buildGmailFilters(dayQuery({ since: "1970-01-01" })).q).toBe("after:0");
  });

  it("rejects dates the shared parser rejects, including a date-time without an offset and an empty range", () => {
    for (const bad of ["2026-03-05T10:00", "", " 2026-03-05", "2026-02-30", "1969-12-31", "yesterday"]) {
      expect(() => buildGmailFilters(dayQuery({ since: bad })), bad).toThrow(AdapterError);
      expect(() => buildGmailFilters(dayQuery({ until: bad })), bad).toThrow(AdapterError);
    }
    expect(() => buildGmailFilters(dayQuery({ since: "2026-03-06", until: "2026-03-05" }))).toThrow(AdapterError);
  });

  it("fails before any request on an unusable date", async () => {
    const f = searchRouter([]);
    for (const over of [{ since: "2026-02-30" }, { until: "x" }, { since: "2026-03-05T10:00" }]) {
      expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query(over)))).toBe("provider_error");
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("enforces the exact bounds on returned messages, whatever Gmail's own boundary does", async () => {
    const at = (iso: string) => String(Date.parse(iso));
    const dates: Record<string, string> = {
      early: at("2026-03-05T09:59:59.999Z"),
      first: at("2026-03-05T10:00:00.000Z"),
      last: at("2026-03-05T10:30:00.900Z"),
      late: at("2026-03-05T10:30:01.000Z"),
    };
    const f = searchRouter(Object.keys(dates), undefined, (id) => json(metaMessage(id, { internalDate: dates[id] })));
    const result = await new GmailAdapter({ fetchImpl: f }).search(
      account(),
      CREDS,
      query({ since: "2026-03-05T10:00:00Z", until: "2026-03-05T10:30:00Z" }),
    );
    expect(result.messages.map((m) => m.messageId)).toEqual(["acc1:first", "acc1:last"]);
  });
});

// ---------------------------------------------------------------------------
// search: pagination
// ---------------------------------------------------------------------------

describe("Gmail search pagination", () => {
  it("returns an opaque cursor bound to the account and search, and resumes with it", async () => {
    const q1 = query({ from: "alice@example.com", limit: 2 });
    const f1 = searchRouter(["a1", "b2"], "TOKEN_PAGE_2");
    const adapter = new GmailAdapter({ fetchImpl: f1 });
    const page1 = await adapter.search(account(), CREDS, q1);

    expect(page1.nextCursor).toBeDefined();
    expect(page1.nextCursor).not.toContain("TOKEN_PAGE_2");
    expect(page1.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(page1.nextCursor as string, { provider: "gmail", accountId: "acc1", query: q1 })).toEqual({
      kind: "pageToken",
      value: "TOKEN_PAGE_2",
    });

    const f2 = searchRouter(["c3"]);
    const page2 = await new GmailAdapter({ fetchImpl: f2 }).search(account(), CREDS, { ...q1, cursor: page1.nextCursor });
    expect(listUrl(f2).searchParams.get("pageToken")).toBe("TOKEN_PAGE_2");
    expect(listUrl(f2).searchParams.get("q")).toBe('from:"alice@example.com"');
    expect(page2.nextCursor).toBeUndefined();
    expect(page2.messages.map((m) => m.messageId)).toEqual(["acc1:c3"]);
  });

  it("rejects cursors from another search, account or limit, and malformed cursors, without any request", async () => {
    const q1 = query({ from: "alice@example.com", limit: 2 });
    const first = await new GmailAdapter({ fetchImpl: searchRouter(["a1"], "TOKEN_PAGE_2") }).search(account(), CREDS, q1);
    const cursor = first.nextCursor as string;

    const f = searchRouter([]);
    const adapter = new GmailAdapter({ fetchImpl: f });
    const attempts: [Account, SearchQuery][] = [
      [account(), { ...q1, from: "mallory@example.com", cursor }],
      [account(), { ...q1, limit: 3, cursor }],
      [account({ accountId: "acc2" }), { ...q1, cursor }],
      [account(), { ...q1, cursor: "not a cursor" }],
      [account(), { ...q1, cursor: b64('{"v":1}') }],
      [account(), { ...q1, cursor: "" }],
    ];
    for (const [acc, q] of attempts) expect(await codeOf(adapter.search(acc, CREDS, q))).toBe("not_found");
    expect(f).not.toHaveBeenCalled();
  });

  it("treats an unusable provider page token as a provider error", async () => {
    for (const token of ["https://evil.example/x", "a b", "x".repeat(2049), 12345]) {
      const f = gmail(() => json({ messages: [], nextPageToken: token }));
      expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query()))).toBe("provider_error");
    }
  });

  it("returns a cursor even when a page is empty but Gmail has more", async () => {
    const f = gmail(() => json({ nextPageToken: "MORE", resultSizeEstimate: 0 }));
    const result = await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query());
    expect(result.messages).toEqual([]);
    expect(result.nextCursor).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// search: concurrency, partial failures, errors
// ---------------------------------------------------------------------------

describe("Gmail search detail fetches", () => {
  it("runs at most 5 detail requests at once and keeps Gmail's order", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `m${i}`);
    let inFlight = 0;
    let max = 0;
    const f = searchRouter(ids, undefined, async (id) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await sleep((ids.length - ids.indexOf(id)) * 2); // later IDs finish first
      inFlight--;
      return json(metaMessage(id));
    });
    const result = await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query());
    expect(max).toBe(5);
    expect(result.messages.map((m) => m.messageId)).toEqual(ids.map((id) => `acc1:${id}`));
  });

  it("handles the maximum of 100 results", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `m${i}`);
    let inFlight = 0;
    let max = 0;
    const f = searchRouter(ids, undefined, async (id) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await sleep(1);
      inFlight--;
      return json(metaMessage(id));
    });
    const result = await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query({ limit: 100 }));
    expect(result.messages).toHaveLength(100);
    expect(max).toBeLessThanOrEqual(5);
    expect(listUrl(f).searchParams.get("maxResults")).toBe("100");
  });

  it("skips a message deleted between the list and the detail request", async () => {
    const f = searchRouter(["a1", "b2", "c3"], undefined, (id) =>
      id === "b2" ? new Response(SECRET, { status: 404 }) : json(metaMessage(id)),
    );
    const result = await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query());
    expect(result.messages.map((m) => m.messageId)).toEqual(["acc1:a1", "acc1:c3"]);
  });

  it("fails the whole search on any other detail error and starts no further requests", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `m${i}`);
    const f = searchRouter(ids, undefined, async (id) => {
      if (id === "m0") return new Response(SECRET, { status: 429 });
      await sleep(25);
      return json(metaMessage(id));
    });
    expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query()))).toBe("rate_limited");
    expect(f).toHaveBeenCalledTimes(1 + 5); // the list plus the five already in flight
  });

  it("maps HTTP errors on the list request to adapter errors with no provider detail", async () => {
    for (const status of [401, 403, 404, 413, 429, 500, 503]) {
      const f = gmail(() => new Response(`${SECRET} ${TOKEN}`, { status }));
      let caught: unknown;
      try {
        await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query());
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AdapterError);
      expect((caught as AdapterError).code).toBe(errorFromStatus(status).code);
      expect((caught as AdapterError).message).not.toContain(SECRET);
      expect((caught as AdapterError).message).not.toContain(TOKEN);
      expect((caught as AdapterError).cause).toBeUndefined();
    }
    expect(errorFromStatus(401).code).toBe("auth_expired");
  });

  it("maps a 403 on a detail request the same way as errorFromStatus", async () => {
    const f = searchRouter(["a1"], undefined, () => new Response("", { status: 403 }));
    expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query()))).toBe(
      errorFromStatus(403).code,
    );
  });

  it("rejects unusable list responses", async () => {
    const bodies: unknown[] = [[], "text", { messages: "no" }, { messages: [{ threadId: "x" }] }, { messages: [null] }];
    for (const body of bodies) {
      const f = gmail(() => json(body));
      expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query()))).toBe("provider_error");
    }
    const notJson = gmail(() => new Response("<html>", { status: 200 }));
    expect(await codeOf(new GmailAdapter({ fetchImpl: notJson }).search(account(), CREDS, query()))).toBe("provider_error");
  });

  it("refuses IDs from Gmail that could change the request path, before fetching any detail", async () => {
    for (const id of ["../x", "a/b", "a?b=1", "a#b", "a%2fb", "a%2Fb", "%2e%2e", "a b", "", "x".repeat(65)]) {
      const f = gmail(() => json({ messages: [{ id, threadId: "t1" }] }));
      expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query())), id).toBe("provider_error");
      expect(f).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects a detail response for a different message or with no payload", async () => {
    for (const body of [metaMessage("other"), { ...metaMessage("a1"), payload: undefined }, "x", { id: "a1" }]) {
      const f = searchRouter(["a1"], undefined, () => json(body));
      expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query()))).toBe("provider_error");
    }
  });
});

// ---------------------------------------------------------------------------
// credentials and account checks
// ---------------------------------------------------------------------------

describe("credentials and account checks", () => {
  const badTokens: (string | undefined)[] = [undefined, "", "has space", "line\nbreak", "tab\t", "\u00e9", "x".repeat(4097)];

  it("fails with auth_expired and makes no request when the access token is missing or unusable", async () => {
    for (const accessToken of badTokens) {
      const f = searchRouter(["a1"]);
      const adapter = new GmailAdapter({ fetchImpl: f });
      const creds: AdapterCredentials = accessToken === undefined ? {} : { accessToken };
      expect(await codeOf(adapter.search(account(), creds, query()))).toBe("auth_expired");
      expect(await codeOf(adapter.getMessage(account(), creds, "abc123"))).toBe("auth_expired");
      expect(f).not.toHaveBeenCalled();
    }
  });

  it("maps a rejected token (401) to auth_expired", async () => {
    const f = gmail(() => new Response("", { status: 401 }));
    const adapter = new GmailAdapter({ fetchImpl: f });
    expect(await codeOf(adapter.search(account(), CREDS, query()))).toBe("auth_expired");
    expect(await codeOf(adapter.getMessage(account(), CREDS, "abc123"))).toBe("auth_expired");
  });

  it("rejects shared mailboxes with not_implemented and a mismatched provider, before any request", async () => {
    const f = searchRouter(["a1"]);
    const adapter = new GmailAdapter({ fetchImpl: f });
    const shared = account({ mailboxType: "shared" });
    expect(await codeOf(adapter.search(shared, CREDS, query()))).toBe("not_implemented");
    expect(await codeOf(adapter.getMessage(shared, CREDS, "abc123"))).toBe("not_implemented");
    expect(await codeOf(adapter.search(shared, {}, query()))).toBe("not_implemented"); // before the credential check
    const other = account({ provider: "m365" });
    expect(await codeOf(adapter.search(other, CREDS, query()))).toBe("provider_error");
    expect(await codeOf(adapter.getMessage(other, CREDS, "abc123"))).toBe("provider_error");
    expect(f).not.toHaveBeenCalled();
  });

  it("keeps the other operations unimplemented", async () => {
    const adapter = new GmailAdapter();
    await expect(adapter.getAttachment(account(), CREDS, "abc123", "att")).rejects.toBeInstanceOf(NotImplementedError);
    await expect(adapter.health(account(), CREDS)).rejects.toBeInstanceOf(NotImplementedError);
  });
});

// ---------------------------------------------------------------------------
// search: normalization
// ---------------------------------------------------------------------------

describe("Gmail search normalization", () => {
  it("normalizes IDs, addresses, subject, date, snippet and flags into a summary", async () => {
    const raw = metaMessage("a1", {
      labelIds: ["UNREAD", "INBOX", "CATEGORY_UPDATES"],
      snippet: "It&#39;s &lt;b&gt; &amp; &quot;fine&quot;\n",
      internalDate: "1767312000000",
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          header("From", '"Doe, John" <John.Doe@Example.COM>'),
          header("To", "bob@example.com, =?UTF-8?B?" + Buffer.from("\u017dlu\u0165ou\u010dk\u00fd").toString("base64") + "?= <z@example.com>"),
          header("Subject", "=?UTF-8?Q?Caf=C3=A9?= =?UTF-8?Q?_menu?=\r\n injected: header"),
          header("Date", "Thu, 01 Jan 2026 00:00:00 +0000"),
          header("Content-Type", "multipart/mixed; boundary=xyz"),
        ],
      },
    });
    const f = searchRouter(["a1"], undefined, () => json(raw));
    const { messages } = await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query());
    expect(messages).toEqual([
      {
        messageId: "acc1:a1",
        threadId: "ta1",
        accountId: "acc1",
        folder: "INBOX",
        from: { name: "Doe, John", email: "john.doe@example.com" },
        to: [{ email: "bob@example.com" }, { name: "\u017dlu\u0165ou\u010dk\u00fd", email: "z@example.com" }],
        date: "2026-01-02T00:00:00.000Z",
        subject: "Caf\u00e9 menu injected: header",
        snippet: "It's <b> & \"fine\"",
        hasAttachment: true,
        untrusted: true,
      },
    ]);
  });

  it("derives hasAttachment from the part tree, a multipart/mixed top level, or the search filter", async () => {
    const withParts = (parts: unknown[]) => metaMessage("a1", { payload: { mimeType: "multipart/mixed", headers: [], parts } });
    const pdf = { mimeType: "application/pdf", filename: "a.pdf", headers: [], body: { attachmentId: "ATT_1", size: 5 } };
    const logo = {
      mimeType: "image/png",
      filename: "logo.png",
      headers: [header("Content-ID", "<logo>")],
      body: { attachmentId: "ATT_2", size: 5 },
    };
    const cases: [Record<string, unknown>, SearchQuery, boolean][] = [
      [withParts([pdf]), query(), true],
      [withParts([logo]), query(), false], // inline images alone are not attachments
      [withParts([logo, pdf]), query(), true],
      [metaMessage("a1", { payload: { mimeType: "multipart/mixed", headers: [] } }), query(), true],
      [metaMessage("a1", { payload: { mimeType: "multipart/alternative", headers: [] } }), query(), false],
      [metaMessage("a1", { payload: { mimeType: "text/plain", headers: [header("Content-Type", "multipart/mixed")] } }), query(), true],
      [metaMessage("a1", { payload: { mimeType: "text/plain", headers: [] } }), query({ hasAttachment: true }), true],
      [withParts([pdf]), query({ hasAttachment: false }), false],
    ];
    for (const [raw, q, expected] of cases) {
      const f = searchRouter(["a1"], undefined, () => json(raw));
      const { messages } = await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, q);
      expect(messages[0]?.hasAttachment).toBe(expected);
    }
  });

  it("falls back to the Date header, drops unusable addresses and omits absent fields", async () => {
    const raw = {
      id: "a1",
      payload: { headers: [header("From", "not an address"), header("Date", "Thu, 01 Jan 2026 02:00:00 +0200")] },
    };
    const f = searchRouter(["a1"], undefined, () => json(raw));
    const { messages } = await new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query());
    expect(messages).toEqual([
      {
        messageId: "acc1:a1",
        accountId: "acc1",
        to: [],
        date: ISO_DATE,
        subject: "",
        snippet: "",
        hasAttachment: false,
        untrusted: true,
      },
    ]);
  });

  it("rejects a message with no usable date", async () => {
    for (const extra of [{ internalDate: undefined }, { internalDate: "not-a-number" }, { internalDate: 5 }]) {
      const f = searchRouter(["a1"], undefined, () => json(metaMessage("a1", extra)));
      expect(await codeOf(new GmailAdapter({ fetchImpl: f }).search(account(), CREDS, query()))).toBe("provider_error");
    }
  });
});

// ---------------------------------------------------------------------------
// getMessage
// ---------------------------------------------------------------------------

describe("Gmail getMessage request", () => {
  it("requests format=full for exactly one message at the fixed target", async () => {
    const f = gmail(() => json(singlePart(textPart("hi"))));
    await new GmailAdapter({ fetchImpl: f }).getMessage(account(), CREDS, "abc123");
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/messages/abc123?format=full`);
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ Accept: "application/json", Authorization: `Bearer ${TOKEN}` });
  });

  it("refuses IDs that could change the request path, before any request", async () => {
    const bad = ["../x", "../../settings", "a/b", "a?format=raw", "a#frag", "a%2fb", "a%2Fb", "%2e%2e", "a b", "a\nb", "", "x".repeat(65)];
    for (const id of bad) {
      const f = gmail(() => json(singlePart(textPart("hi"))));
      expect(await codeOf(new GmailAdapter({ fetchImpl: f }).getMessage(account(), CREDS, id)), id).toBe("not_found");
      expect(f).not.toHaveBeenCalled();
    }
    expect(await codeOf(new GmailAdapter().getMessage(account(), CREDS, undefined as unknown as string))).toBe("not_found");
  });

  it("maps 404 to not_found and rejects a response for another message", async () => {
    const missing = gmail(() => new Response(SECRET, { status: 404 }));
    expect(await codeOf(new GmailAdapter({ fetchImpl: missing }).getMessage(account(), CREDS, "abc123"))).toBe("not_found");
    const wrong = gmail(() => json(fullMessage(textPart("x"), { id: "other" })));
    expect(await codeOf(new GmailAdapter({ fetchImpl: wrong }).getMessage(account(), CREDS, "abc123"))).toBe("provider_error");
    for (const status of [401, 403, 429, 500]) {
      const f = gmail(() => new Response(SECRET, { status }));
      expect(await codeOf(new GmailAdapter({ fetchImpl: f }).getMessage(account(), CREDS, "abc123"))).toBe(
        errorFromStatus(status).code,
      );
    }
  });

  it("rejects responses that are not a message with a payload", async () => {
    for (const body of [[], "x", { id: "abc123" }, fullMessage(null), fullMessage("x"), fullMessage(textPart("x"), { labelIds: "INBOX" }), fullMessage(textPart("x"), { threadId: "../t" })]) {
      expect(await codeOf(getMessageFrom(body))).toBe("provider_error");
    }
  });

  it("rejects provider JSON above 4 MiB with too_large", async () => {
    const huge = JSON.stringify({ id: "abc123", padding: "x".repeat(MAX_PROVIDER_JSON_BYTES) });
    const withLength = gmail(() => new Response(huge, { status: 200, headers: { "content-length": String(huge.length) } }));
    expect(await codeOf(new GmailAdapter({ fetchImpl: withLength }).getMessage(account(), CREDS, "abc123"))).toBe("too_large");
    const streamed = gmail(() => new Response(huge, { status: 200 }));
    expect(await codeOf(new GmailAdapter({ fetchImpl: streamed }).getMessage(account(), CREDS, "abc123"))).toBe("too_large");
    const search = gmail(() => new Response(huge, { status: 200 }));
    expect(await codeOf(new GmailAdapter({ fetchImpl: search }).search(account(), CREDS, query()))).toBe("too_large");
  });
});

describe("Gmail getMessage MIME", () => {
  const pdf = {
    partId: "3",
    mimeType: "application/pdf",
    filename: "report.pdf",
    headers: [header("Content-Disposition", 'attachment; filename="report.pdf"')],
    body: { attachmentId: "ATT_pdf-1", size: 12345 },
  };
  const logo = {
    partId: "2",
    mimeType: "image/png",
    filename: "logo.png",
    headers: [header("Content-ID", "<logo@x>"), header("Content-Disposition", "inline; filename=logo.png")],
    body: { attachmentId: "ATT_logo", size: 99 },
  };
  const forwarded = {
    partId: "4",
    mimeType: "message/rfc822",
    filename: "fwd.eml",
    headers: [],
    body: { attachmentId: "ATT_eml", size: 500 },
    parts: [textPart("NESTED SECRET body of the attached message")],
  };

  it("walks nested multipart parts and normalizes text, HTML, attachments, addresses and flags", async () => {
    const payload = {
      mimeType: "multipart/mixed",
      filename: "",
      headers: [
        header("From", "Alice <alice@example.com>"),
        header("To", "bob@example.com"),
        header("Cc", "Carol <carol@example.com>, dave@example.com"),
        header("Subject", "Quarterly"),
      ],
      parts: [
        {
          mimeType: "multipart/related",
          filename: "",
          headers: [],
          parts: [
            {
              mimeType: "multipart/alternative",
              filename: "",
              headers: [],
              parts: [
                textPart("Hello\r\nworld \u017e"),
                textPart("<p>Hello <b>world</b></p>", {}, "text/html; charset=UTF-8"),
              ],
            },
            logo,
          ],
        },
        pdf,
        textPart("Second text part"),
        forwarded,
      ],
    };
    const msg = await getMessageFrom(fullMessage(payload));
    expect(msg).toEqual({
      messageId: "acc1:abc123",
      threadId: "tabc123",
      accountId: "acc1",
      folder: "INBOX",
      from: { name: "Alice", email: "alice@example.com" },
      to: [{ email: "bob@example.com" }],
      cc: [{ name: "Carol", email: "carol@example.com" }, { email: "dave@example.com" }],
      date: ISO_DATE,
      subject: "Quarterly",
      snippet: "It's & fine",
      bodyText: "Hello\nworld \u017e\nSecond text part",
      bodyHtml: "<p>Hello <b>world</b></p>",
      attachments: [
        { attachmentId: "ATT_logo", filename: "logo.png", mimeType: "image/png", sizeBytes: 99, isInline: true },
        { attachmentId: "ATT_pdf-1", filename: "report.pdf", mimeType: "application/pdf", sizeBytes: 12345, isInline: false },
        { attachmentId: "ATT_eml", filename: "fwd.eml", mimeType: "message/rfc822", sizeBytes: 500, isInline: false },
      ],
      hasAttachment: true,
      flags: { read: true, flagged: true },
      untrusted: true,
    });
    expect(msg.bodyText).not.toContain("NESTED SECRET");
  });

  it("reports unread and unstarred flags, and no HTML for a text-only message", async () => {
    const msg = await getMessageFrom(fullMessage(textPart("plain"), { labelIds: ["INBOX", "UNREAD"] }));
    expect(msg.flags).toEqual({ read: false, flagged: false });
    expect(msg.bodyText).toBe("plain");
    expect(msg).not.toHaveProperty("bodyHtml");
    expect(msg.attachments).toEqual([]);
    expect(msg.hasAttachment).toBe(false);
    expect(msg.cc).toEqual([]);
  });

  it("does not count inline-only attachments as hasAttachment but still lists them", async () => {
    const payload = { mimeType: "multipart/related", headers: [], parts: [textPart("x", {}, "text/html"), logo] };
    const msg = await getMessageFrom(fullMessage(payload));
    expect(msg.hasAttachment).toBe(false);
    expect(msg.attachments).toHaveLength(1);
  });

  it("decodes each text part with its own charset and removes byte-order marks and NULs", async () => {
    const latin2 = Buffer.from([0xae, 0x6c, 0x75, 0xbb, 0x6f, 0x75, 0xe8, 0x6b, 0xfd]);
    const msg = await getMessageFrom(
      fullMessage({
        mimeType: "multipart/alternative",
        headers: [],
        parts: [
          textPart(latin2, {}, "text/plain; charset=ISO-8859-2"),
          textPart(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("\u00e4\u0000x")]), {}, 'text/html; charset="utf-8"'),
        ],
      }),
    );
    expect(msg.bodyText).toBe("\u017dlu\u0165ou\u010dk\u00fd");
    expect(msg.bodyHtml).toBe("\u00e4x");
    const unknown = await getMessageFrom(fullMessage(textPart("ok", {}, "text/plain; charset=bogus-9")));
    expect(unknown.bodyText).toBe("ok");
  });

  it("derives text from HTML when there is no text/plain part", async () => {
    const html =
      "<html><head><style>.a{color:red}</style><title>T</title></head><body><p>Hi &amp; bye</p>" +
      "<script>alert('x')</script><div>line&nbsp;two</div>&lt;script&gt;</body></html>";
    const msg = await getMessageFrom(fullMessage(textPart(html, {}, "text/html; charset=UTF-8")));
    expect(msg.bodyHtml).toBe(html);
    expect(msg.bodyText).toBe("T\nHi & bye\n\nline two\n<script>");
    expect(msg.bodyText).not.toContain("alert");
    expect(msg.bodyText).not.toContain("color:red");
  });

  it("reads attachment metadata only: sanitizes names, types and IDs, and skips items that cannot be fetched", async () => {
    const parts = [
      { mimeType: "TEXT/Plain", filename: "../../etc/pass\u0000wd\r\n", headers: [], body: { attachmentId: "A1", size: 1 } },
      { mimeType: "not a type", filename: "C:\\dir\\file.bin", headers: [], body: { attachmentId: "A2", size: -4 } },
      { mimeType: "application/zip", filename: "=?UTF-8?Q?caf=C3=A9.zip?=", headers: [], body: { attachmentId: "A3", size: 2.5 } },
      { mimeType: "application/zip", filename: "..", headers: [], body: { attachmentId: "A4" } },
      { mimeType: "application/zip", filename: "no-id.zip", headers: [], body: { size: 5 } },
      { mimeType: "image/gif", filename: "", headers: [header("Content-ID", "<c>")], body: { attachmentId: "A5", size: 3 } },
    ];
    const msg = await getMessageFrom(fullMessage({ mimeType: "multipart/mixed", headers: [], parts }));
    expect(msg.attachments).toEqual([
      { attachmentId: "A1", filename: "pass wd", mimeType: "text/plain", sizeBytes: 1, isInline: false },
      { attachmentId: "A2", filename: "file.bin", mimeType: "application/octet-stream", sizeBytes: 0, isInline: false },
      { attachmentId: "A3", filename: "caf\u00e9.zip", mimeType: "application/zip", sizeBytes: 0, isInline: false },
      { attachmentId: "A4", filename: "attachment", mimeType: "application/zip", sizeBytes: 0, isInline: false },
      { attachmentId: "A5", filename: "attachment", mimeType: "image/gif", sizeBytes: 3, isInline: true },
    ]);
    for (const id of ["../x", "a/b", "a b", "x".repeat(2049)]) {
      const bad = [{ mimeType: "application/zip", filename: "f.zip", headers: [], body: { attachmentId: id } }];
      expect(await codeOf(getMessageFrom(fullMessage({ mimeType: "multipart/mixed", headers: [], parts: bad })))).toBe("provider_error");
    }
  });

  it("never reads attachment bytes even when Gmail inlines them", async () => {
    const withData = { mimeType: "application/pdf", filename: "a.pdf", headers: [], body: { attachmentId: "A1", size: 3, data: b64("PDFBYTES") } };
    const msg = await getMessageFrom(fullMessage({ mimeType: "multipart/mixed", headers: [], parts: [textPart("body"), withData] }));
    expect(JSON.stringify(msg)).not.toContain("PDFBYTES");
    expect(JSON.stringify(msg)).not.toContain(b64("PDFBYTES"));
  });

  it("limits tree depth and part count", async () => {
    let deep: Record<string, unknown> = textPart("leaf");
    for (let i = 0; i < 25; i++) deep = { mimeType: "multipart/mixed", headers: [], parts: [deep] };
    expect(await codeOf(getMessageFrom(fullMessage(deep)))).toBe("provider_error");

    let ok: Record<string, unknown> = textPart("leaf");
    for (let i = 0; i < 15; i++) ok = { mimeType: "multipart/mixed", headers: [], parts: [ok] };
    expect((await getMessageFrom(fullMessage(ok))).bodyText).toBe("leaf");

    const many = { mimeType: "multipart/mixed", headers: [], parts: Array.from({ length: 501 }, () => textPart("x")) };
    expect(await codeOf(getMessageFrom(fullMessage(many)))).toBe("provider_error");
  });

  it("rejects malformed body data", async () => {
    for (const data of ["not base64!", "a+b/c=", 5]) {
      const part = { mimeType: "text/plain", filename: "", headers: [], body: { size: 3, data } };
      expect(await codeOf(getMessageFrom(fullMessage(part)))).toBe("provider_error");
    }
  });
});

describe("Gmail body size caps", () => {
  const text = (n: number) => textPart("a".repeat(n));
  const html = (n: number) => textPart("b".repeat(n), {}, "text/html; charset=UTF-8");

  it("accepts exactly 200,000 characters in each format", async () => {
    expect(MAX_BODY_CHARS).toBe(200_000);
    const msg = await getMessageFrom(fullMessage({ mimeType: "multipart/alternative", headers: [], parts: [text(MAX_BODY_CHARS), html(MAX_BODY_CHARS)] }));
    expect(msg.bodyText).toHaveLength(MAX_BODY_CHARS);
    expect(msg.bodyHtml).toHaveLength(MAX_BODY_CHARS);
  });

  it("rejects, not truncates, one character over the cap in either format", async () => {
    expect(await codeOf(getMessageFrom(fullMessage(text(MAX_BODY_CHARS + 1))))).toBe("too_large");
    expect(await codeOf(getMessageFrom(fullMessage(html(MAX_BODY_CHARS + 1))))).toBe("too_large");
    // Over the cap in HTML only, with a small text part: still rejected.
    const mixed = { mimeType: "multipart/alternative", headers: [], parts: [textPart("small"), html(MAX_BODY_CHARS + 1)] };
    expect(await codeOf(getMessageFrom(fullMessage(mixed)))).toBe("too_large");
  });

  it("counts several text parts together", async () => {
    const parts = [text(120_000), text(120_000)];
    expect(await codeOf(getMessageFrom(fullMessage({ mimeType: "multipart/mixed", headers: [], parts })))).toBe("too_large");
  });

  it("rejects huge encoded bodies before decoding them", async () => {
    const huge = { mimeType: "text/plain", filename: "", headers: [], body: { size: 1, data: "A".repeat(MAX_BODY_CHARS * 4 * 2) } };
    const decodeSpy = vi.spyOn(Buffer, "from");
    expect(await codeOf(getMessageFrom(fullMessage(huge)))).toBe("too_large");
    const decodedHuge = decodeSpy.mock.calls.some(([value]) => typeof value === "string" && value.length >= MAX_BODY_CHARS * 8);
    expect(decodedHuge).toBe(false);
    // Within the byte budget but over the character cap once decoded.
    const dense = { mimeType: "text/plain", filename: "", headers: [], body: { size: 1, data: "QUFB".repeat(250_000) } };
    expect(await codeOf(getMessageFrom(fullMessage(dense)))).toBe("too_large");
  });

  it("rejects a body Gmail did not deliver inline", async () => {
    const part = { mimeType: "text/plain", filename: "", headers: [], body: { attachmentId: "BODYREF", size: 500_000 } };
    expect(await codeOf(getMessageFrom(fullMessage(part)))).toBe("too_large");
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

describe("address parsing", () => {
  it("parses names, quoted commas, comments and groups, lower-casing the address", () => {
    expect(parseAddressList('"Doe, John" <John.Doe@Example.com>, plain@x.org, Team <t@x.org> (ignored)')).toEqual([
      { name: "Doe, John", email: "john.doe@example.com" },
      { email: "plain@x.org" },
      { name: "Team", email: "t@x.org" },
    ]);
    expect(parseAddressList('Friends: a@x.org, "B C" <b@x.org>;, c@x.org')).toEqual([
      { email: "a@x.org" },
      { name: "B C", email: "b@x.org" },
      { email: "c@x.org" },
    ]);
    expect(parseAddressList("bob@x.org (Bob Builder)")).toEqual([{ name: "Bob Builder", email: "bob@x.org" }]);
    expect(parseAddressList('"Esc \\"q\\" \\\\" <e@x.org>')).toEqual([{ name: 'Esc "q" \\', email: "e@x.org" }]);
  });

  it("drops entries without a usable address and handles empty input", () => {
    expect(parseAddressList(undefined)).toEqual([]);
    expect(parseAddressList("")).toEqual([]);
    expect(parseAddressList("undisclosed-recipients:;")).toEqual([]);
    expect(parseAddressList("not-an-email, <>, a@@b, @x.org, a b@x.org, <a@b.org")).toEqual([]);
  });

  it("collapses control characters in names, decodes encoded words and caps the list", () => {
    expect(parseAddressList('"a\r\nBcc: evil@x.org" <a@x.org>')).toEqual([{ name: "a Bcc: evil@x.org", email: "a@x.org" }]);
    const encoded = `=?UTF-8?B?${Buffer.from("\u017dlu\u0165").toString("base64")}?= <z@x.org>`;
    expect(parseAddressList(encoded)).toEqual([{ name: "\u017dlu\u0165", email: "z@x.org" }]);
    const many = Array.from({ length: 150 }, (_, i) => `u${i}@x.org`).join(", ");
    expect(parseAddressList(many)).toHaveLength(100);
    expect(parseAddressList(`<${"a".repeat(65)}@x.org>`)).toEqual([]);
  });
});

describe("text decoding helpers", () => {
  it("decodes RFC 2047 words and leaves ordinary text alone", () => {
    expect(decodeMimeWords("plain text")).toBe("plain text");
    expect(decodeMimeWords("=?UTF-8?Q?a?= =?UTF-8?Q?b?=")).toBe("ab");
    expect(decodeMimeWords("x =?ISO-8859-2?Q?=AElu?= y")).toBe("x \u017dlu y");
    expect(decodeMimeWords("=?UTF-8?B?%%%?=")).not.toContain("\ufffd\ufffd\ufffd\ufffd");
    expect(decodeMimeWords("=?bogus-charset?B?aGk=?=")).toBe("hi");
  });

  it("decodes entities once, with invalid numeric entities replaced", () => {
    expect(decodeHtmlEntities("&amp;lt; &#65; &#x42; &quot;&apos;&nbsp;")).toBe("&lt; A B \"' ");
    expect(decodeHtmlEntities("&#0; &#xD800; &#1114112; &unknown;")).toBe("\ufffd \ufffd \ufffd &unknown;");
  });

  it("converts HTML to text in linear time even for hostile input", () => {
    expect(htmlToText("<p>a</p><p>b<br>c</p><table><tr><td>1</td><td>2</td></tr></table>")).toBe("a\n\nb\nc\n\n1 2");
    expect(htmlToText("x<!-- hidden -->y<script>bad</script >z<style>bad</style>w")).toBe("x y z w");
    expect(htmlToText("1 < 2 and 3 > 2")).toBe("1 < 2 and 3 > 2");
    expect(htmlToText("keep<script>never closed")).toBe("keep");
    const hostile = "<script ".repeat(25_000);
    const hostile2 = "<!--".repeat(50_000);
    const hostile3 = "<a ".repeat(60_000);
    const start = Date.now();
    htmlToText(hostile);
    htmlToText(hostile2);
    htmlToText(hostile3);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
