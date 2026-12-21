import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError, errorFromStatus } from "../src/adapters/errors.js";
import { MAX_MESSAGE_ID_CHARS, splitMessageId } from "../src/adapters/index.js";
import { MAX_BODY_CHARS } from "../src/adapters/read.js";
import {
  NotImplementedError,
  type Account,
  type AdapterCredentials,
  type MailAdapter,
  type Message,
  type MessageSummary,
  type Provider,
  type SearchQuery,
  type SearchResult,
} from "../src/adapters/types.js";
import { registerTools, type ToolContext } from "../src/tools/index.js";
import { ALL_CONCURRENCY, MAX_ALL_ACCOUNTS, clipText } from "../src/tools/read.js";

// All data below is synthetic.
const USER = "user-1";
const TOKEN = "synthetic-token-123";
const SECRET = "SYNTHETIC-SECRET-VALUE";

type Json = Record<string, unknown>;
type AuditRow = Parameters<ToolContext["audit"]>[0];

function account(accountId: string, provider: Provider = "gmail", over: Partial<Account> = {}): Account {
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

function summary(accountId: string, providerId: string, date: string, over: Partial<MessageSummary> = {}): MessageSummary {
  return {
    messageId: `${accountId}:${providerId}`,
    threadId: `thread-${providerId}`,
    accountId,
    folder: "INBOX",
    from: { name: "Alex Example", email: "alex@example.com" },
    to: [{ email: "sam@example.com" }],
    date,
    subject: `Subject ${providerId}`,
    snippet: `Snippet ${providerId}`,
    hasAttachment: false,
    untrusted: true,
    ...over,
  };
}

function fullMessage(accountId: string, providerId: string, over: Partial<Message> = {}): Message {
  return {
    ...summary(accountId, providerId, "2026-12-01T10:00:00Z"),
    cc: [{ email: "kim@example.com" }],
    bodyText: "plain body",
    bodyHtml: "<p>html body</p>",
    attachments: [{ attachmentId: "att-1", filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 12, isInline: false }],
    flags: { read: true, flagged: false },
    ...over,
  };
}

type SearchFn = MailAdapter["search"];
type GetMessageFn = MailAdapter["getMessage"];

function adapterOf(provider: Provider, search?: SearchFn, getMessage?: GetMessageFn): MailAdapter {
  const unused = async (): Promise<never> => {
    throw new Error("unused in these tests");
  };
  return {
    provider,
    search: search ?? vi.fn<SearchFn>(unused),
    getMessage: getMessage ?? vi.fn<GetMessageFn>(unused),
    getAttachment: unused,
    createDraft: unused,
    getDraft: unused,
    sendDraft: unused,
    health: unused,
  };
}

interface HarnessOptions {
  reserveRead?:ToolContext["reserveRead"];
  accounts: Account[];
  imap?: SearchFn;
  gmail?: SearchFn;
  m365?: SearchFn;
  getGmail?: GetMessageFn;
  credentialsFor?: ToolContext["credentialsFor"];
  getAccount?: ToolContext["getAccount"];
  audit?: ToolContext["audit"];
  deadlineMs?: number;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

async function harness(options: HarnessOptions) {
  const auditRows: AuditRow[] = [];
  const ctx: ToolContext = {
    reserveRead:options.reserveRead,
    userId: USER,
    listAccounts: async () => [...options.accounts],
    getAccount: options.getAccount ?? (async (id) => options.accounts.find((a) => a.accountId === id) ?? null),
    credentialsFor: options.credentialsFor ?? (async (): Promise<AdapterCredentials> => ({ accessToken: TOKEN })),
    audit:
      options.audit ??
      (async (entry) => {
        auditRows.push(entry);
      }),
  };
  const adapters: Record<Provider, MailAdapter> = {
    gmail: adapterOf("gmail", options.gmail, options.getGmail),
    m365: adapterOf("m365", options.m365),
    imap: adapterOf("imap", options.imap ?? (async () => {
      throw new NotImplementedError("imap", "search");
    })),
  };
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerTools(server, ctx, { adapterFor: (p) => adapters[p], deadlineMs: options.deadlineMs });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  async function call(name: string, args: Json) {
    try {
      const result = await client.callTool({ name, arguments: args });
      const content = Array.isArray(result.content) ? result.content : [];
      const first: unknown = content[0];
      const text =
        typeof first === "object" && first !== null && "text" in first && typeof first.text === "string" ? first.text : "";
      return { isError: result.isError === true, text, data: JSON.parse(text) as Json };
    } catch (err) {
      // Protocol-level rejection (for example argument validation).
      const text = err instanceof Error ? err.message : "";
      return { isError: true, text, data: {} as Json };
    }
  }
  return { call, auditRows, client };
}

function arr(value: unknown): Json[] {
  if (!Array.isArray(value)) throw new Error("expected an array");
  return value as Json[];
}

const ok = (messages: MessageSummary[], nextCursor?: string): SearchResult => ({ messages, nextCursor });

// ---------------------------------------------------------------------------

describe("tool registration", () => {
  it("exposes the read tools as read-only and keeps all six tools", async () => {
    const { client } = await harness({ accounts: [] });
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["create_draft", "get_attachment", "get_message", "list_accounts", "search_messages", "send_draft"].sort(),
    );
    for (const name of ["search_messages", "get_message"]) {
      expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
  });
});

describe("splitMessageId", () => {
  it("splits at the first colon and keeps later colons in the provider id", () => {
    expect(splitMessageId("acct-1:abc:def")).toEqual({ accountId: "acct-1", providerId: "abc:def" });
  });

  it.each([
    `no-colon-${SECRET}`,
    `:missing-account-${SECRET}`,
    `missing-provider-${SECRET}:`,
    `acct:bad\nid-${SECRET}`,
    `acct:${SECRET}${"x".repeat(MAX_MESSAGE_ID_CHARS)}`,
  ])("rejects a malformed id with a fixed not_found error that never echoes it", (input) => {
    let caught: unknown;
    try {
      splitMessageId(input);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AdapterError);
    expect((caught as AdapterError).code).toBe("not_found");
    expect((caught as AdapterError).message).toBe(new AdapterError("not_found").message);
    expect((caught as AdapterError).message).not.toContain(SECRET);
  });
});

describe("clipText", () => {
  it("cuts at the limit, reports truncation exactly, and never splits a surrogate pair", () => {
    expect(clipText("abc", 3)).toEqual({ text: "abc", truncated: false });
    expect(clipText("abcd", 3)).toEqual({ text: "abc", truncated: true });
    const text = "a😀b"; // the emoji is two UTF-16 units at index 1 and 2
    expect(clipText(text, 2)).toEqual({ text: "a", truncated: true });
    expect(clipText(text, 3)).toEqual({ text: "a😀", truncated: true });
  });
});

describe("search_messages: single account", () => {
  it("maps arguments, validates and maps results to explicit snake_case, and returns next_cursor", async () => {
    const gmail = vi.fn<SearchFn>(async (_a, _c, q) => {
      const row = { ...summary("a1", "m1", "2026-12-02T08:00:00Z", { hasAttachment: true }), leaked: SECRET };
      expect(q.limit).toBe(5);
      return ok([row], "cursor_abc-123");
    });
    const { call, auditRows } = await harness({ accounts: [account("a1")], gmail });
    const res = await call("search_messages", {
      account_id: "a1",
      query: "invoice",
      from: "alex@example.com",
      to: "sam@example.com",
      subject: "Hello",
      since: "2026-12-01",
      until: "2026-12-31T23:59:59Z",
      folder: "INBOX",
      has_attachment: true,
      unread: true,
      limit: 5,
      cursor: "cur_in",
    });
    expect(res.isError).toBe(false);
    expect(res.text).not.toContain(SECRET);
    expect(res.data.next_cursor).toBe("cursor_abc-123");
    expect(res.data.account_id).toBe("a1");
    expect(arr(res.data.messages)[0]).toEqual({
      message_id: "a1:m1",
      thread_id: "thread-m1",
      account_id: "a1",
      folder: "INBOX",
      from: { name: "Alex Example", email: "alex@example.com" },
      to: [{ email: "sam@example.com" }],
      date: "2026-12-02T08:00:00Z",
      subject: "Subject m1",
      snippet: "Snippet m1",
      has_attachment: true,
      untrusted: true,
    });

    const [acct, creds, query] = gmail.mock.calls[0] ?? [];
    expect(acct?.accountId).toBe("a1");
    expect(creds).toEqual({ accessToken: TOKEN });
    expect(query).toEqual<SearchQuery>({
      query: "invoice",
      from: "alex@example.com",
      to: "sam@example.com",
      subject: "Hello",
      since: "2026-12-01",
      until: "2026-12-31T23:59:59Z",
      folder: "INBOX",
      hasAttachment: true,
      unread: true,
      limit: 5,
      cursor: "cur_in",
    });
    expect(auditRows).toEqual([{ accountId: "a1", tool: "search_messages", result: "ok" }]);
  });

  it("uses the default limit, omits next_cursor when the provider has no more, and keeps provider order", async () => {
    const gmail = vi.fn<SearchFn>(async () =>
      ok([summary("a1", "old", "2026-01-01T00:00:00Z"), summary("a1", "new", "2026-12-01T00:00:00Z")]),
    );
    const { call } = await harness({ accounts: [account("a1", "gmail", { isDefault: true })], gmail });
    const res = await call("search_messages", {});
    expect(gmail.mock.calls[0]?.[2].limit).toBe(20);
    expect("next_cursor" in res.data).toBe(false);
    expect(arr(res.data.messages).map((m) => m.message_id)).toEqual(["a1:old", "a1:new"]);
  });

  it("returns not_found without a default account or for an unknown account, and never calls an adapter", async () => {
    const gmail = vi.fn<SearchFn>(async () => ok([]));
    const { call, auditRows } = await harness({ accounts: [account("a1")], gmail });
    for (const args of [{}, { account_id: `nope-${SECRET}` }]) {
      const res = await call("search_messages", args);
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe("not_found");
      expect(res.text).not.toContain(SECRET);
    }
    expect(gmail).not.toHaveBeenCalled();
    expect(auditRows.map((r) => r.result)).toEqual(["error:not_found", "error:not_found"]);
    expect(JSON.stringify(auditRows)).not.toContain(SECRET);
  });

  it("treats another user's account as not found even if the context returns it", async () => {
    const gmail = vi.fn<SearchFn>(async () => ok([]));
    const foreign = account("foreign", "gmail", { userId: "someone-else" });
    const { call } = await harness({ accounts: [foreign], gmail });
    const res = await call("search_messages", { account_id: "foreign" });
    expect(res.data.error).toBe("not_found");
    expect(gmail).not.toHaveBeenCalled();
  });

  it("maps adapter failures to fixed safe errors and audits the code", async () => {
    const cases: [unknown, string][] = [
      [new AdapterError("rate_limited"), "rate_limited"],
      [{ status: 401 }, "auth_expired"],
      [{ status: 403 }, errorFromStatus(403).code],
      [{ status: 404 }, "not_found"],
      [new Error(`Bearer ${TOKEN} leaked ${SECRET} https://gmail.googleapis.com/x?pageToken=${SECRET}`), "provider_error"],
    ];
    for (const [thrown, code] of cases) {
      const gmail = vi.fn<SearchFn>(async () => {
        throw thrown;
      });
      const { call, auditRows } = await harness({ accounts: [account("a1", "gmail", { isDefault: true })], gmail });
      const res = await call("search_messages", {});
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe(code);
      expect(res.data.message).toBe(new AdapterError(code as AdapterError["code"]).message);
      expect(res.text).not.toContain(SECRET);
      expect(res.text).not.toContain(TOKEN);
      expect(auditRows).toEqual([{ accountId: "a1", tool: "search_messages", result: `error:${code}` }]);
      await cleanups.pop()?.();
    }
  });

  it("maps failing credentials to a safe error", async () => {
    const gmail = vi.fn<SearchFn>(async () => ok([]));
    const { call } = await harness({
      accounts: [account("a1", "gmail", { isDefault: true })],
      gmail,
      credentialsFor: async () => {
        throw new Error(`decrypt failed ${SECRET}`);
      },
    });
    const res = await call("search_messages", {});
    expect(res.data.error).toBe("provider_error");
    expect(res.text).not.toContain(SECRET);
    expect(gmail).not.toHaveBeenCalled();
  });

  it("refuses unusable adapter output as provider_error", async () => {
    const bad: SearchResult[] = [
      ok([summary("a1", "1", "2026-12-01T00:00:00Z"), summary("a1", "2", "2026-12-01T00:00:00Z")]), // more than limit 1
      ok([summary("a1", "1", "2026-12-01T00:00:00Z")], "https://evil.example/next"),
      ok([summary("a1", "1", "2026-12-01T00:00:00Z")], "x".repeat(5000)),
      ok([summary("a2", "1", "2026-12-01T00:00:00Z", { messageId: "a1:1" })]), // account id mismatch
      ok([summary("a1", "1", "2026-12-01T00:00:00Z", { messageId: "a2:1" })]), // message id from another account
    ];
    for (const result of bad) {
      const { call } = await harness({
        accounts: [account("a1", "gmail", { isDefault: true })],
        gmail: async () => result,
      });
      const res = await call("search_messages", { limit: 1 });
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe("provider_error");
      await cleanups.pop()?.();
    }
  });

  it("withholds results when the audit row cannot be written", async () => {
    const { call } = await harness({
      accounts: [account("a1", "gmail", { isDefault: true })],
      gmail: async () => ok([summary("a1", "1", "2026-12-01T00:00:00Z", { subject: SECRET })]),
      audit: async () => {
        throw new Error(`db down ${SECRET}`);
      },
    });
    const res = await call("search_messages", {});
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("internal_error");
    expect(res.text).not.toContain(SECRET);
  });

  it("rejects invalid dates and ranges before any provider call", async () => {
    const gmail = vi.fn<SearchFn>(async () => ok([]));
    const { call } = await harness({ accounts: [account("a1", "gmail", { isDefault: true })], gmail });
    for (const args of [
      { since: `yesterday-${SECRET}` },
      { until: "2026-02-30" },
      { since: "2026-13-01" },
      { since: "2026-12-31", until: "2026-12-01" },
    ]) {
      const res = await call("search_messages", args);
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe("invalid_request");
      expect(res.text).not.toContain(SECRET);
    }
    expect(gmail).not.toHaveBeenCalled();
    const accepted = await call("search_messages", { since: "2026-12-01", until: "2026-12-01T12:00:00+02:00" });
    expect(accepted.isError).toBe(false);
  });

  it("rejects out-of-range arguments without echoing them", async () => {
    const { call } = await harness({ accounts: [account("a1", "gmail", { isDefault: true })], gmail: async () => ok([]) });
    for (const args of [{ limit: 0 }, { limit: 101 }, { cursor: SECRET.repeat(400) }, { query: SECRET.repeat(100) }]) {
      const res = await call("search_messages", args);
      expect(res.isError).toBe(true);
      expect(res.text).not.toContain(SECRET);
    }
  });
});

describe("search_messages: account_id all", () => {
  const dates = {
    a: "2026-12-03T10:00:00Z",
    b: "2026-12-03T12:00:00+02:00", // 10:00Z, ties with `a` on the instant
    c: "2026-12-04T00:00:00Z",
    d: "2026-12-01T00:00:00Z",
  };

  it("rejects a cursor explicitly and calls no adapter", async () => {
    const gmail = vi.fn<SearchFn>(async () => ok([]));
    const { call, auditRows } = await harness({ accounts: [account("a1"), account("a2")], gmail });
    const res = await call("search_messages", { account_id: "all", cursor: `cursor-${SECRET}` });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("invalid_request");
    expect(res.text).not.toContain(SECRET);
    expect(gmail).not.toHaveBeenCalled();
    expect(auditRows).toEqual([]);
  });

  it("applies the limit per account, merges newest first by instant, sorts accounts and has no top-level cursor", async () => {
    const gmail = vi.fn<SearchFn>(async (a) =>
      a.accountId === "g1"
        ? ok([summary("g1", "x", dates.d), summary("g1", "b", dates.b)], "g1_next")
        : ok([summary("g2", "a", dates.a), summary("g2", "c", dates.c)]),
    );
    const m365 = vi.fn<SearchFn>(async () => ok([], "m1_next"));
    const { call, auditRows } = await harness({
      accounts: [account("m1", "m365"), account("g2"), account("g1")],
      gmail,
      m365,
    });
    const res = await call("search_messages", { account_id: "all", limit: 2, query: "q" });
    expect(res.isError).toBe(false);
    expect("next_cursor" in res.data).toBe(false);
    expect(res.data.partial).toBe(false);
    expect(arr(res.data.messages).map((m) => m.message_id)).toEqual(["g2:c", "g1:b", "g2:a", "g1:x"]);
    expect(res.data.accounts).toEqual([
      { account_id: "g1", status: "ok", count: 2, next_cursor: "g1_next" },
      { account_id: "g2", status: "ok", count: 2 },
      { account_id: "m1", status: "ok", count: 0, next_cursor: "m1_next" },
    ]);
    for (const fn of [gmail, m365]) {
      for (const call of fn.mock.calls) {
        expect(call[2].limit).toBe(2);
        expect(call[2].cursor).toBeUndefined();
        expect(call[2].query).toBe("q");
      }
    }
    expect(auditRows.map((r) => `${r.accountId}:${r.result}`).sort()).toEqual(["g1:ok", "g2:ok", "m1:ok"]);
  });

  it("keeps other results when an IMAP host refuses a session", async () => {
    const { call, auditRows } = await harness({
      accounts: [account("g"), account("i", "imap")],
      gmail: async () => ok([summary("g", "ok", dates.a)]),
      imap: async () => { throw new AdapterError("rate_limited"); },
    });
    const res = await call("search_messages", { account_id: "all" });
    expect(res.data).toMatchObject({ partial: true, messages: [{ message_id: "g:ok" }],
      accounts: [{ status: "ok" }, { account_id: "i", error: "rate_limited" }] });
    expect(auditRows).toContainEqual(expect.objectContaining({ accountId: "i", result: "error:rate_limited" }));
  });

  it("returns sorted partial success with safe per-account errors", async () => {
    const gmail = vi.fn<SearchFn>(async (a) => {
      if (a.accountId === "g1") throw new Error(`Bearer ${TOKEN} ${SECRET}`);
      return ok([summary("g2", "ok", dates.a)]);
    });
    const { call, auditRows } = await harness({
      accounts: [account("g2"), account("g1"), account("i1", "imap")],
      gmail,
    });
    const res = await call("search_messages", { account_id: "all" });
    expect(res.isError).toBe(false);
    expect(res.data.partial).toBe(true);
    expect(arr(res.data.messages).map((m) => m.message_id)).toEqual(["g2:ok"]);
    expect(res.data.accounts).toEqual([
      { account_id: "g1", status: "error", error: "provider_error", message: new AdapterError("provider_error").message },
      { account_id: "g2", status: "ok", count: 1 },
      { account_id: "i1", status: "error", error: "not_implemented", message: new AdapterError("not_implemented").message },
    ]);
    expect(res.text).not.toContain(SECRET);
    expect(res.text).not.toContain(TOKEN);
    expect(JSON.stringify(auditRows)).not.toContain(SECRET);
    expect(auditRows.map((r) => `${r.accountId}:${r.result}`).sort()).toEqual([
      "g1:error:provider_error",
      "g2:ok",
      "i1:error:not_implemented",
    ]);
  });

  it("fails safely when every account fails, with a shared code when they agree", async () => {
    const same = await harness({
      accounts: [account("g1"), account("g2")],
      gmail: async () => {
        throw new AdapterError("auth_expired");
      },
    });
    const sameRes = await same.call("search_messages", { account_id: "all" });
    expect(sameRes.isError).toBe(true);
    expect(sameRes.data.error).toBe("auth_expired");
    expect(sameRes.data.message).toBe(new AdapterError("auth_expired").message);
    expect(arr(sameRes.data.accounts).map((a) => a.status)).toEqual(["error", "error"]);
    expect("messages" in sameRes.data).toBe(false);

    const mixed = await harness({
      accounts: [account("g1"), account("g2")],
      gmail: async (a) => {
        throw new Error(`boom ${SECRET}`, { cause: a.accountId === "g1" ? new AdapterError("rate_limited") : undefined });
      },
    });
    const mixedRes = await mixed.call("search_messages", { account_id: "all" });
    expect(mixedRes.isError).toBe(true);
    expect(mixedRes.data.error).toBe("provider_error");
    expect(mixedRes.text).not.toContain(SECRET);

    const differing = await harness({
      accounts: [account("g1"), account("m1", "m365")],
      gmail: async () => {
        throw new AdapterError("auth_expired");
      },
      m365: async () => {
        throw new AdapterError("rate_limited");
      },
    });
    expect((await differing.call("search_messages", { account_id: "all" })).data.error).toBe("provider_error");
  });

  it("returns not_found when the user has no accounts and ignores accounts of other users", async () => {
    const gmail = vi.fn<SearchFn>(async () => ok([]));
    const { call } = await harness({ accounts: [account("foreign", "gmail", { userId: "someone-else" })], gmail });
    const res = await call("search_messages", { account_id: "all" });
    expect(res.data.error).toBe("not_found");
    expect(gmail).not.toHaveBeenCalled();
  });

  it("reserves attempted accounts together before any credentials and excludes skipped accounts", async () => {
    const accounts = Array.from({length:12},(_,i) => account("a"+i,"gmail"));
    const reserveRead = vi.fn(async () => false);
    const credentialsFor = vi.fn(async () => ({}));
    const { call } = await harness({accounts,reserveRead,credentialsFor});
    expect((await call("search_messages",{account_id:"all"})).data.error).toBe("rate_limited");
    expect(reserveRead).toHaveBeenCalledExactlyOnceWith("search_messages",10);
    expect(credentialsFor).not.toHaveBeenCalled();
  });

  it("bounds the fan-out: at most MAX_ALL_ACCOUNTS searched, default first, the rest skipped, limited concurrency", async () => {
    let inFlight = 0;
    let peak = 0;
    const searched: string[] = [];
    const gmail = vi.fn<SearchFn>(async (a) => {
      searched.push(a.accountId);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return ok([]);
    });
    const ids = Array.from({ length: 12 }, (_v, i) => `a${String(i + 1).padStart(2, "0")}`);
    const accounts = ids.map((id) => account(id, "gmail", { isDefault: id === "a12" }));
    const { call, auditRows } = await harness({ accounts, gmail });
    const res = await call("search_messages", { account_id: "all" });
    expect(res.isError).toBe(false);
    expect(MAX_ALL_ACCOUNTS).toBe(10);
    expect(searched).toHaveLength(MAX_ALL_ACCOUNTS);
    expect(peak).toBeLessThanOrEqual(ALL_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
    expect(searched).toContain("a12");
    const entries = arr(res.data.accounts);
    expect(entries.map((e) => e.account_id)).toEqual(ids);
    expect(entries.filter((e) => e.status === "skipped").map((e) => e.account_id)).toEqual(["a10", "a11"]);
    expect(res.data.partial).toBe(true);
    expect(auditRows).toHaveLength(MAX_ALL_ACCOUNTS);
  });

  it("times out a hung account without losing the others", async () => {
    const gmail = vi.fn<SearchFn>(async (a) =>
      a.accountId === "g1" ? new Promise<SearchResult>(() => undefined) : ok([summary("g2", "ok", dates.a)]),
    );
    const { call } = await harness({ accounts: [account("g1"), account("g2")], gmail, deadlineMs: 40 });
    const res = await call("search_messages", { account_id: "all" });
    expect(res.isError).toBe(false);
    expect(res.data.partial).toBe(true);
    expect(arr(res.data.accounts)[0]).toMatchObject({ account_id: "g1", status: "error", error: "provider_error" });
    expect(arr(res.data.messages)).toHaveLength(1);
  });
});

describe("abort signal", () => {
  it("hands each search its own signal, separate from the query, and aborts only the account that timed out", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const queries: SearchQuery[] = [];
    const gmail = vi.fn<SearchFn>(async (a, _creds, q, signal) => {
      signals.set(a.accountId, signal);
      queries.push(q);
      return a.accountId === "g1" ? new Promise<SearchResult>(() => undefined) : ok([summary("g2", "ok", "2026-12-03T10:00:00Z")]);
    });
    const { call } = await harness({ accounts: [account("g1"), account("g2")], gmail, deadlineMs: 40 });
    const res = await call("search_messages", { account_id: "all" });
    expect(res.data.partial).toBe(true);
    expect(signals.get("g1")).toBeInstanceOf(AbortSignal);
    expect(signals.get("g1")?.aborted).toBe(true);
    expect(signals.get("g2")?.aborted).toBe(false);
    expect(signals.get("g1")).not.toBe(signals.get("g2"));
    for (const q of queries) expect(JSON.stringify(q)).not.toContain("signal");
  });

  it("hands get_message a signal that is aborted at the deadline", async () => {
    let seen: AbortSignal | undefined;
    const { call } = await harness({
      accounts: [account("a1")],
      getGmail: (_a, _c, _id, signal) => {
        seen = signal;
        return new Promise<Message>(() => undefined);
      },
      deadlineMs: 40,
    });
    const res = await call("get_message", { message_id: "a1:m" });
    expect(res.data.error).toBe("provider_error");
    expect(seen?.aborted).toBe(true);
  });

  it("leaves the signal alone when the read finishes in time", async () => {
    let seen: AbortSignal | undefined;
    const gmail = vi.fn<SearchFn>(async (_a, _c, _q, signal) => {
      seen = signal;
      return ok([]);
    });
    const { call } = await harness({ accounts: [account("a1")], gmail, deadlineMs: 500 });
    await call("search_messages", { account_id: "a1" });
    await settle();
    expect(seen?.aborted).toBe(false);
  });
});

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("account identity and late credentials", () => {
  it("rejects a context row whose account id is not the requested one (get_message and search)", async () => {
    const getGmail = vi.fn<GetMessageFn>(async () => fullMessage("a1", "m", { bodyText: SECRET }));
    const gmail = vi.fn<SearchFn>(async () => ok([]));
    const { call, auditRows } = await harness({
      accounts: [account("a1"), account("a2")],
      gmail,
      getGmail,
      getAccount: async () => account("a2"), // same user, but not what was asked for
    });
    const got = await call("get_message", { message_id: "a1:m" });
    expect(got.isError).toBe(true);
    expect(got.data.error).toBe("not_found");
    expect(got.text).not.toContain(SECRET);
    const found = await call("search_messages", { account_id: "a1" });
    expect(found.isError).toBe(true);
    expect(found.data.error).toBe("not_found");
    expect(getGmail).not.toHaveBeenCalled();
    expect(gmail).not.toHaveBeenCalled();
    expect(auditRows).toEqual([
      { tool: "get_message", result: "error:not_found" },
      { tool: "search_messages", result: "error:not_found" },
    ]);
  });

  it("does not start a provider request when credentials resolve after the deadline", async () => {
    for (const tool of ["get_message", "search_one", "search_all"] as const) {
      const creds = deferred<AdapterCredentials>();
      const gmail = vi.fn<SearchFn>(async () => ok([]));
      const getGmail = vi.fn<GetMessageFn>(async () => fullMessage("a1", "m", { bodyText: SECRET }));
      const { call, auditRows } = await harness({
        accounts: [account("a1", "gmail", { isDefault: true })],
        gmail,
        getGmail,
        credentialsFor: () => creds.promise,
        deadlineMs: 20,
      });
      const res =
        tool === "get_message"
          ? await call("get_message", { message_id: "a1:m" })
          : await call("search_messages", tool === "search_all" ? { account_id: "all" } : {});
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe("provider_error");
      expect(res.text).not.toContain(SECRET);

      creds.resolve({ accessToken: TOKEN }); // too late
      await settle();
      expect(gmail).not.toHaveBeenCalled();
      expect(getGmail).not.toHaveBeenCalled();
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]?.result).toBe("error:provider_error");
      await cleanups.pop()?.();
    }
  });

  it("still calls the provider when credentials resolve in time", async () => {
    const creds = deferred<AdapterCredentials>();
    const gmail = vi.fn<SearchFn>(async () => ok([]));
    const { call } = await harness({
      accounts: [account("a1", "gmail", { isDefault: true })],
      gmail,
      credentialsFor: () => creds.promise,
      deadlineMs: 500,
    });
    const pending = call("search_messages", {});
    creds.resolve({ accessToken: TOKEN });
    expect((await pending).isError).toBe(false);
    expect(gmail).toHaveBeenCalledTimes(1);
  });
});

