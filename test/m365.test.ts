/** Synthetic tests for the Microsoft Graph read path. No network: every request goes to an injected fake fetch. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError, errorFromStatus, type AdapterErrorCode } from "../src/adapters/errors.js";
import { M365Adapter } from "../src/adapters/m365.js";
import { htmlToText } from "../src/adapters/m365-normalize.js";
import { MAX_BODY_CHARS, MAX_PROVIDER_JSON_BYTES, encodeCursor, type FetchFn } from "../src/adapters/read.js";
import type { Account, AdapterCredentials, SearchQuery } from "../src/adapters/types.js";

const TOKEN = "synthetic-graph-token-123";
const SECRET = "SYNTHETIC-SECRET-BODY";
const creds: AdapterCredentials = { accessToken: TOKEN };
const ORIGIN = "https://graph.microsoft.com";

const own: Account = {
  accountId: "acc_own",
  userId: "user_1",
  provider: "m365",
  address: "me@example.com",
  label: "Own",
  mailboxType: "own",
  sendPolicy: "draft_only",
  isDefault: true,
  status: "ok",
};
const shared: Account = {
  ...own,
  accountId: "acc_shared",
  address: "team.inbox+ops@example.com",
  label: "Shared",
  mailboxType: "shared",
  isDefault: false,
};

// Real-looking Graph IDs: base64url-ish with '=', '-', '_' and '.'.
const MSG_ID =
  "AAMkAGVmMDEzMTM4LTZmYWUtNDdkNC1hMDZiLTU1OGY5OTZhYmY4OABGAAAAAAAiQ8W967B7TKBjgx9rVEURBwAiIsqMbYjsT5e-T7KTzTO4AAAAAAEMAAAiIsqMbYjsT5e-T7KTzTO4AAAHGXsQAAA=";
const MSG_ID_2 = "AAMk_AGVm.MDEz-Mj_c=";
const FOLDER_ID = "AAMkAGVmMDEzMTM4LTZmYWUtNDdkNC1hMDZiLTU1OGY5OTZhYmY4OAAuAAAAAAAiQ8W967B7TKBjgx9rVEURAQAiIsqMbYjsT5e-T7KTzTO4AAAAAAEMAAA=";

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
}

/** A fake fetch that answers each call with the next response and records every request. */
function fakeFetch(...responses: (() => Response)[]) {
  let n = 0;
  return vi.fn<FetchFn>(async () => {
    const make = responses[Math.min(n, responses.length - 1)];
    n += 1;
    if (make === undefined) throw new Error("no response configured");
    return make();
  });
}

function adapterWith(fetchImpl: FetchFn): M365Adapter {
  return new M365Adapter({ fetchImpl });
}

function urlOf(fetchImpl: ReturnType<typeof fakeFetch>, call = 0): URL {
  const first = fetchImpl.mock.calls[call];
  if (first === undefined) throw new Error("no request was made");
  return new URL(first[0]);
}

function item(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    conversationId: "AAQkConversation=",
    parentFolderId: "AAMkParentFolder=",
    from: { emailAddress: { name: "Alex Example", address: "alex@example.com" } },
    toRecipients: [{ emailAddress: { name: "Me", address: "me@example.com" } }],
    receivedDateTime: "2026-03-01T10:00:00Z",
    sentDateTime: "2026-03-01T09:59:00Z",
    subject: "Invoice March",
    bodyPreview: "Please find the invoice",
    hasAttachments: false,
    isRead: false,
    ...over,
  };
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

const base: SearchQuery = { limit: 20 };

// ---------------------------------------------------------------------------
// Search: targets and parameters
// ---------------------------------------------------------------------------

