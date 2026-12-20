/**
 * Integration tests for the P0 read path: a real in-memory MCP client and server, the real tool layer
 * and the REAL Gmail and Microsoft Graph adapters. Only the network is replaced, by one synthetic
 * `fetch` that plays both providers. Everything is synthetic: no network, no credentials, no mailbox.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GmailAdapter } from "../src/adapters/gmail.js";
import { ImapAdapter } from "../src/adapters/imap.js";
import { M365Adapter } from "../src/adapters/m365.js";
import { GMAIL_CONCURRENCY, type FetchFn } from "../src/adapters/read.js";
import type { Account, AdapterCredentials, MailAdapter, Provider } from "../src/adapters/types.js";
import { registerTools, type ToolContext } from "../src/tools/index.js";

const USER = "user-1";
const TOKEN = "synthetic-access-token-123";
const SECRET = "SYNTHETIC-SECRET-BODY";

type Json = Record<string, unknown>;

function account(accountId: string, provider: Provider, over: Partial<Account> = {}): Account {
  return {
    accountId,
    userId: USER,
    provider,
    address: `${accountId}@example.com`,
    label: accountId,
    mailboxType: "own",
    sendPolicy: "draft_only",
    isDefault: false,
    status: "ok",
    ...over,
  };
}

const GMAIL = account("g1", "gmail", { isDefault: true });
const GRAPH = account("m1", "m365");

// ---------------------------------------------------------------------------
// Synthetic providers
// ---------------------------------------------------------------------------

interface Req {
  url: URL;
  signal: AbortSignal | null | undefined;
  authorization: string;
}

type Handler = (req: Req) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** One fake network for both providers. Records every request, with the signal fetch was given. */
function network(handler: Handler) {
  const requests: Req[] = [];
  const fetchImpl = vi.fn<FetchFn>(async (url, init) => {
    const headers = init.headers as Record<string, string>;
    const req: Req = { url: new URL(url), signal: init.signal, authorization: headers.Authorization ?? "" };
    requests.push(req);
    return handler(req);
  });
  return { fetchImpl, requests };
}

/** A request that never answers but fails when the caller aborts it, like a real fetch. */
function hang(req: Req): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    req.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

const isGmail = (req: Req): boolean => req.url.origin === "https://gmail.googleapis.com";
const isGraph = (req: Req): boolean => req.url.origin === "https://graph.microsoft.com";
const lastSegment = (req: Req): string => decodeURIComponent(req.url.pathname.split("/").pop() ?? "");
/** A Gmail list request has no message id after `/messages`. */
const isGmailList = (req: Req): boolean => isGmail(req) && req.url.pathname.endsWith("/messages");
const isGraphList = (req: Req): boolean => isGraph(req) && req.url.pathname.endsWith("/messages");

const header = (name: string, value: string) => ({ name, value });
const b64 = (value: string): string => Buffer.from(value).toString("base64url");

function gmailList(ids: string[], nextPageToken?: string): Json {
  return {
    ...(ids.length > 0 ? { messages: ids.map((id) => ({ id, threadId: `t${id}` })) } : {}),
    ...(nextPageToken === undefined ? {} : { nextPageToken }),
  };
}

function gmailMeta(id: string, iso = "2026-03-05T10:00:00.000Z", subject = `Subject ${id}`): Json {
  return {
    id,
    threadId: `t${id}`,
    labelIds: ["INBOX"],
    snippet: "A snippet",
    internalDate: String(Date.parse(iso)),
    payload: {
      mimeType: "multipart/alternative",
      headers: [header("From", "Alice <alice@example.com>"), header("To", "bob@example.com"), header("Subject", subject)],
    },
  };
}

function gmailFull(id: string): Json {
  return {
    id,
    threadId: `t${id}`,
    labelIds: ["INBOX", "STARRED"],
    snippet: "A snippet",
    internalDate: String(Date.parse("2026-03-05T10:00:00.000Z")),
    payload: {
      mimeType: "multipart/mixed",
      headers: [
        header("From", "Alice <alice@example.com>"),
        header("To", "bob@example.com"),
        header("Cc", "kim@example.com"),
        header("Subject", "Quarterly report"),
      ],
      parts: [
        {
          mimeType: "text/plain",
          filename: "",
          headers: [header("Content-Type", "text/plain; charset=UTF-8")],
          body: { size: SECRET.length, data: b64(SECRET) },
        },
        {
          mimeType: "application/pdf",
          filename: "report.pdf",
          headers: [header("Content-Type", "application/pdf"), header("Content-Disposition", 'attachment; filename="report.pdf"')],
          body: { attachmentId: "ATT1", size: 1234 },
        },
      ],
    },
  };
}