describe("get_message", () => {
  const ID = "a1:provider:with:colons";
  const accounts = [account("a1")];

  it("returns the text body by default as explicit snake_case, with account-scoped audit", async () => {
    const getGmail = vi.fn<GetMessageFn>(async () => ({ ...fullMessage("a1", "provider:with:colons"), leaked: SECRET }));
    const { call, auditRows } = await harness({ accounts, getGmail });
    const res = await call("get_message", { message_id: ID });
    expect(res.isError).toBe(false);
    expect(res.text).not.toContain(SECRET);
    expect(getGmail.mock.calls[0]?.[2]).toBe("provider:with:colons");
    expect(res.data).toEqual({
      message_id: "a1:provider:with:colons",
      thread_id: "thread-provider:with:colons",
      account_id: "a1",
      folder: "INBOX",
      from: { name: "Alex Example", email: "alex@example.com" },
      to: [{ email: "sam@example.com" }],
      cc: [{ email: "kim@example.com" }],
      date: "2026-12-01T10:00:00Z",
      subject: "Subject provider:with:colons",
      snippet: "Snippet provider:with:colons",
      has_attachment: false,
      attachments: [{ attachment_id: "att-1", filename: "a.pdf", mime_type: "application/pdf", size_bytes: 12, is_inline: false }],
      flags: { read: true, flagged: false },
      body_format: "text",
      body_text: "plain body",
      body_text_truncated: false,
      truncated: false,
      untrusted: true,
    });
    expect(auditRows).toEqual([{ accountId: "a1", tool: "get_message", result: "ok" }]);
  });

  it("returns only the HTML body for html and both bodies for both, each bounded and flagged", async () => {
    const getGmail = vi.fn<GetMessageFn>(async () =>
      fullMessage("a1", "m", { bodyText: "t".repeat(150), bodyHtml: "h".repeat(100) }),
    );
    const { call } = await harness({ accounts, getGmail });

    const html = await call("get_message", { message_id: "a1:m", body_format: "html", max_body_chars: 100 });
    expect("body_text" in html.data).toBe(false);
    expect("body_text_truncated" in html.data).toBe(false);
    expect(html.data.body_html).toBe("h".repeat(100));
    expect(html.data.body_html_truncated).toBe(false);
    expect(html.data.truncated).toBe(false); // exactly at the limit is not truncated

    const both = await call("get_message", { message_id: "a1:m", body_format: "both", max_body_chars: 100 });
    expect(both.data.body_text).toBe("t".repeat(100));
    expect(both.data.body_html).toBe("h".repeat(100));
    expect(both.data.body_text_truncated).toBe(true);
    expect(both.data.body_html_truncated).toBe(false);
    expect(both.data.truncated).toBe(true);

    const text = await call("get_message", { message_id: "a1:m", max_body_chars: 100 });
    expect("body_html" in text.data).toBe(false);
    expect(text.data.truncated).toBe(true);
  });

  it("truncates HTML even when the text is short, and does not report truncation for a missing HTML part", async () => {
    const withHtml = await harness({
      accounts,
      getGmail: async () => fullMessage("a1", "m", { bodyText: "short", bodyHtml: "h".repeat(101) }),
    });
    const res = await withHtml.call("get_message", { message_id: "a1:m", body_format: "both", max_body_chars: 100 });
    expect(res.data.body_text_truncated).toBe(false);
    expect(res.data.body_html_truncated).toBe(true);
    expect(res.data.truncated).toBe(true);

    const noHtml = await harness({
      accounts,
      getGmail: async () => fullMessage("a1", "m", { bodyHtml: undefined }),
    });
    const none = await noHtml.call("get_message", { message_id: "a1:m", body_format: "html" });
    expect("body_html" in none.data).toBe(false);
    expect(none.data.truncated).toBe(false);
  });

  it("does not split a surrogate pair at the cut", async () => {
    const body = `${"a".repeat(99)}😀tail`;
    const { call } = await harness({ accounts, getGmail: async () => fullMessage("a1", "m", { bodyText: body }) });
    const res = await call("get_message", { message_id: "a1:m", max_body_chars: 100 });
    expect(res.data.body_text).toBe("a".repeat(99));
    expect(res.data.truncated).toBe(true);
  });

  it("keeps the hard limit: exactly 200000 passes untruncated at the maximum, more is too_large for either body", async () => {
    const exact = await harness({
      accounts,
      getGmail: async () => fullMessage("a1", "m", { bodyText: "t".repeat(MAX_BODY_CHARS), bodyHtml: undefined }),
    });
    const fine = await exact.call("get_message", { message_id: "a1:m", max_body_chars: MAX_BODY_CHARS });
    expect(fine.isError).toBe(false);
    expect((fine.data.body_text as string).length).toBe(MAX_BODY_CHARS);
    expect(fine.data.truncated).toBe(false);

    for (const over of [{ bodyText: "t".repeat(MAX_BODY_CHARS + 1) }, { bodyHtml: "h".repeat(MAX_BODY_CHARS + 1) }]) {
      const { call } = await harness({ accounts, getGmail: async () => fullMessage("a1", "m", over) });
      const res = await call("get_message", { message_id: "a1:m", body_format: "text" });
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe("too_large");
      expect("body_text" in res.data).toBe(false);
      await cleanups.pop()?.();
    }
  });

  it("answers malformed ids and unknown or foreign accounts with the same fixed not_found, without calling an adapter", async () => {
    const getGmail = vi.fn<GetMessageFn>(async () => fullMessage("a1", "m"));
    const foreign = account("foreign", "gmail", { userId: "someone-else" });
    const { call, auditRows } = await harness({ accounts: [...accounts, foreign], getGmail });
    const inputs = [
      `no-colon-${SECRET}`,
      `:x-${SECRET}`,
      `a1:`,
      `unknown-${SECRET}:m`,
      `foreign:${SECRET}`,
      `a1:bad\u0000id-${SECRET}`,
    ];
    const texts = new Set<string>();
    for (const message_id of inputs) {
      const res = await call("get_message", { message_id });
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe("not_found");
      expect(res.text).not.toContain(SECRET);
      texts.add(res.text);
    }
    expect(texts.size).toBe(1);
    expect(getGmail).not.toHaveBeenCalled();
    expect(JSON.stringify(auditRows)).not.toContain(SECRET);
    expect(auditRows.every((r) => r.result === "error:not_found")).toBe(true);
  });

  it("rejects oversized or invalid arguments without echoing them", async () => {
    const { call } = await harness({ accounts, getGmail: async () => fullMessage("a1", "m") });
    for (const args of [
      { message_id: `a1:${SECRET}${"x".repeat(MAX_MESSAGE_ID_CHARS)}` },
      { message_id: "a1:m", body_format: SECRET },
      { message_id: "a1:m", max_body_chars: 99 },
      { message_id: "a1:m", max_body_chars: MAX_BODY_CHARS + 1 },
    ]) {
      const res = await call("get_message", args);
      expect(res.isError).toBe(true);
      expect(res.text).not.toContain(SECRET);
    }
  });

  it("maps adapter errors to fixed codes, never leaking thrown text, and audits them", async () => {
    const cases: [unknown, string][] = [
      [{ status: 401 }, "auth_expired"],
      [{ status: 403 }, errorFromStatus(403).code],
      [{ status: 404 }, "not_found"],
      [new AdapterError("too_large"), "too_large"],
      [new Error(`${SECRET} Bearer ${TOKEN}`), "provider_error"],
    ];
    for (const [thrown, code] of cases) {
      const { call, auditRows } = await harness({
        accounts,
        getGmail: async () => {
          throw thrown;
        },
      });
      const res = await call("get_message", { message_id: "a1:m" });
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe(code);
      expect(res.text).not.toContain(SECRET);
      expect(res.text).not.toContain(TOKEN);
      expect(auditRows).toEqual([{ accountId: "a1", tool: "get_message", result: `error:${code}` }]);
      await cleanups.pop()?.();
    }
  });

  it("refuses a different message of the same account and returns none of its content", async () => {
    for (const returned of ["other", "m2", "M", "m:extra"]) {
      const { call, auditRows } = await harness({
        accounts,
        getGmail: async () => fullMessage("a1", returned, { bodyText: SECRET, bodyHtml: SECRET, subject: SECRET }),
      });
      const res = await call("get_message", { message_id: "a1:m", body_format: "both" });
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe("provider_error");
      expect(res.data.message).toBe(new AdapterError("provider_error").message);
      expect(res.text).not.toContain(SECRET);
      expect(auditRows).toEqual([{ accountId: "a1", tool: "get_message", result: "error:provider_error" }]);
      await cleanups.pop()?.();
    }
  });

  it("refuses a message that belongs to another account", async () => {
    const { call } = await harness({
      accounts,
      getGmail: async () => fullMessage("a2", "m", { subject: SECRET }),
    });
    const res = await call("get_message", { message_id: "a1:m" });
    expect(res.data.error).toBe("provider_error");
    expect(res.text).not.toContain(SECRET);
  });

  it("times out a hung provider call", async () => {
    const { call } = await harness({
      accounts,
      getGmail: () => new Promise<Message>(() => undefined),
      deadlineMs: 40,
    });
    const res = await call("get_message", { message_id: "a1:m" });
    expect(res.data.error).toBe("provider_error");
  });

  it("withholds the message when the audit row cannot be written", async () => {
    const { call } = await harness({
      accounts,
      getGmail: async () => fullMessage("a1", "m", { bodyText: SECRET }),
      audit: async () => {
        throw new Error("db down");
      },
    });
    const res = await call("get_message", { message_id: "a1:m" });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("internal_error");
    expect(res.text).not.toContain(SECRET);
  });
});