describe("search targets", () => {
  it("uses /me for an own mailbox with a fixed request shape", async () => {
    const f = fakeFetch(() => json({ value: [] }));
    await adapterWith(f).search(own, creds, base);
    const [url, init] = f.mock.calls[0] ?? [];
    const u = new URL(url ?? "");
    expect(u.origin).toBe(ORIGIN);
    expect(u.pathname).toBe("/v1.0/me/messages");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(init?.headers).toEqual({ Accept: "application/json", Authorization: `Bearer ${TOKEN}` });
    expect(init?.body).toBeUndefined();
  });

  it("uses /users/{encoded address} for a shared mailbox", async () => {
    const f = fakeFetch(() => json({ value: [] }));
    await adapterWith(f).search(shared, creds, base);
    expect(urlOf(f).origin + urlOf(f).pathname).toBe(`${ORIGIN}/v1.0/users/team.inbox%2Bops%40example.com/messages`);
  });

  it.each([
    ["INBOX", "inbox"],
    ["Inbox", "inbox"],
    ["Sent", "sentitems"],
    ["trash", "deleteditems"],
    ["spam", "junkemail"],
    ["archive", "archive"],
    [FOLDER_ID, encodeURIComponent(FOLDER_ID)],
  ])("addresses folder %s as mailFolders/%s", async (folder, segment) => {
    const f = fakeFetch(() => json({ value: [] }));
    await adapterWith(f).search(own, creds, { ...base, folder });
    expect(urlOf(f).pathname).toBe(`/v1.0/me/mailFolders/${segment}/messages`);
  });

  it("combines a shared mailbox with a folder", async () => {
    const f = fakeFetch(() => json({ value: [] }));
    await adapterWith(f).search(shared, creds, { ...base, folder: "inbox" });
    expect(urlOf(f).pathname).toBe("/v1.0/users/team.inbox%2Bops%40example.com/mailFolders/inbox/messages");
  });

  it.each([
    ["dot-dot", "../x"],
    ["only dot-dot", ".."],
    ["single dot", "."],
    ["dots", "..."],
    ["slash", "a/b"],
    ["backslash", "a\\b"],
    ["question mark", "a?$top=1"],
    ["hash", "a#b"],
    ["encoded slash", "a%2fb"],
    ["encoded dot-dot", "%2e%2e"],
    ["space", "a b"],
    ["too long", "A".repeat(513)],
  ])("rejects a folder with %s before any request", async (_name, folder) => {
    const f = fakeFetch(() => json({ value: [] }));
    await expect(codeOf(adapterWith(f).search(own, creds, { ...base, folder }))).resolves.toBe("not_found");
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    ["slash", "a@b.com/../../me"],
    ["encoded slash", "x%2f@example.com"],
    ["question mark", "a?@example.com"],
    ["hash", "a#@example.com"],
    ["no domain", "plain"],
    ["two ats", "a@b@example.com"],
    ["space", "a b@example.com"],
    ["empty", ""],
  ])("rejects a shared mailbox address with %s", async (_name, address) => {
    const f = fakeFetch(() => json({ value: [] }));
    await expect(codeOf(adapterWith(f).search({ ...shared, address }, creds, base))).resolves.toBe("provider_error");
    await expect(codeOf(adapterWith(f).getMessage({ ...shared, address }, creds, MSG_ID))).resolves.toBe("provider_error");
    expect(f).not.toHaveBeenCalled();
  });

  it("refuses an account of another provider", async () => {
    const f = fakeFetch(() => json({ value: [] }));
    await expect(codeOf(adapterWith(f).search({ ...own, provider: "gmail" }, creds, base))).resolves.toBe("provider_error");
    expect(f).not.toHaveBeenCalled();
  });
});