function graphItem(id: string, iso = "2026-03-05T10:00:00Z", over: Json = {}): Json {
  return {
    id,
    conversationId: "AAQkConversation=",
    parentFolderId: "AAMkParentFolder=",
    from: { emailAddress: { name: "Alex Example", address: "alex@example.com" } },
    toRecipients: [{ emailAddress: { address: "me@example.com" } }],
    receivedDateTime: iso,
    sentDateTime: iso,
    subject: `Subject ${id}`,
    bodyPreview: "Preview",
    hasAttachments: false,
    isRead: false,
    ...over,
  };
}

function graphFull(id: string): Json {
  return {
    ...graphItem(id, "2026-03-05T10:00:00Z", { hasAttachments: true }),
    ccRecipients: [{ emailAddress: { address: "kim@example.com" } }],
    body: { contentType: "text", content: SECRET },
    flag: { flagStatus: "flagged" },
    attachments: [{ id: "AAMkAtt1=", name: "report.pdf", contentType: "application/pdf", size: 1234, isInline: false }],
  };
}

// ---------------------------------------------------------------------------
// MCP harness over the real adapters
// ---------------------------------------------------------------------------

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

interface HarnessOptions {
  accounts: Account[];
  deadlineMs?: number;
  credentialsFor?: ToolContext["credentialsFor"];
}

async function connect(fetchImpl: FetchFn, options: HarnessOptions) {
  const audit: Parameters<ToolContext["audit"]>[0][] = [];
  const ctx: ToolContext = {
    userId: USER,
    listAccounts: async () => [...options.accounts],
    getAccount: async (id) => options.accounts.find((a) => a.accountId === id) ?? null,
    credentialsFor: options.credentialsFor ?? (async (): Promise<AdapterCredentials> => ({ accessToken: TOKEN })),
    audit: async (entry) => {
      audit.push(entry);
    },
  };
  const adapters: Record<Provider, MailAdapter> = {
    gmail: new GmailAdapter({ fetchImpl }),
    m365: new M365Adapter({ fetchImpl }),
    imap: new ImapAdapter(),
  };
  const server = new McpServer({ name: "integration", version: "0.0.0" });
  registerTools(server, ctx, { adapterFor: (p) => adapters[p], deadlineMs: options.deadlineMs });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "integration-client", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  async function call(name: string, args: Json) {
    const result = await client.callTool({ name, arguments: args });
    const content = Array.isArray(result.content) ? result.content : [];
    const first: unknown = content[0];
    const text =
      typeof first === "object" && first !== null && "text" in first && typeof first.text === "string" ? first.text : "";
    return { isError: result.isError === true, text, data: JSON.parse(text) as Json };
  }
  return { call, audit };
}

function arr(value: unknown): Json[] {
  if (!Array.isArray(value)) throw new Error("expected an array");
  return value as Json[];
}

const ids = (messages: unknown): string[] => arr(messages).map((m) => m.message_id as string);
const settle = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

describe("pagination through the MCP server and the real adapters", () => {
  it("pages a Gmail search with next_cursor, sending the provider page token only on the second request", async () => {
    const net = network((req) => {
      if (isGmailList(req)) {
        return json(req.url.searchParams.get("pageToken") === "PAGE2" ? gmailList(["c3"]) : gmailList(["a1", "b2"], "PAGE2"));
      }
      return json(gmailMeta(lastSegment(req)));
    });
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL] });

    const first = await call("search_messages", { account_id: "g1", query: "report", limit: 2 });
    expect(first.isError).toBe(false);
    expect(ids(first.data.messages).sort()).toEqual(["g1:a1", "g1:b2"]);
    const cursor = first.data.next_cursor as string;
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor).not.toContain("PAGE2");
    expect(net.requests[0]?.url.searchParams.has("pageToken")).toBe(false);

    const second = await call("search_messages", { account_id: "g1", query: "report", limit: 2, cursor });
    expect(second.isError).toBe(false);
    expect(ids(second.data.messages)).toEqual(["g1:c3"]);
    expect(second.data.next_cursor).toBeUndefined();
    const secondList = net.requests.filter(isGmailList)[1];
    expect(secondList?.url.searchParams.get("pageToken")).toBe("PAGE2");

    // The cursor is bound to the search: other filters or limit do not continue it.
    const other = await call("search_messages", { account_id: "g1", query: "other", limit: 2, cursor });
    expect(other.isError).toBe(true);
    expect(other.data.error).toBe("not_found");
    const requestsBefore = net.requests.length;
    await call("search_messages", { account_id: "g1", query: "report", limit: 3, cursor });
    expect(net.requests.length).toBe(requestsBefore);
  });

  it("pages a Graph search in filter mode through $skiptoken", async () => {
    const net = network((req) => {
      if (req.url.searchParams.get("$skiptoken") === "TOK1") return json({ value: [graphItem("AAMk3=", "2026-03-03T10:00:00Z")] });
      return json({
        value: [graphItem("AAMk1=", "2026-03-05T10:00:00Z"), graphItem("AAMk2=", "2026-03-04T10:00:00Z")],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?%24top=2&%24skiptoken=TOK1",
      });
    });
    const { call } = await connect(net.fetchImpl, { accounts: [GRAPH] });

    const first = await call("search_messages", { account_id: "m1", unread: true, limit: 2 });
    expect(ids(first.data.messages)).toEqual(["m1:AAMk1=", "m1:AAMk2="]);
    const cursor = first.data.next_cursor as string;
    expect(cursor).not.toContain("TOK1");

    const second = await call("search_messages", { account_id: "m1", unread: true, limit: 2, cursor });
    expect(ids(second.data.messages)).toEqual(["m1:AAMk3="]);
    expect(second.data.next_cursor).toBeUndefined();
    expect(net.requests[1]?.url.searchParams.get("$skiptoken")).toBe("TOK1");
    expect(net.requests[1]?.url.searchParams.get("$filter")).toBe(net.requests[0]?.url.searchParams.get("$filter"));
  });

  it("merges both providers for account_id 'all' and gives each account its own cursor", async () => {
    const net = network((req) => {
      if (isGmailList(req)) return json(gmailList(["a1"], "PAGE2"));
      if (isGmail(req)) return json(gmailMeta(lastSegment(req), "2026-03-05T12:00:00.000Z"));
      return json({
        value: [graphItem("AAMk1=", "2026-03-05T11:00:00Z")],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?%24top=1&%24skiptoken=TOK1",
      });
    });
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });

    const res = await call("search_messages", { account_id: "all", limit: 1 });
    expect(res.isError).toBe(false);
    expect(res.data.partial).toBe(false);
    expect(ids(res.data.messages)).toEqual(["g1:a1", "m1:AAMk1="]); // newest first
    const accounts = arr(res.data.accounts);
    expect(accounts.map((a) => [a.account_id, a.status, a.count])).toEqual([
      ["g1", "ok", 1],
      ["m1", "ok", 1],
    ]);
    for (const a of accounts) expect(a.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(res.data.next_cursor).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

describe("provider failures through the MCP server", () => {
  it("reports an actual HTTP 403 as provider_error, with fixed text only", async () => {
    const net = network(() => new Response(`{"error":"${SECRET}"}`, { status: 403 }));
    const { call, audit } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });

    for (const accountId of ["g1", "m1"]) {
      const res = await call("search_messages", { account_id: accountId });
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe("provider_error");
      expect(res.text).not.toContain(SECRET);
      expect(res.text).not.toContain(TOKEN);
      const got = await call("get_message", { message_id: `${accountId}:AAMk1` });
      expect(got.data.error).toBe("provider_error");
    }
    expect(audit.map((a) => a.result)).toEqual(Array<string>(4).fill("error:provider_error"));
  });

  it("keeps the working account when the other fails: partial success with a 403 and a 401", async () => {
    const net = network((req) => {
      if (isGraph(req)) return new Response(null, { status: 403 });
      if (isGmailList(req)) return json(gmailList(["a1"]));
      return json(gmailMeta(lastSegment(req)));
    });
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });

    const res = await call("search_messages", { account_id: "all" });
    expect(res.isError).toBe(false);
    expect(res.data.partial).toBe(true);
    expect(ids(res.data.messages)).toEqual(["g1:a1"]);
    expect(arr(res.data.accounts)).toEqual([
      { account_id: "g1", status: "ok", count: 1 },
      {
        account_id: "m1",
        status: "error",
        error: "provider_error",
        message: "The mail provider returned an error or an unusable response.",
      },
    ]);

    // Every account failing with different codes is a provider_error that still lists the accounts.
    const mixed = network((req) => new Response(null, { status: isGmail(req) ? 401 : 403 }));
    const { call: callMixed } = await connect(mixed.fetchImpl, { accounts: [GMAIL, GRAPH] });
    const all = await callMixed("search_messages", { account_id: "all" });
    expect(all.isError).toBe(true);
    expect(all.data.error).toBe("provider_error");
    expect(arr(all.data.accounts).map((a) => a.error)).toEqual(["auth_expired", "provider_error"]);
  });

  it("fails a Gmail list that holds more IDs than the limit instead of cutting it", async () => {
    const net = network((req) => (isGmailList(req) ? json(gmailList(["a1", "b2", "c3"], "PAGE2")) : json(gmailMeta(lastSegment(req)))));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL] });
    const res = await call("search_messages", { account_id: "g1", limit: 2 });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("provider_error");
    expect(net.requests).toHaveLength(1); // no detail request for rows that would be cut
  });
});

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