describe("search parameters", () => {
  const params = async (q: SearchQuery, account: Account = own): Promise<URLSearchParams> => {
    const f = fakeFetch(() => json({ value: [] }));
    await adapterWith(f).search(account, creds, q);
    return urlOf(f).searchParams;
  };

  it("bounds the page size to 1..100 with a default of 20", async () => {
    expect((await params({ limit: Number.NaN })).get("$top")).toBe("20");
    expect((await params({ limit: 5 })).get("$top")).toBe("5");
    expect((await params({ limit: 1000 })).get("$top")).toBe("100");
    expect((await params({ limit: 0 })).get("$top")).toBe("1");
  });

  it("selects fields without bodies and sends no attachment expansion", async () => {
    const p = await params(base);
    const select = (p.get("$select") ?? "").split(",");
    expect(select).toContain("bodyPreview");
    expect(select).not.toContain("body");
    expect(p.get("$expand")).toBeNull();
  });

  it("filter mode with no filters only orders", async () => {
    const p = await params(base);
    expect(p.get("$search")).toBeNull();
    expect(p.get("$filter")).toBeNull();
    expect(p.get("$orderby")).toBe("receivedDateTime desc");
  });

  it("filter mode puts receivedDateTime first so $orderby is valid", async () => {
    const p = await params({ ...base, unread: true });
    expect(p.get("$filter")).toBe("receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false");
    expect(p.get("$orderby")).toBe("receivedDateTime desc");
    expect(p.get("$search")).toBeNull();
  });

  it("filter mode converts dates, flags and bounds exactly", async () => {
    const p = await params({
      ...base,
      since: "2026-01-05",
      until: "2026-01-31",
      unread: false,
      hasAttachment: true,
    });
    expect(p.get("$filter")).toBe(
      "receivedDateTime ge 2026-01-05T00:00:00Z and receivedDateTime lt 2026-02-01T00:00:00Z and isRead eq true and hasAttachments eq true",
    );
  });

  it("treats a date-time bound as inclusive to the second and converts offsets to UTC", async () => {
    const p = await params({ ...base, since: "2026-01-05T10:00:00+02:00", until: "2026-01-06T12:30:00Z", hasAttachment: false });
    expect(p.get("$filter")).toBe(
      "receivedDateTime ge 2026-01-05T08:00:00Z and receivedDateTime lt 2026-01-06T12:30:01Z and hasAttachments eq false",
    );
  });

  it.each(["yesterday", "2026-02-30", "2026-13-01", "2026-1-1", "2026-01-01T10:00", "2026-01-01T25:00:00Z", "", "2026-01-01; drop"])(
    "rejects an unusable date %j before any request",
    async (since) => {
      if (since === "") return; // an empty value means "no bound"
      const f = fakeFetch(() => json({ value: [] }));
      await expect(codeOf(adapterWith(f).search(own, creds, { ...base, since }))).resolves.toBe("provider_error");
      await expect(codeOf(adapterWith(f).search(own, creds, { ...base, until: since }))).resolves.toBe("provider_error");
      expect(f).not.toHaveBeenCalled();
    },
  );

  it("text mode sends only $search, one quoted KQL phrase per value", async () => {
    const p = await params({ ...base, query: "quarterly invoice", from: "alex@example.com", to: "me@example.com", subject: "March" });
    expect(p.get("$search")).toBe(
      '"\\"quarterly invoice\\" AND from:\\"alex@example.com\\" AND to:\\"me@example.com\\" AND subject:\\"March\\""',
    );
    expect(p.get("$filter")).toBeNull();
    expect(p.get("$orderby")).toBeNull();
  });

  it("neutralizes quotes, backslashes, operators and control characters in user text", async () => {
    const p = await params({
      ...base,
      query: 'x\\" OR from:evil@example.com \u0000\n(subject:"y")',
      from: 'a" OR to:b',
    });
    const search = p.get("$search") ?? "";
    // The wrapper quotes and phrase quotes are the only quote characters, each escaped once; no stray backslashes.
    expect(search).toBe('"\\"x OR from:evil@example.com (subject: y )\\" AND from:\\"a OR to:b\\""');
    expect(search.replace(/\\"/g, "").replace(/^"|"$/g, "")).not.toMatch(/["\\]/);
    expect(search).not.toMatch(/[\u0000-\u001F]/);
  });

  it("ignores empty or whitespace-only text values and stays in filter mode", async () => {
    const p = await params({ ...base, query: "  ", from: '"', unread: true });
    expect(p.get("$search")).toBeNull();
    expect(p.get("$filter")).toContain("isRead eq false");
  });

  it("rejects over-long text values", async () => {
    const f = fakeFetch(() => json({ value: [] }));
    await expect(codeOf(adapterWith(f).search(own, creds, { ...base, from: "a".repeat(257) }))).resolves.toBe("provider_error");
    await expect(codeOf(adapterWith(f).search(own, creds, { ...base, query: "a".repeat(513) }))).resolves.toBe("provider_error");
    expect(f).not.toHaveBeenCalled();
  });

  it("text mode sends day-precision received terms", async () => {
    const p = await params({ ...base, query: "invoice", since: "2026-01-05T10:00:00Z", until: "2026-01-31" });
    expect(p.get("$search")).toBe('"\\"invoice\\" AND received>=2026-01-05 AND received<=2026-01-31"');
  });

  it("never combines $search with $filter or $orderby for any mix of filters", async () => {
    const texts: Partial<SearchQuery>[] = [{}, { query: "a" }, { from: "a" }, { to: "a" }, { subject: "a" }, { query: "a", from: "b", to: "c", subject: "d" }];
    const others: Partial<SearchQuery>[] = [
      {},
      { since: "2026-01-01" },
      { until: "2026-02-01" },
      { unread: true },
      { unread: false },
      { hasAttachment: true },
      { since: "2026-01-01", until: "2026-02-01", unread: true, hasAttachment: false },
    ];
    for (const t of texts) {
      for (const o of others) {
        for (const folder of [undefined, "inbox"]) {
          const p = await params({ ...base, ...t, ...o, ...(folder === undefined ? {} : { folder }) });
          const search = p.has("$search");
          expect(search).toBe(Object.keys(t).length > 0);
          if (search) {
            expect(p.has("$filter")).toBe(false);
            expect(p.has("$orderby")).toBe(false);
          } else {
            expect(p.get("$orderby")).toBe("receivedDateTime desc");
            if (p.has("$filter")) expect((p.get("$filter") ?? "").startsWith("receivedDateTime ge ")).toBe(true);
          }
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Search: results and page filtering
// ---------------------------------------------------------------------------

describe("search results", () => {
  it("normalizes messages", async () => {
    const f = fakeFetch(() =>
      json({
        value: [
          item(MSG_ID, { subject: "  Invoice\n\u0000March ", hasAttachments: true }),
          item(MSG_ID_2, { from: undefined, toRecipients: [{ emailAddress: { address: "not an address" } }, { emailAddress: { address: "b@example.com" } }] }),
        ],
      }),
    );
    const result = await adapterWith(f).search(own, creds, base);
    expect(result.nextCursor).toBeUndefined();
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toEqual({
      messageId: `acc_own:${MSG_ID}`,
      threadId: "AAQkConversation=",
      accountId: "acc_own",
      folder: "AAMkParentFolder=",
      from: { name: "Alex Example", email: "alex@example.com" },
      to: [{ name: "Me", email: "me@example.com" }],
      date: "2026-03-01T10:00:00.000Z",
      subject: "Invoice March",
      snippet: "Please find the invoice",
      hasAttachment: true,
      untrusted: true,
    });
    expect(result.messages[1]?.from).toBeUndefined();
    expect(result.messages[1]?.to).toEqual([{ email: "b@example.com" }]);
  });

  it.each([
    ["no id", { id: undefined }],
    ["unsafe id", { id: "a/b" }],
    ["dot id", { id: ".." }],
    ["no date", { receivedDateTime: undefined, sentDateTime: undefined }],
    ["bad date", { receivedDateTime: "soon", sentDateTime: "later" }],
  ])("fails the call on an item with %s", async (_name, over) => {
    const f = fakeFetch(() => json({ value: [item(MSG_ID, over)] }));
    await expect(codeOf(adapterWith(f).search(own, creds, base))).resolves.toBe("provider_error");
  });

  it.each([
    ["no value", {}],
    ["value not an array", { value: "x" }],
    ["a bare array", []],
    ["a string", "text"],
  ])("fails on a response with %s", async (_name, body) => {
    const f = fakeFetch(() => json(body));
    await expect(codeOf(adapterWith(f).search(own, creds, base))).resolves.toBe("provider_error");
  });

  it("fails when Graph returns more items than $top", async () => {
    const f = fakeFetch(() => json({ value: [item(MSG_ID), item(MSG_ID_2), item("AAMkThird=")] }));
    await expect(codeOf(adapterWith(f).search(own, creds, { limit: 2 }))).resolves.toBe("provider_error");
  });

  it("enforces unread, attachment and exact date constraints on text-mode pages", async () => {
    const f = fakeFetch(() =>
      json({
        value: [
          item("AAMk1=", { isRead: true, receivedDateTime: "2026-03-01T10:00:00Z" }),
          item("AAMk2=", { isRead: false, hasAttachments: false, receivedDateTime: "2026-03-01T10:00:00Z" }),
          item("AAMk3=", { isRead: false, hasAttachments: true, receivedDateTime: "2026-03-01T09:00:00Z" }),
          item("AAMk4=", { isRead: false, hasAttachments: true, receivedDateTime: "2026-03-01T10:00:00Z" }),
          item("AAMk5=", { isRead: false, hasAttachments: true, receivedDateTime: "2026-03-01T10:00:01Z" }),
        ],
      }),
    );
    const result = await adapterWith(f).search(own, creds, {
      limit: 20,
      query: "invoice",
      unread: true,
      hasAttachment: true,
      since: "2026-03-01T09:30:00Z",
      until: "2026-03-01T10:00:00Z",
    });
    expect(result.messages.map((m) => m.messageId)).toEqual(["acc_own:AAMk4="]);
  });

  it("does not post-filter filter-mode pages, which Graph already filtered", async () => {
    const f = fakeFetch(() => json({ value: [item("AAMk1=", { isRead: true })] }));
    const result = await adapterWith(f).search(own, creds, { limit: 20, unread: true });
    expect(result.messages).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

describe("pagination", () => {
  const query: SearchQuery = { limit: 2, query: "invoice", from: "alex@example.com" };
  const link = (path: string, qs: string): string => `${ORIGIN}${path}?${qs}`;

  async function firstPage(account: Account, q: SearchQuery, nextLink: unknown) {
    const f = fakeFetch(() => json({ value: [item(MSG_ID)], "@odata.nextLink": nextLink }));
    return { f, result: await adapterWith(f).search(account, creds, q) };
  }

  it("turns a skiptoken nextLink into a cursor and rebuilds the original request for page two", async () => {
    const nextLink = link("/v1.0/me/messages", '%24search=%22x%22&%24top=2&%24skiptoken=Q2Fub3A_-.~%3D%3D');
    const { f, result } = await firstPage(own, query, nextLink);
    expect(result.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(result.nextCursor).not.toContain("graph.microsoft.com");

    const f2 = fakeFetch(() => json({ value: [] }));
    await adapterWith(f2).search(own, creds, { ...query, cursor: result.nextCursor });
    const first = urlOf(f);
    const second = urlOf(f2);
    expect(f2).toHaveBeenCalledTimes(1);
    expect(second.pathname).toBe(first.pathname);
    for (const key of ["$top", "$select", "$search"]) expect(second.searchParams.get(key)).toBe(first.searchParams.get(key));
    // The token is preserved unchanged (decoded value identical, including '=' padding and '-_.~').
    expect(second.searchParams.get("$skiptoken")).toBe("Q2Fub3A_-.~==");
    expect(second.searchParams.has("$skip")).toBe(false);
  });

  it("preserves a decimal $skip for filter-mode pages", async () => {
    const q: SearchQuery = { limit: 2, unread: true, folder: "inbox" };
    const { result } = await firstPage(own, q, link("/v1.0/me/mailFolders/inbox/messages", "%24top=2&%24skip=2"));
    const f2 = fakeFetch(() => json({ value: [] }));
    await adapterWith(f2).search(own, creds, { ...q, cursor: result.nextCursor });
    const u = urlOf(f2);
    expect(u.pathname).toBe("/v1.0/me/mailFolders/inbox/messages");
    expect(u.searchParams.get("$skip")).toBe("2");
    expect(u.searchParams.get("$filter")).toBe("receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false");
    expect(u.searchParams.get("$orderby")).toBe("receivedDateTime desc");
  });

  it("accepts the shared-mailbox path in encoded, literal and OData-key forms", async () => {
    for (const path of [
      "/v1.0/users/team.inbox%2Bops%40example.com/messages",
      "/v1.0/users/team.inbox+ops@example.com/messages",
      "/v1.0/users('team.inbox%2Bops%40example.com')/messages",
      "/v1.0/users/TEAM.inbox%2Bops%40example.com/messages",
    ]) {
      const { result } = await firstPage(shared, query, link(path, "$skiptoken=abc"));
      expect(result.nextCursor, path).toBeDefined();
    }
  });

  it("accepts the folder OData-key form", async () => {
    const q: SearchQuery = { limit: 2, folder: FOLDER_ID };
    const { result } = await firstPage(own, q, link(`/v1.0/me/mailFolders('${FOLDER_ID}')/messages`, "$skip=2"));
    expect(result.nextCursor).toBeDefined();
  });

  it("never requests a URL from the response or the client", async () => {
    const evil = "https://attacker.example/steal?%24skiptoken=abc";
    const { f, result } = await firstPage(own, query, link("/v1.0/me/messages", "$skiptoken=abc"));
    expect(f).toHaveBeenCalledTimes(1);
    const f2 = fakeFetch(() => json({ value: [] }));
    await expect(codeOf(adapterWith(f2).search(own, creds, { ...query, cursor: evil }))).resolves.toBe("not_found");
    await adapterWith(f2).search(own, creds, { ...query, cursor: result.nextCursor });
    for (const [url] of [...f.mock.calls, ...f2.mock.calls]) expect(url.startsWith(`${ORIGIN}/v1.0/me/messages?`)).toBe(true);
  });

  it.each([
    ["other origin", "https://attacker.example/v1.0/me/messages?$skiptoken=abc"],
    ["lookalike host", "https://graph.microsoft.com.attacker.example/v1.0/me/messages?$skiptoken=abc"],
    ["http", "http://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc"],
    ["port", "https://graph.microsoft.com:8443/v1.0/me/messages?$skiptoken=abc"],
    ["credentials", "https://user:pw@graph.microsoft.com/v1.0/me/messages?$skiptoken=abc"],
    ["fragment", "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc#x"],
    ["other API version", "https://graph.microsoft.com/beta/me/messages?$skiptoken=abc"],
    ["other mailbox", "https://graph.microsoft.com/v1.0/users/other%40example.com/messages?$skiptoken=abc"],
    ["other collection", "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=abc"],
    ["extra path", "https://graph.microsoft.com/v1.0/me/messages/AAMk1=?$skiptoken=abc"],
    ["encoded slash", "https://graph.microsoft.com/v1.0/me%2Fmessages?$skiptoken=abc"],
    ["no token", "https://graph.microsoft.com/v1.0/me/messages?$top=2"],
    ["both token and skip", "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc&$skip=2"],
    ["duplicate token", "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc&$skiptoken=def"],
    ["non-decimal skip", "https://graph.microsoft.com/v1.0/me/messages?$skip=2abc"],
    ["negative skip", "https://graph.microsoft.com/v1.0/me/messages?$skip=-2"],
    ["token with a URL", "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=https://attacker.example"],
    ["token with a space", "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=a+b"],
    ["empty token", "https://graph.microsoft.com/v1.0/me/messages?$skiptoken="],
    ["relative", "/v1.0/me/messages?$skiptoken=abc"],
    ["not a string", 42],
    ["empty", ""],
  ])("fails closed on a nextLink with %s", async (_name, nextLink) => {
    const f = fakeFetch(() => json({ value: [item(MSG_ID)], "@odata.nextLink": nextLink }));
    await expect(codeOf(adapterWith(f).search(own, creds, query))).resolves.toBe("provider_error");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("rejects a cursor from another account, another search or another provider without a request", async () => {
    const { result } = await firstPage(own, query, link("/v1.0/me/messages", "$skiptoken=abc"));
    const cursor = result.nextCursor ?? "";
    const f = fakeFetch(() => json({ value: [] }));
    const a = adapterWith(f);
    await expect(codeOf(a.search({ ...own, accountId: "acc_other" }, creds, { ...query, cursor }))).resolves.toBe("not_found");
    await expect(codeOf(a.search(own, creds, { ...query, query: "other", cursor }))).resolves.toBe("not_found");
    await expect(codeOf(a.search(own, creds, { ...query, limit: 3, cursor }))).resolves.toBe("not_found");
    await expect(codeOf(a.search(own, creds, { ...query, cursor: "garbage" }))).resolves.toBe("not_found");
    const gmailCursor = encodeCursor({ provider: "gmail", accountId: "acc_own", query }, { kind: "pageToken", value: "abc" });
    await expect(codeOf(a.search(own, creds, { ...query, cursor: gmailCursor }))).resolves.toBe("not_found");
    expect(f).not.toHaveBeenCalled();
  });

  it("re-encodes a client continuation so a stray percent sign cannot form an escape", async () => {
    const scope = { provider: "m365" as const, accountId: "acc_own", query };
    const cursor = encodeCursor(scope, { kind: "skiptoken", value: "abc%zz%0d%0a" });
    const f = fakeFetch(() => json({ value: [] }));
    await adapterWith(f).search(own, creds, { ...query, cursor });
    const sent = f.mock.calls[0]?.[0] ?? "";
    expect(sent).toContain("%24skiptoken=abc%25zz%250d%250a");
    expect(sent).not.toMatch(/[\r\n]|%0d|%0a/i);
    expect(urlOf(f).searchParams.getAll("$skiptoken")).toEqual(["abc%zz%0d%0a"]);
  });

  it("sends a client continuation as exactly one query parameter", async () => {
    const scope = { provider: "m365" as const, accountId: "acc_own", query };
    const cursor = encodeCursor(scope, { kind: "skiptoken", value: "a/b=c:d%3D" });
    const f = fakeFetch(() => json({ value: [] }));
    await adapterWith(f).search(own, creds, { ...query, cursor });
    expect(urlOf(f).searchParams.getAll("$skiptoken")).toEqual(["a/b=c:d%3D"]);
    expect(urlOf(f).searchParams.has("$skip")).toBe(false);
  });

  it("sets no cursor when Graph reports no further page", async () => {
    const { result } = await firstPage(own, query, undefined);
    expect(result.nextCursor).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// getMessage
// ---------------------------------------------------------------------------

function fullMessage(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...item(MSG_ID),
    ccRecipients: [{ emailAddress: { name: "Cc Person", address: "cc@example.com" } }],
    body: { contentType: "html", content: "<html><body><p>Hello&nbsp;<b>team</b></p><p>Bye</p></body></html>" },
    flag: { flagStatus: "flagged" },
    isRead: true,
    attachments: [],
    ...over,
  };
}

describe("getMessage", () => {
  it("requests the message with an attachment-metadata expansion only", async () => {
    const f = fakeFetch(() => json(fullMessage()));
    await adapterWith(f).getMessage(own, creds, MSG_ID);
    const u = urlOf(f);
    expect(u.origin).toBe(ORIGIN);
    expect(u.pathname).toBe(`/v1.0/me/messages/${encodeURIComponent(MSG_ID)}`);
    expect(u.searchParams.get("$expand")).toBe("attachments($select=id,name,contentType,size,isInline)");
    expect(u.searchParams.get("$select")).toContain("body");
    expect(f.mock.calls[0]?.[1].method).toBe("GET");
  });

  it("targets a shared mailbox and real-looking IDs", async () => {
    for (const id of [MSG_ID, MSG_ID_2, "a.b-c_d=="]) {
      const f = fakeFetch(() => json(fullMessage()));
      await adapterWith(f).getMessage(shared, creds, id);
      expect(urlOf(f).pathname).toBe(`/v1.0/users/team.inbox%2Bops%40example.com/messages/${encodeURIComponent(id)}`);
    }
  });

  it.each([
    ["empty", ""],
    ["dot", "."],
    ["dot-dot", ".."],
    ["dots", "..."],
    ["parent path", "../me"],
    ["nested parent path", "a/../b"],
    ["slash", "a/b"],
    ["backslash", "a\\b"],
    ["question mark", "a?$expand=x"],
    ["hash", "a#b"],
    ["encoded slash", "a%2fb"],
    ["encoded backslash", "a%5Cb"],
    ["encoded dot-dot", "%2e%2e"],
    ["percent", "a%b"],
    ["space", "a b"],
    ["newline", "a\nb"],
    ["colon", "acc:AAMk="],
    ["non-ASCII", "AAMk\u00e9"],
    ["too long", "A".repeat(513)],
  ])("rejects a message ID with %s before any request", async (_name, id) => {
    const f = fakeFetch(() => json(fullMessage()));
    await expect(codeOf(adapterWith(f).getMessage(own, creds, id))).resolves.toBe("not_found");
    await expect(codeOf(adapterWith(f).getMessage(shared, creds, id))).resolves.toBe("not_found");
    expect(f).not.toHaveBeenCalled();
  });

  it("normalizes an HTML message into text, HTML, flags and addresses", async () => {
    const f = fakeFetch(() => json(fullMessage()));
    const m = await adapterWith(f).getMessage(own, creds, MSG_ID);
    expect(m.messageId).toBe(`acc_own:${MSG_ID}`);
    expect(m.accountId).toBe("acc_own");
    expect(m.untrusted).toBe(true);
    expect(m.bodyHtml).toBe("<html><body><p>Hello&nbsp;<b>team</b></p><p>Bye</p></body></html>");
    expect(m.bodyText).toBe("Hello team\n\nBye");
    expect(m.cc).toEqual([{ name: "Cc Person", email: "cc@example.com" }]);
    expect(m.flags).toEqual({ read: true, flagged: true });
    expect(m.from).toEqual({ name: "Alex Example", email: "alex@example.com" });
    expect(m.date).toBe("2026-03-01T10:00:00.000Z");
  });

  it("normalizes a plain-text message without HTML", async () => {
    const f = fakeFetch(() =>
      json(fullMessage({ body: { contentType: "text", content: "Line 1\r\nLine 2\u0000<b>kept</b>" }, flag: { flagStatus: "notFlagged" }, isRead: false })),
    );
    const m = await adapterWith(f).getMessage(own, creds, MSG_ID);
    expect(m.bodyText).toBe("Line 1\nLine 2<b>kept</b>");
    expect(m.bodyHtml).toBeUndefined();
    expect(m.flags).toEqual({ read: false, flagged: false });
  });

  it("returns empty text for a message without a body", async () => {
    const f = fakeFetch(() => json(fullMessage({ body: undefined })));
    const m = await adapterWith(f).getMessage(own, creds, MSG_ID);
    expect(m.bodyText).toBe("");
    expect(m.bodyHtml).toBeUndefined();
  });

  it("returns attachment metadata only, sanitized, and never content", async () => {
    const f = fakeFetch(() =>
      json(
        fullMessage({
          attachments: [
            {
              "@odata.type": "#microsoft.graph.fileAttachment",
              id: "AAMkAttach1=",
              name: "../../etc/passwd",
              contentType: "Application/PDF",
              size: 1234,
              isInline: false,
              contentBytes: SECRET,
            },
            { id: "AAMkAttach2=", name: "logo\u0000.png", contentType: "bad type", size: -5, isInline: true },
            { id: "a/b", name: "unsafe id" },
            { id: "AAMkAttach3=", name: "..", contentType: "text/plain", size: 1.5 },
            "junk",
          ],
        }),
      ),
    );
    const m = await adapterWith(f).getMessage(own, creds, MSG_ID);
    expect(m.attachments).toEqual([
      { attachmentId: "AAMkAttach1=", filename: ".._.._etc_passwd", mimeType: "application/pdf", sizeBytes: 1234, isInline: false },
      { attachmentId: "AAMkAttach2=", filename: "logo .png", mimeType: "application/octet-stream", sizeBytes: 0, isInline: true },
      { attachmentId: "AAMkAttach3=", filename: "attachment", mimeType: "text/plain", sizeBytes: 0, isInline: false },
    ]);
    expect(m.hasAttachment).toBe(true);
    expect(JSON.stringify(m)).not.toContain(SECRET);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["body not an object", { body: "x" }],
    ["body content not a string", { body: { contentType: "text", content: 5 } }],
    ["attachments not an array", { attachments: {} }],
    ["recipients not an array", { ccRecipients: "x" }],
    ["no date", { receivedDateTime: undefined, sentDateTime: undefined }],
  ])("fails on a response with %s", async (_name, over) => {
    const f = fakeFetch(() => json(fullMessage(over)));
    await expect(codeOf(adapterWith(f).getMessage(own, creds, MSG_ID))).resolves.toBe("provider_error");
  });

  it("fails on a non-object response", async () => {
    for (const body of [[], "x", null, 7]) {
      const f = fakeFetch(() => json(body));
      await expect(codeOf(adapterWith(f).getMessage(own, creds, MSG_ID))).resolves.toBe("provider_error");
    }
  });
});

// ---------------------------------------------------------------------------
// HTML to text
// ---------------------------------------------------------------------------

describe("htmlToText", () => {
  it("drops scripts, styles, heads and comments and keeps text", () => {
    const html =
      "<html><head><title>T</title><style>p{color:red}</style></head><body><!-- hidden --><script>alert('x')</script>" +
      "<SCRIPT type='x'>bad()</SCRIPT>Visible <a href=\"javascript:alert(1)\" title=\"a > b\">link</a></body></html>";
    expect(htmlToText(html)).toBe("Visible link");
  });

  it("turns block elements into line breaks and collapses whitespace", () => {
    expect(htmlToText("<div>a</div><div>b<br>c</div><ul><li>1</li><li>2</li></ul><table><tr><td>x</td><td>y</td></tr></table>")).toBe(
      "a\n\nb\nc\n\n1\n\n2\n\nx y",
    );
    expect(htmlToText("<p>a</p><p></p><p></p><p></p><p>b</p>")).toBe("a\n\nb");
  });

  it("decodes a safe set of entities once and keeps others literal", () => {
    expect(htmlToText("&lt;b&gt; &amp;amp; &quot;q&quot; &#65;&#x42; &unknown; &#0; &#xD800; &#1114112; &nbsp;|")).toBe(
      '<b> &amp; "q" AB &unknown; \uFFFD \uFFFD |',
    );
  });

  it("treats a stray '<' as text and drops an unterminated tag", () => {
    expect(htmlToText("1 < 2 and 3 <4")).toBe("1 < 2 and 3 <4");
    expect(htmlToText("keep<p class=\"x")).toBe("keep");
  });

  it("is linear on hostile input", () => {
    const inputs = [
      "<".repeat(MAX_BODY_CHARS),
      "<a ".repeat(MAX_BODY_CHARS / 3),
      "<p x='".repeat(MAX_BODY_CHARS / 6),
      "<!".repeat(MAX_BODY_CHARS / 2),
      "<script>".repeat(MAX_BODY_CHARS / 8),
      "&".repeat(MAX_BODY_CHARS),
      "&#x".repeat(MAX_BODY_CHARS / 3),
      "<p>".repeat(MAX_BODY_CHARS / 3),
      "a=\"<b>".repeat(MAX_BODY_CHARS / 6),
    ];
    const started = performance.now();
    for (const input of inputs) expect(htmlToText(input).length).toBeLessThanOrEqual(input.length);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

// ---------------------------------------------------------------------------
// Size limits
// ---------------------------------------------------------------------------

describe("size limits", () => {
  it("accepts a body of exactly the cap in either format", async () => {
    const html = "a".repeat(MAX_BODY_CHARS);
    const fHtml = fakeFetch(() => json(fullMessage({ body: { contentType: "html", content: html } })));
    const m = await adapterWith(fHtml).getMessage(own, creds, MSG_ID);
    expect(m.bodyHtml).toHaveLength(MAX_BODY_CHARS);
    expect(m.bodyText).toHaveLength(MAX_BODY_CHARS);
    const fText = fakeFetch(() => json(fullMessage({ body: { contentType: "text", content: html } })));
    expect((await adapterWith(fText).getMessage(own, creds, MSG_ID)).bodyText).toHaveLength(MAX_BODY_CHARS);
  });

  it("rejects, never truncates, a body over the cap in either format", async () => {
    for (const contentType of ["html", "text"]) {
      const f = fakeFetch(() => json(fullMessage({ body: { contentType, content: "a".repeat(MAX_BODY_CHARS + 1) } })));
      await expect(codeOf(adapterWith(f).getMessage(own, creds, MSG_ID))).resolves.toBe("too_large");
    }
  });

  it("rejects a provider response over 4 MiB without reading it all", async () => {
    expect(MAX_PROVIDER_JSON_BYTES).toBe(4 * 1024 * 1024);
    let cancelled = false;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const f = fakeFetch(() => new Response(body, { status: 200 }));
    await expect(codeOf(adapterWith(f).search(own, creds, base))).resolves.toBe("too_large");
    expect(cancelled).toBe(true);
  });

  it("rejects a declared Content-Length over 4 MiB", async () => {
    const f = fakeFetch(() => new Response("{}", { status: 200, headers: { "content-length": String(MAX_PROVIDER_JSON_BYTES + 1) } }));
    await expect(codeOf(adapterWith(f).getMessage(own, creds, MSG_ID))).resolves.toBe("too_large");
  });
});

// ---------------------------------------------------------------------------
// Credentials and errors
// ---------------------------------------------------------------------------

describe("credentials and errors", () => {
  it.each([[undefined], [""]])("treats missing credentials (%j) as auth_expired without a request", async (accessToken) => {
    const f = fakeFetch(() => json({ value: [] }));
    const a = adapterWith(f);
    await expect(codeOf(a.search(own, { accessToken }, base))).resolves.toBe("auth_expired");
    await expect(codeOf(a.getMessage(own, { accessToken }, MSG_ID))).resolves.toBe("auth_expired");
    await expect(codeOf(a.search(own, {}, base))).resolves.toBe("auth_expired");
    expect(f).not.toHaveBeenCalled();
  });

  it("maps 401 to auth_expired", async () => {
    const f = fakeFetch(() => new Response("{}", { status: 401 }));
    await expect(codeOf(adapterWith(f).search(own, creds, base))).resolves.toBe("auth_expired");
    await expect(codeOf(adapterWith(f).getMessage(own, creds, MSG_ID))).resolves.toBe("auth_expired");
  });

  it("maps 403 on a shared mailbox, and an own mailbox, exactly as the shared contract does", async () => {
    const expected = errorFromStatus(403).code;
    const f = fakeFetch(() => new Response(JSON.stringify({ error: { code: "ErrorAccessDenied", message: SECRET } }), { status: 403 }));
    const a = adapterWith(f);
    await expect(codeOf(a.search(shared, creds, base))).resolves.toBe(expected);
    await expect(codeOf(a.getMessage(shared, creds, MSG_ID))).resolves.toBe(expected);
    await expect(codeOf(a.search(own, creds, base))).resolves.toBe(expected);
    expect(urlOf(f, 0).pathname.startsWith("/v1.0/users/")).toBe(true);
  });

  it.each([404, 410, 429, 500, 503])("maps HTTP %i like the shared contract and hides the body", async (status) => {
    const f = fakeFetch(() => new Response(JSON.stringify({ error: { message: SECRET } }), { status }));
    let thrown: unknown;
    try {
      await adapterWith(f).getMessage(own, creds, MSG_ID);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AdapterError);
    const err = thrown as AdapterError;
    expect(err.code).toBe(errorFromStatus(status).code);
    expect(err.message).not.toContain(SECRET);
    expect(err.message).not.toContain(TOKEN);
    expect(err.cause).toBeUndefined();
  });

  it("does not follow redirects", async () => {
    const f = fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://attacker.example/x" } }));
    await expect(codeOf(adapterWith(f).search(own, creds, base))).resolves.toBe("provider_error");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("sanitizes network failures and logs nothing", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const f = vi.fn<FetchFn>(async () => {
      throw new TypeError(`connect failed with Bearer ${TOKEN} for ${own.address}`);
    });
    let thrown: unknown;
    try {
      await adapterWith(f).search(own, creds, base);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AdapterError);
    expect((thrown as AdapterError).code).toBe("provider_error");
    expect((thrown as AdapterError).message).not.toContain(TOKEN);
    expect((thrown as AdapterError).message).not.toContain(own.address);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("logs nothing on success", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const f = fakeFetch(() => json({ value: [item(MSG_ID)] }), () => json(fullMessage()));
    await adapterWith(f).search(own, creds, base);
    await adapterWith(f).getMessage(own, creds, MSG_ID);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("leaves attachment download and write operations unimplemented", async () => {
    const a = new M365Adapter();
    await expect(a.getAttachment(own, creds, MSG_ID, "AAMkAttach1=")).rejects.toMatchObject({ name: "NotImplementedError" });
    await expect(a.createDraft(own, creds, { to: [], subject: "x" })).rejects.toMatchObject({ name: "NotImplementedError" });
    await expect(a.sendDraft(own, creds, "d")).rejects.toMatchObject({ name: "NotImplementedError" });
  });
});