describe("since and until through the MCP server and both providers", () => {
  // 2026-03-05T00:00:00Z .. 2026-03-06T00:00:00Z
  const DAY_START = Date.parse("2026-03-05T00:00:00Z") / 1000;

  it("sends the same inclusive UTC-day range to Gmail and Graph for a same-day date-only range", async () => {
    const net = network((req) => (isGmailList(req) ? json(gmailList([])) : json({ value: [] })));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });

    const res = await call("search_messages", { account_id: "all", since: "2026-03-05", until: "2026-03-05" });
    expect(res.isError).toBe(false);
    const gmailQ = net.requests.find(isGmailList)?.url.searchParams.get("q");
    expect(gmailQ).toBe(`after:${DAY_START - 1} before:${DAY_START + 86_400}`);
    expect(net.requests.find(isGraphList)?.url.searchParams.get("$filter")).toBe(
      "receivedDateTime ge 2026-03-05T00:00:00Z and receivedDateTime lt 2026-03-06T00:00:00Z",
    );
  });

  it("converts offsets to UTC and drops fractions of a second for both providers", async () => {
    const net = network((req) => (isGmailList(req) ? json(gmailList([])) : json({ value: [] })));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });

    // 01:30+01:00 is 00:30Z; 23:59:59.999-02:00 is 01:59:59Z the next day.
    await call("search_messages", {
      account_id: "all",
      since: "2026-03-05T01:30:00+01:00",
      until: "2026-03-05T23:59:59.999-02:00",
    });
    const since = Date.parse("2026-03-05T00:30:00Z") / 1000;
    const untilExclusive = Date.parse("2026-03-06T02:00:00Z") / 1000;
    expect(net.requests.find(isGmailList)?.url.searchParams.get("q")).toBe(`after:${since - 1} before:${untilExclusive}`);
    expect(net.requests.find(isGraphList)?.url.searchParams.get("$filter")).toBe(
      "receivedDateTime ge 2026-03-05T00:30:00Z and receivedDateTime lt 2026-03-06T02:00:00Z",
    );
  });

  it("returns exactly the messages inside the range, at the edges, from both providers", async () => {
    const edges = [
      ["early", "2026-03-04T23:59:59.999Z"],
      ["first", "2026-03-05T00:00:00.000Z"],
      ["last", "2026-03-05T23:59:59.999Z"],
      ["late", "2026-03-06T00:00:00.000Z"],
    ] as const;
    const net = network((req) => {
      if (isGmailList(req)) return json(gmailList(edges.map(([id]) => id)));
      if (isGmail(req)) return json(gmailMeta(lastSegment(req), edges.find(([id]) => id === lastSegment(req))?.[1]));
      // Graph reports whole seconds. A text search, so the adapter enforces the exact range itself.
      return json({
        value: edges.map(([id, iso]) => graphItem(`AAMk${id}=`, iso.replace(/\.\d{3}Z$/, "Z"))),
      });
    });
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });

    const res = await call("search_messages", { account_id: "all", query: "report", since: "2026-03-05", until: "2026-03-05" });
    expect(res.isError).toBe(false);
    expect(ids(res.data.messages).sort()).toEqual(["g1:first", "g1:last", "m1:AAMkfirst=", "m1:AAMklast="].sort());
  });

  it("rejects the same unusable dates for every provider before any request", async () => {
    const net = network(() => json({ value: [] }));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });
    const bad: Json[] = [
      { since: "2026-03-05T10:00" }, // no offset
      { until: "2026-02-30" },
      { since: "yesterday" },
      { since: "" },
      { since: "2026-03-06", until: "2026-03-05" },
      { since: "1969-12-31" },
    ];
    for (const dates of bad) {
      for (const account_id of ["g1", "m1", "all"]) {
        const res = await call("search_messages", { account_id, ...dates });
        expect(res.isError, JSON.stringify(dates)).toBe(true);
        expect(res.data.error, JSON.stringify(dates)).toBe("invalid_request");
      }
    }
    expect(net.requests).toHaveLength(0);
  });

  it("continues a cursor with an equivalent date range but not with a different one", async () => {
    const net = network((req) => {
      if (isGmailList(req)) return json(gmailList(["a1"], "PAGE2"));
      if (isGmail(req)) return json(gmailMeta(lastSegment(req)));
      return json({
        value: [graphItem("AAMk1=")],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?%24top=1&%24skiptoken=TOK1",
      });
    });
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });

    for (const account_id of ["g1", "m1"]) {
      const first = await call("search_messages", { account_id, limit: 1, since: "2026-03-05", until: "2026-03-05" });
      const cursor = first.data.next_cursor as string;
      expect(cursor, account_id).toBeDefined();

      const equivalent: Json[] = [
        { since: "2026-03-05T00:00:00Z", until: "2026-03-05T23:59:59Z" },
        { since: "2026-03-05T01:00:00+01:00", until: "2026-03-06T00:59:59.500+01:00" },
        { since: "2026-03-04T19:00:00-05:00", until: "2026-03-05" },
      ];
      for (const dates of equivalent) {
        const next = await call("search_messages", { account_id, limit: 1, cursor, ...dates });
        expect(next.isError, `${account_id} ${JSON.stringify(dates)}`).toBe(false);
      }

      const different: Json[] = [
        { since: "2026-03-05", until: "2026-03-06" },
        { since: "2026-03-05T00:00:01Z", until: "2026-03-05" },
        { since: "2026-03-05T00:00:00+01:00", until: "2026-03-05" },
        { since: "2026-03-05" },
      ];
      for (const dates of different) {
        const next = await call("search_messages", { account_id, limit: 1, cursor, ...dates });
        expect(next.isError, `${account_id} ${JSON.stringify(dates)}`).toBe(true);
        expect(next.data.error).toBe("not_found");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// get_message
// ---------------------------------------------------------------------------

describe("get_message through the real adapters", () => {
  it("reads a Gmail message with one format=full request and no attachment download", async () => {
    const net = network((req) => json(gmailFull(lastSegment(req))));
    const { call, audit } = await connect(net.fetchImpl, { accounts: [GMAIL] });

    const res = await call("get_message", { message_id: "g1:abc123", body_format: "both" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      message_id: "g1:abc123",
      account_id: "g1",
      subject: "Quarterly report",
      body_text: SECRET,
      has_attachment: true,
      untrusted: true,
      flags: { read: true, flagged: true },
    });
    expect(arr(res.data.attachments)).toEqual([
      expect.objectContaining({ filename: "report.pdf", mime_type: "application/pdf", size_bytes: 1234, is_inline: false }),
    ]);
    expect(net.requests).toHaveLength(1);
    expect(net.requests[0]?.url.pathname).toBe("/gmail/v1/users/me/messages/abc123");
    expect(net.requests[0]?.url.searchParams.get("format")).toBe("full");
    expect(net.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(audit).toEqual([{ accountId: "g1", tool: "get_message", result: "ok" }]);
  });

  it("reads a Graph message with attachment metadata only", async () => {
    const net = network((req) => json(graphFull(lastSegment(req))));
    const { call } = await connect(net.fetchImpl, { accounts: [GRAPH] });

    const res = await call("get_message", { message_id: "m1:AAMk1=" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      message_id: "m1:AAMk1=",
      body_text: SECRET,
      has_attachment: true,
      flags: { read: false, flagged: true },
    });
    expect(arr(res.data.attachments)).toEqual([
      expect.objectContaining({ filename: "report.pdf", mime_type: "application/pdf", size_bytes: 1234 }),
    ]);
    expect(net.requests).toHaveLength(1);
    expect(net.requests[0]?.url.pathname).toBe("/v1.0/me/messages/AAMk1%3D");
    expect(net.requests[0]?.url.searchParams.get("$expand")).toBe("attachments($select=id,name,contentType,size,isInline)");
    expect(net.requests[0]?.url.pathname).not.toContain("attachments");
  });

  it("answers an unknown message with not_found and an unreadable one with a fixed error", async () => {
    const net = network((req) => new Response(null, { status: isGmail(req) ? 404 : 401 }));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH] });
    expect((await call("get_message", { message_id: "g1:missing" })).data.error).toBe("not_found");
    expect((await call("get_message", { message_id: "m1:AAMk1=" })).data.error).toBe("auth_expired");
  });
});

// ---------------------------------------------------------------------------
// Timeout and cancellation
// ---------------------------------------------------------------------------

describe("a per-account timeout cancels the provider work", () => {
  it("aborts the active Gmail detail requests and starts no queued one", async () => {
    const many = Array.from({ length: 12 }, (_, i) => `m${i}`);
    const net = network((req) => (isGmailList(req) ? json(gmailList(many)) : hang(req)));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL], deadlineMs: 80 });

    const res = await call("search_messages", { account_id: "g1", limit: 20 });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("provider_error");

    await settle();
    const details = net.requests.filter((r) => !isGmailList(r));
    expect(details).toHaveLength(GMAIL_CONCURRENCY); // the other seven were queued and never started
    for (const detail of details) expect(detail.signal?.aborted).toBe(true);
    expect(net.requests).toHaveLength(1 + GMAIL_CONCURRENCY);
    await settle();
    expect(net.requests).toHaveLength(1 + GMAIL_CONCURRENCY);
  });

  it("aborts a hung Gmail list request and fetches no details", async () => {
    const net = network((req) => hang(req));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL], deadlineMs: 60 });
    const res = await call("search_messages", { account_id: "g1" });
    expect(res.data.error).toBe("provider_error");
    await settle();
    expect(net.requests).toHaveLength(1);
    expect(net.requests[0]?.signal?.aborted).toBe(true);
  });

  it("times out one hung account in an 'all' search and keeps the other", async () => {
    const net = network((req) => (isGraph(req) ? hang(req) : isGmailList(req) ? json(gmailList(["a1"])) : json(gmailMeta(lastSegment(req)))));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH], deadlineMs: 80 });

    const res = await call("search_messages", { account_id: "all" });
    expect(res.isError).toBe(false);
    expect(res.data.partial).toBe(true);
    expect(ids(res.data.messages)).toEqual(["g1:a1"]);
    expect(arr(res.data.accounts)[1]).toMatchObject({ account_id: "m1", status: "error", error: "provider_error" });
    await settle();
    expect(net.requests.find(isGraph)?.signal?.aborted).toBe(true);
    expect(net.requests.filter(isGmail).every((r) => r.signal?.aborted === false)).toBe(true);
  });

  it("aborts a hung Graph or Gmail get_message", async () => {
    const net = network((req) => hang(req));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL, GRAPH], deadlineMs: 60 });
    expect((await call("get_message", { message_id: "g1:abc" })).data.error).toBe("provider_error");
    expect((await call("get_message", { message_id: "m1:AAMk1=" })).data.error).toBe("provider_error");
    await settle();
    expect(net.requests).toHaveLength(2);
    for (const req of net.requests) expect(req.signal?.aborted).toBe(true);
  });

  it("makes no provider request when credentials arrive after the deadline", async () => {
    const net = network(() => json({ value: [] }));
    const { call } = await connect(net.fetchImpl, {
      accounts: [GMAIL, GRAPH],
      deadlineMs: 30,
      credentialsFor: async () => {
        await settle(80);
        return { accessToken: TOKEN };
      },
    });
    expect((await call("search_messages", { account_id: "all" })).data.error).toBe("provider_error");
    expect((await call("get_message", { message_id: "m1:AAMk1=" })).data.error).toBe("provider_error");
    await settle(120);
    expect(net.requests).toHaveLength(0);
  });

  it("does not abort work that finishes in time", async () => {
    const net = network((req) => (isGmailList(req) ? json(gmailList(["a1", "b2"])) : json(gmailMeta(lastSegment(req)))));
    const { call } = await connect(net.fetchImpl, { accounts: [GMAIL], deadlineMs: 2000 });
    const res = await call("search_messages", { account_id: "g1" });
    expect(res.isError).toBe(false);
    expect(ids(res.data.messages).sort()).toEqual(["g1:a1", "g1:b2"]);
    for (const req of net.requests) expect(req.signal?.aborted).toBe(false);
  });
});
