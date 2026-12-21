/**
 * MCP-level tests for `get_attachment`: an in-memory client talks to the server built by
 * `createMailbridgeServer`. Adapters, credentials, storage and the clock are synthetic; nothing touches
 * a network, a mailbox or a bucket.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError } from "../src/adapters/errors.js";
import { GmailAdapter } from "../src/adapters/gmail.js";
import { ImapAdapter } from "../src/adapters/imap.js";
import { M365Adapter } from "../src/adapters/m365.js";
import type { FetchFn } from "../src/adapters/read.js";
import type { Account, AdapterCredentials, AttachmentContent, MailAdapter, Provider } from "../src/adapters/types.js";
import { OcrError, resolveOcrLimits, type OcrService } from "../src/attachments/ocr.js";
import type { AttachmentStorage } from "../src/attachments/storage.js";
import type { AttachmentToolOptions } from "../src/tools/attachment.js";
import { type ToolContext } from "../src/tools/index.js";
import { createMailbridgeServer } from "../src/tools/server.js";

// All data below is synthetic.
const USER = "user-1";
const TOKEN = "synthetic-token-123";
const SECRET = "SYNTHETIC-SECRET-CONTENT";
const MESSAGE = "acct1:msg1";
const ATT = "att-1";

type Json = Record<string, unknown>;
type AuditRow = Parameters<ToolContext["audit"]>[0];
type GetAttachmentFn = MailAdapter["getAttachment"];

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

function content(bytes: string | Uint8Array, meta: Partial<AttachmentContent["meta"]> = {}): AttachmentContent {
  const buf = Buffer.from(bytes);
  return {
    meta: { attachmentId: ATT, filename: "notes.txt", mimeType: "text/plain", sizeBytes: buf.length, isInline: false, ...meta },
    bytes: buf,
  };
}

function adapterOf(provider: Provider, getAttachment?: GetAttachmentFn): MailAdapter {
  const unused = async (): Promise<never> => {
    throw new Error("unused in these tests");
  };
  return {
    provider,
    search: unused,
    getMessage: unused,
    getAttachment: getAttachment ?? vi.fn<GetAttachmentFn>(unused),
    createDraft: unused,
    getDraft: unused,
    sendDraft: unused,
    health: unused,
  };
}

interface FakeStorage extends AttachmentStorage {
  puts: { key: string; bytes: Uint8Array; signal: AbortSignal | undefined }[];
  presigned: { key: string; ttl: number }[];
  removed: string[];
}

function fakeStorage(over: Partial<AttachmentStorage> = {}): FakeStorage {
  const storage: FakeStorage = {
    puts: [],
    presigned: [],
    removed: [],
    async put(key, bytes, signal) {
      storage.puts.push({ key, bytes: Uint8Array.from(bytes), signal });
    },
    async presignGet(key, ttl) {
      storage.presigned.push({ key, ttl });
      return `https://storage.example.test/${key}?X-Amz-Signature=SYNTHETIC`;
    },
    async remove(key) {
      storage.removed.push(key);
    },
    ...over,
  };
  return storage;
}

interface HarnessOptions {
  accounts?: Account[];
  getAttachment?: GetAttachmentFn;
  adapters?: Partial<Record<Provider, MailAdapter>>;
  credentialsFor?: ToolContext["credentialsFor"];
  getAccount?: ToolContext["getAccount"];
  audit?: ToolContext["audit"];
  deadlineMs?: number;
  attachments?: AttachmentToolOptions;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

async function harness(options: HarnessOptions = {}) {
  const accounts = options.accounts ?? [account("acct1")];
  const auditRows: AuditRow[] = [];
  const ctx: ToolContext = {
    userId: USER,
    listAccounts: async () => [...accounts],
    getAccount: options.getAccount ?? (async (id) => accounts.find((a) => a.accountId === id) ?? null),
    credentialsFor: options.credentialsFor ?? (async (): Promise<AdapterCredentials> => ({ accessToken: TOKEN })),
    audit:
      options.audit ??
      (async (entry) => {
        auditRows.push(entry);
      }),
  };
  const getAttachment = options.getAttachment ?? vi.fn<GetAttachmentFn>(async () => content("hello"));
  const adapters: Record<Provider, MailAdapter> = {
    gmail: adapterOf("gmail", getAttachment),
    m365: adapterOf("m365", getAttachment),
    imap: new ImapAdapter(),
    ...options.adapters,
  };
  const server = createMailbridgeServer(ctx, {
    adapterFor: (p) => adapters[p],
    deadlineMs: options.deadlineMs,
    attachments: options.attachments,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  async function call(args: Json, signal?: AbortSignal) {
    try {
      const result = await client.callTool({ name: "get_attachment", arguments: args }, undefined, signal ? { signal } : undefined);
      const items = Array.isArray(result.content) ? result.content : [];
      const first: unknown = items[0];
      const text = typeof first === "object" && first !== null && "text" in first && typeof first.text === "string" ? first.text : "";
      let data: Json = {};
      try {
        data = JSON.parse(text) as Json;
      } catch {
        // Non-JSON text: protocol-level validation message.
      }
      return { isError: result.isError === true, text, data };
    } catch (err) {
      return { isError: true, text: err instanceof Error ? err.message : "", data: {} as Json };
    }
  }

  const audit = (): string[] => auditRows.map((r) => `${r.accountId ?? "-"}:${r.tool}:${r.result}`);
  return { call, client, auditRows, audit, getAttachment };
}

const base = (over: Json = {}): Json => ({ message_id: MESSAGE, attachment_id: ATT, ...over });

// ---------------------------------------------------------------------------

describe("registration and the server factory", () => {
  it("is built by createMailbridgeServer, which keeps all six tools and creates nothing at import time", async () => {
    const { client } = await harness();
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["create_draft", "get_attachment", "get_message", "list_accounts", "search_messages", "send_draft"].sort(),
    );
  });

  it("declares read-only without a storage and not read-only with link mode enabled", async () => {
    const plain = await harness();
    const plainTool = (await plain.client.listTools()).tools.find((t) => t.name === "get_attachment");
    expect(plainTool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(plainTool?.description).toContain("not enabled");
    expect(plainTool?.description).toContain("untrusted");

    const linked = await harness({ attachments: { link: { storage: fakeStorage() } } });
    const linkedTool = (await linked.client.listTools()).tools.find((t) => t.name === "get_attachment");
    expect(linkedTool?.annotations?.readOnlyHint).toBe(false);
    expect(linkedTool?.description).toContain("300 seconds");
  });

  it("validates link configuration when the server is created", () => {
    const ctx: ToolContext = {
      userId: USER,
      listAccounts: async () => [],
      getAccount: async () => null,
      credentialsFor: async () => ({}),
      audit: async () => undefined,
    };
    const adapterFor = (): MailAdapter => adapterOf("gmail");
    for (const ttlSeconds of [901, 0, 1.5]) {
      expect(() => createMailbridgeServer(ctx, { adapterFor, attachments: { link: { storage: fakeStorage(), ttlSeconds } } })).toThrow();
    }
  });

  it("rejects invalid arguments before anything runs", async () => {
    const h = await harness();
    for (const args of [
      {},
      { message_id: MESSAGE },
      { attachment_id: ATT },
      base({ mode: "pdf" }),
      base({ max_bytes: 0 }),
      base({ max_bytes: 2_000_001 }),
      base({ max_bytes: 1.5 }),
      base({ max_bytes: "10" }),
      base({ message_id: "" }),
      base({ attachment_id: "x".repeat(2049) }),
      base({ message_id: "a:".padEnd(2050, "x") }),
    ]) {
      expect((await h.call(args)).isError).toBe(true);
    }
    expect(h.getAttachment).not.toHaveBeenCalled();
    expect(h.audit()).toEqual([]);
  });
});

describe("text mode", () => {
  it("returns allow-listed UTF-8 text, labelled untrusted, and nothing else", async () => {
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => content("héllo\nworld")) });
    const r = await h.call(base());
    expect(r.isError).toBe(false);
    expect(r.data).toEqual({
      message_id: MESSAGE,
      account_id: "acct1",
      attachment_id: ATT,
      filename: "notes.txt",
      mime_type: "text/plain",
      size_bytes: 12,
      is_inline: false,
      mode: "text",
      untrusted: true,
      notice: expect.stringContaining("untrusted"),
      text: "héllo\nworld",
      text_bytes: 12,
      truncated: false,
    });
    expect(h.audit()).toEqual(["acct1:get_attachment:ok:text"]);
  });

  it("defaults to text mode and max_bytes 200000 and asks the adapter for up to the 2,000,000 byte hard cap", async () => {
    const h = await harness();
    await h.call(base());
    const [, , providerId, attachmentId, options] = vi.mocked(h.getAttachment).mock.calls[0] as Parameters<GetAttachmentFn>;
    expect(providerId).toBe("msg1");
    expect(attachmentId).toBe(ATT);
    expect(options?.maxBytes).toBe(2_000_000);
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it("cuts the text to max_bytes without splitting a character and says so", async () => {
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => content("ab€cd")) });
    const r = await h.call(base({ max_bytes: 4 }));
    expect(r.data).toMatchObject({ text: "ab", text_bytes: 2, truncated: true, size_bytes: 7 });
    const exact = await h.call(base({ max_bytes: 7 }));
    expect(exact.data).toMatchObject({ text: "ab€cd", text_bytes: 7, truncated: false });
  });

  it.each([
    ["a PDF", content("%PDF-1.7", { mimeType: "application/pdf" })],
    ["an unknown type", content("x", { mimeType: "application/octet-stream" })],
    ["an image", content("x", { mimeType: "image/png" })],
    ["invalid UTF-8 labelled text", content(Uint8Array.from([0x61, 0xff, 0x62]))],
    ["UTF-16 labelled text", content(Buffer.from("hi", "utf16le"))],
    ["NUL bytes labelled text", content("a\u0000b")],
  ])("refuses %s with unsupported_content and a fixed message", async (_name, result) => {
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => result) });
    const r = await h.call(base());
    expect(r.isError).toBe(true);
    expect(r.data).toEqual({ error: "unsupported_content", message: new AdapterError("unsupported_content").message });
    expect(h.audit()).toEqual(["acct1:get_attachment:error:unsupported_content"]);
  });

  it("refuses an adapter result above the hard cap even if the adapter ignored its limit", async () => {
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => content(Buffer.alloc(2_000_001, 0x61))) });
    const r = await h.call(base());
    expect(r.data.error).toBe("too_large");
    expect(r.text).not.toContain("aaaaaaaa");
  });
});

describe("base64 mode", () => {
  it("returns the exact bytes as base64 and asks the adapter for at most max_bytes", async () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => content(bytes, { mimeType: "application/pdf", filename: "a.pdf" })) });
    const r = await h.call(base({ mode: "base64", max_bytes: 256 }));
    expect(r.isError).toBe(false);
    expect(Buffer.from(r.data.content_base64 as string, "base64").equals(Buffer.from(bytes))).toBe(true);
    expect(r.data).toMatchObject({ mode: "base64", size_bytes: 256, mime_type: "application/pdf", untrusted: true });
    expect(r.data.text).toBeUndefined();
    expect(vi.mocked(h.getAttachment).mock.calls[0]?.[4]?.maxBytes).toBe(256);
    expect(h.audit()).toEqual(["acct1:get_attachment:ok:base64"]);
  });

  it("is strict: an adapter result larger than max_bytes is too_large and nothing is returned", async () => {
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => content("0123456789")) });
    const r = await h.call(base({ mode: "base64", max_bytes: 9 }));
    expect(r.data).toEqual({ error: "too_large", message: new AdapterError("too_large").message });
    expect(r.text).not.toContain(Buffer.from("0123456789").toString("base64"));
    const exact = await h.call(base({ mode: "base64", max_bytes: 10 }));
    expect(exact.isError).toBe(false);
  });

  it("returns an empty attachment", async () => {
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => content("")) });
    const r = await h.call(base({ mode: "base64" }));
    expect(r.data).toMatchObject({ content_base64: "", size_bytes: 0 });
  });
});

describe("identity, ownership and missing ids", () => {
  it.each([
    ["no colon", "nocolon"],
    ["empty provider id", "acct1:"],
    ["empty account", ":msg1"],
    ["control character", "acct1:ms\ng1"],
  ])("answers a malformed message id (%s) with not_found and never calls an adapter", async (_name, id) => {
    const h = await harness();
    const r = await h.call(base({ message_id: id }));
    expect(r.data).toEqual({ error: "not_found", message: new AdapterError("not_found").message });
    expect(h.getAttachment).not.toHaveBeenCalled();
    expect(h.audit()).toEqual(["-:get_attachment:error:not_found"]);
  });

  it("answers an unknown account and another user's account the same way, without credentials or adapters", async () => {
    const foreign = account("acct2", "gmail", { userId: "someone-else" });
    const credentialsFor = vi.fn<ToolContext["credentialsFor"]>(async () => ({ accessToken: TOKEN }));
    const h = await harness({ accounts: [account("acct1"), foreign], credentialsFor });
    for (const id of ["unknown:msg1", "acct2:msg1"]) {
      const r = await h.call(base({ message_id: id }));
      expect(r.data).toEqual({ error: "not_found", message: new AdapterError("not_found").message });
    }
    expect(credentialsFor).not.toHaveBeenCalled();
    expect(h.getAttachment).not.toHaveBeenCalled();
  });

  it("refuses a row from the context that is not the requested account", async () => {
    const h = await harness({ getAccount: async () => account("other-account") });
    const r = await h.call(base());
    expect(r.data.error).toBe("not_found");
    expect(h.getAttachment).not.toHaveBeenCalled();
  });

  it.each(["a/b", "../x", "a b", "a%2fb", "a?b", "é", "a\nb"])("refuses attachment id %j before any adapter call", async (attachment_id) => {
    const h = await harness();
    const r = await h.call(base({ attachment_id }));
    expect(r.data).toEqual({ error: "not_found", message: new AdapterError("not_found").message });
    expect(h.getAttachment).not.toHaveBeenCalled();
    expect(h.audit()).toEqual(["acct1:get_attachment:error:not_found"]);
  });

  it("reports an attachment the message does not have as not_found", async () => {
    const h = await harness({
      getAttachment: vi.fn<GetAttachmentFn>(async () => {
        throw new AdapterError("not_found");
      }),
    });
    const r = await h.call(base());
    expect(r.data.error).toBe("not_found");
    expect(h.audit()).toEqual(["acct1:get_attachment:error:not_found"]);
  });

  it("rejects an adapter result for a different attachment and returns none of it", async () => {
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => content(SECRET, { attachmentId: "att-other" })) });
    const r = await h.call(base());
    expect(r.data).toEqual({ error: "provider_error", message: new AdapterError("provider_error").message });
    expect(r.text).not.toContain(SECRET);
  });

  it("rejects malformed adapter results", async () => {
    for (const bad of [
      { meta: null, bytes: Buffer.from("x") },
      { meta: { attachmentId: ATT }, bytes: "not bytes" },
      { meta: { attachmentId: ATT } },
      null,
    ]) {
      const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => bad as unknown as AttachmentContent) });
      expect((await h.call(base())).data.error).toBe("provider_error");
    }
  });

  it("copies only known fields and cleans untrusted metadata", async () => {
    const result = content("x", { filename: "re\u0007port\n.txt  ", mimeType: "TEXT/Plain", isInline: true });
    (result.meta as unknown as Json).secretExtra = SECRET;
    (result as unknown as Json).secretTop = SECRET;
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => result) });
    const r = await h.call(base());
    expect(r.data).toMatchObject({ filename: "re port .txt", mime_type: "text/plain", is_inline: true });
    expect(r.text).not.toContain(SECRET);
    const odd = content("x", { filename: "\u0001\u0002", mimeType: "not a mime type" });
    const h2 = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => odd) });
    expect((await h2.call(base({ mode: "base64" }))).data).toMatchObject({ filename: "attachment", mime_type: "application/octet-stream" });
  });

  it("reports an IMAP account as not_implemented", async () => {
    const h = await harness({ accounts: [account("acct1", "imap")] });
    const r = await h.call(base());
    expect(r.data.error).toBe("not_implemented");
  });
});

describe("auditing", () => {
  it("writes one entry per call with the mode or the error code, and never the id, name or content", async () => {
    const h = await harness({ getAttachment: vi.fn<GetAttachmentFn>(async () => content(SECRET, { filename: `${SECRET}.txt` })) });
    await h.call(base());
    await h.call(base({ mode: "base64" }));
    expect(h.audit()).toEqual(["acct1:get_attachment:ok:text", "acct1:get_attachment:ok:base64"]);
    expect(JSON.stringify(h.auditRows)).not.toContain(SECRET);
    expect(JSON.stringify(h.auditRows)).not.toContain(ATT);
    expect(JSON.stringify(h.auditRows)).not.toContain(TOKEN);
  });

  it.each(["text", "base64"] as const)("withholds %s content when the audit write fails", async (mode) => {
    const h = await harness({
      getAttachment: vi.fn<GetAttachmentFn>(async () => content(SECRET)),
      audit: async () => {
        throw new Error(`audit store down ${SECRET}`);
      },
    });
    const r = await h.call(base({ mode }));
    expect(r.isError).toBe(true);
    expect(r.data).toEqual({ error: "internal_error", message: "The request could not be completed." });
    expect(r.text).not.toContain(SECRET);
    expect(r.text).not.toContain(Buffer.from(SECRET).toString("base64"));
  });

  it("answers with the fixed internal error when the audit write fails on a refusal too", async () => {
    const h = await harness({
      audit: async () => {
        throw new Error("down");
      },
    });
    for (const args of [base({ message_id: "nocolon" }), base({ message_id: "nope:msg1" }), base({ attachment_id: "a/b" }), base({ mode: "link" })]) {
      expect((await h.call(args)).data.error).toBe("internal_error");
    }
  });

  it("audits provider failures as errors", async () => {
    const h = await harness({
      getAttachment: vi.fn<GetAttachmentFn>(async () => {
        throw new AdapterError("auth_expired");
      }),
    });
    const r = await h.call(base());
    expect(r.data).toEqual({ error: "auth_expired", message: new AdapterError("auth_expired").message });
    expect(h.audit()).toEqual(["acct1:get_attachment:error:auth_expired"]);
  });
});

describe("safe errors", () => {
  it("never echoes thrown text, credentials or caller input", async () => {
    const h = await harness({
      getAttachment: vi.fn<GetAttachmentFn>(async () => {
        throw new Error(`Bearer ${TOKEN} failed for ${SECRET}`);
      }),
    });
    const r = await h.call(base());
    expect(r.data).toEqual({ error: "provider_error", message: new AdapterError("provider_error").message });
    expect(r.text).not.toContain(TOKEN);
    expect(r.text).not.toContain(SECRET);
  });

  it("maps a failing credential lookup to a fixed error without its text", async () => {
    const h = await harness({
      credentialsFor: async () => {
        throw new Error(`no credentials ${SECRET}`);
      },
    });
    const r = await h.call(base());
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain(SECRET);
    expect(h.getAttachment).not.toHaveBeenCalled();
  });
});

describe("deadline and cancellation", () => {
  it("ends a slow read at the deadline: the adapter's signal is aborted and nothing is returned", async () => {
    let seen: AbortSignal | undefined;
    const h = await harness({
      deadlineMs: 30,
      getAttachment: vi.fn<GetAttachmentFn>(
        (_a, _c, _m, _att, options) =>
          new Promise<AttachmentContent>((resolve) => {
            seen = options?.signal;
            setTimeout(() => resolve(content(SECRET)), 200);
          }),
      ),
    });
    const r = await h.call(base());
    expect(r.data).toEqual({ error: "provider_error", message: new AdapterError("provider_error").message });
    expect(seen?.aborted).toBe(true);
    expect(r.text).not.toContain(SECRET);
    expect(h.audit()).toEqual(["acct1:get_attachment:error:provider_error"]);
  });

  it("starts no provider request when credentials arrive after the deadline", async () => {
    const h = await harness({
      deadlineMs: 20,
      credentialsFor: () => new Promise((resolve) => setTimeout(() => resolve({ accessToken: TOKEN }), 80)),
    });
    const r = await h.call(base());
    expect(r.data.error).toBe("provider_error");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(h.getAttachment).not.toHaveBeenCalled();
  });

  it("aborts the adapter read when the client cancels the call", async () => {
    let seen: AbortSignal | undefined;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = await harness({
      getAttachment: vi.fn<GetAttachmentFn>(
        (_a, _c, _m, _att, options) =>
          new Promise<AttachmentContent>((_resolve, reject) => {
            seen = options?.signal;
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            started();
          }),
      ),
    });
    const controller = new AbortController();
    const pending = h.call(base(), controller.signal);
    await startedPromise;
    controller.abort();
    expect((await pending).isError).toBe(true);
    await vi.waitFor(() => expect(h.audit()).toEqual(["acct1:get_attachment:error:provider_error"]));
    expect(seen?.aborted).toBe(true);
  });

  it("starts nothing for a call that was cancelled before the account lookup finished", async () => {
    const controller = new AbortController();
    const h = await harness({
      getAccount: async (id) => {
        controller.abort();
        return account(id);
      },
    });
    const r = await h.call(base(), controller.signal);
    expect(r.isError).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.getAttachment).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Link mode
// ---------------------------------------------------------------------------

describe("link mode", () => {
  const NOW = new Date("2026-12-20T12:00:00.000Z");
  const fixedRandom = (size: number): Uint8Array => new Uint8Array(size).fill(7);

  function linked(storage: FakeStorage, over: Partial<AttachmentToolOptions> = {}): AttachmentToolOptions {
    return { link: { storage }, now: () => NOW, randomBytes: fixedRandom, ...over };
  }

  it("is refused without a storage, before anything is fetched, and uploads nothing in any mode", async () => {
    const h = await harness();
    const r = await h.call(base({ mode: "link" }));
    expect(r.data).toEqual({ error: "link_unavailable", message: "Link mode is not enabled on this server. Use mode 'text' or 'base64'." });
    expect(h.getAttachment).not.toHaveBeenCalled();
    expect(h.audit()).toEqual(["acct1:get_attachment:error:link_unavailable"]);
  });

  it("uploads privately under an opaque scoped key and returns a short-lived link", async () => {
    const storage = fakeStorage();
    const h = await harness({
      attachments: linked(storage),
      getAttachment: vi.fn<GetAttachmentFn>(async () => content("hello", { filename: `${SECRET}.pdf`, mimeType: "application/pdf" })),
    });
    const r = await h.call(base({ mode: "link", max_bytes: 5 }));
    expect(r.isError).toBe(false);

    expect(storage.puts).toHaveLength(1);
    const put = storage.puts[0]!;
    expect(Buffer.from(put.bytes).toString()).toBe("hello");
    expect(put.key).toMatch(/^attachments\/[0-9a-f]{32}\/[0-9a-f]{32}\/[A-Za-z0-9_-]{43}$/);
    for (const forbidden of [SECRET, ".pdf", USER, "acct1", "msg1", ATT, "notes"]) expect(put.key).not.toContain(forbidden);
    expect(storage.presigned).toEqual([{ key: put.key, ttl: 300 }]);

    expect(r.data).toMatchObject({
      mode: "link",
      download_url: `https://storage.example.test/${put.key}?X-Amz-Signature=SYNTHETIC`,
      expires_in_seconds: 300,
      expires_at: "2026-12-20T12:05:00.000Z",
      filename: `${SECRET}.pdf`,
      size_bytes: 5,
      untrusted: true,
    });
    expect(r.data.content_base64).toBeUndefined();
    expect(r.data.text).toBeUndefined();
    expect(vi.mocked(h.getAttachment).mock.calls[0]?.[4]?.maxBytes).toBe(5);
    expect(h.audit()).toEqual(["acct1:get_attachment:ok:link"]);
    expect(JSON.stringify(h.auditRows)).not.toContain("storage.example.test");
  });

  it("uses a different random key each time with the real randomness", async () => {
    const storage = fakeStorage();
    const h = await harness({ attachments: { link: { storage } } });
    await h.call(base({ mode: "link" }));
    await h.call(base({ mode: "link" }));
    expect(storage.puts).toHaveLength(2);
    expect(storage.puts[0]?.key).not.toBe(storage.puts[1]?.key);
    expect(storage.puts[0]?.key.split("/").slice(0, 3)).toEqual(storage.puts[1]?.key.split("/").slice(0, 3));
  });

  it("scopes keys to the account", async () => {
    const storage = fakeStorage();
    const h = await harness({ accounts: [account("acct1"), account("acct9")], attachments: linked(storage) });
    await h.call(base({ mode: "link" }));
    await h.call(base({ mode: "link", message_id: "acct9:msg1" }));
    const [a, b] = storage.puts.map((p) => p.key.split("/"));
    expect(a?.[1]).toBe(b?.[1]);
    expect(a?.[2]).not.toBe(b?.[2]);
  });

  it("honours a configured lifetime and key prefix, never above 900 seconds", async () => {
    const storage = fakeStorage();
    const h = await harness({ attachments: linked(storage, { link: { storage, ttlSeconds: 900, keyPrefix: "mail/tmp/" } }) });
    const r = await h.call(base({ mode: "link" }));
    expect(storage.presigned[0]?.ttl).toBe(900);
    expect(storage.puts[0]?.key.startsWith("mail/tmp/")).toBe(true);
    expect(r.data).toMatchObject({ expires_in_seconds: 900, expires_at: "2026-12-20T12:15:00.000Z" });
  });

  it("is strict about max_bytes and uploads nothing for a larger attachment", async () => {
    const storage = fakeStorage();
    const h = await harness({ attachments: linked(storage), getAttachment: vi.fn<GetAttachmentFn>(async () => content("0123456789")) });
    const r = await h.call(base({ mode: "link", max_bytes: 9 }));
    expect(r.data.error).toBe("too_large");
    expect(storage.puts).toHaveLength(0);
    expect(storage.presigned).toHaveLength(0);
  });

  it("never uploads for text or base64", async () => {
    const storage = fakeStorage();
    const h = await harness({ attachments: linked(storage) });
    await h.call(base());
    await h.call(base({ mode: "base64" }));
    expect(storage.puts).toHaveLength(0);
    expect(storage.presigned).toHaveLength(0);
  });

  it("uploads nothing when the provider read fails", async () => {
    const storage = fakeStorage();
    const h = await harness({
      attachments: linked(storage),
      getAttachment: vi.fn<GetAttachmentFn>(async () => {
        throw new AdapterError("not_found");
      }),
    });
    expect((await h.call(base({ mode: "link" }))).data.error).toBe("not_found");
    expect(storage.puts).toHaveLength(0);
  });

  it("reports a failing upload as storage_error without the storage's text, and cleans up", async () => {
    const storage = fakeStorage({
      async put() {
        throw new Error(`bucket secret-bucket key leak ${SECRET}`);
      },
    });
    const h = await harness({ attachments: linked(storage) });
    const r = await h.call(base({ mode: "link" }));
    expect(r.data).toEqual({ error: "storage_error", message: "The attachment could not be stored for download." });
    expect(r.text).not.toContain(SECRET);
    expect(r.text).not.toContain("secret-bucket");
    expect(h.audit()).toEqual(["acct1:get_attachment:error:storage_error"]);
    expect(storage.removed).toHaveLength(1);
  });

  it("removes the object and returns no link when presigning fails", async () => {
    const storage = fakeStorage({
      async presignGet() {
        throw new Error("sign failed");
      },
    });
    const h = await harness({ attachments: linked(storage) });
    const r = await h.call(base({ mode: "link" }));
    expect(r.data.error).toBe("storage_error");
    expect(storage.puts).toHaveLength(1);
    expect(storage.removed).toEqual([storage.puts[0]?.key]);
  });

  it.each(["http://storage.example.test/x", "ftp://x/y", "not a url", "", "https://" + "a".repeat(9000)])(
    "refuses an unusable presigned URL (%#)",
    async (url) => {
      const storage = fakeStorage({ presignGet: async () => url });
      const h = await harness({ attachments: linked(storage) });
      const r = await h.call(base({ mode: "link" }));
      expect(r.data.error).toBe("storage_error");
      expect(r.text).not.toContain("storage.example.test");
    },
  );

  it("withholds the link and removes the object when the audit write fails", async () => {
    const storage = fakeStorage();
    const h = await harness({
      attachments: linked(storage),
      audit: async () => {
        throw new Error("audit down");
      },
    });
    const r = await h.call(base({ mode: "link" }));
    expect(r.data).toEqual({ error: "internal_error", message: "The request could not be completed." });
    expect(r.text).not.toContain("storage.example.test");
    expect(storage.removed).toEqual([storage.puts[0]?.key]);
  });

  it("does not need a remove function, and ignores one that fails", async () => {
    const withoutRemove = fakeStorage();
    delete (withoutRemove as { remove?: unknown }).remove;
    const h1 = await harness({
      attachments: linked(withoutRemove),
      audit: async () => {
        throw new Error("down");
      },
    });
    expect((await h1.call(base({ mode: "link" }))).data.error).toBe("internal_error");

    const failingRemove = fakeStorage({
      async put() {
        throw new Error("x");
      },
      async remove() {
        throw new Error("remove failed");
      },
    });
    const h2 = await harness({ attachments: linked(failingRemove) });
    expect((await h2.call(base({ mode: "link" }))).data.error).toBe("storage_error");
  });

  it("uploads and signs nothing when an adapter that ignored the abort resolves after the deadline", async () => {
    const storage = fakeStorage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Ignores its signal on purpose and answers only when released.
    const h = await harness({
      attachments: linked(storage),
      deadlineMs: 30,
      getAttachment: vi.fn<GetAttachmentFn>(async () => {
        await gate;
        return content("late");
      }),
    });
    const r = await h.call(base({ mode: "link" }));
    expect(r.data.error).toBe("provider_error");
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(storage.puts).toHaveLength(0);
    expect(storage.presigned).toHaveLength(0);
    expect(storage.removed).toHaveLength(0);
    expect(h.audit()).toEqual(["acct1:get_attachment:error:provider_error"]);
  });

  it("uploads nothing when the caller cancelled while an adapter that ignores abort was still reading", async () => {
    const storage = fakeStorage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = await harness({
      attachments: linked(storage),
      getAttachment: vi.fn<GetAttachmentFn>(async () => {
        started();
        await gate;
        return content("late");
      }),
    });
    const controller = new AbortController();
    const pending = h.call(base({ mode: "link" }), controller.signal);
    await startedPromise;
    controller.abort();
    expect((await pending).isError).toBe(true);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(storage.puts).toHaveLength(0);
    expect(storage.presigned).toHaveLength(0);
  });

  it.each(["deadline", "caller"] as const)(
    "signs nothing and removes the object again when an upload completes after the %s ended the request",
    async (how) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        started = resolve;
      });
      const storage = fakeStorage({
        async put(key, bytes) {
          started();
          await gate; // ignores the abort and lands late
          storage.puts.push({ key, bytes: Uint8Array.from(bytes), signal: undefined });
        },
      });
      const h = await harness({ attachments: linked(storage), deadlineMs: how === "deadline" ? 30 : 5000 });
      const controller = new AbortController();
      const pending = h.call(base({ mode: "link" }), controller.signal);
      await startedPromise;
      if (how === "caller") controller.abort();
      expect((await pending).isError).toBe(true);
      // The request's own cleanup runs before the upload has finished.
      await vi.waitFor(() => expect(storage.removed).toHaveLength(1));
      expect(storage.puts).toHaveLength(0);

      release();
      await vi.waitFor(() => expect(storage.removed).toHaveLength(2));
      expect(storage.puts).toHaveLength(1);
      expect(storage.removed[1]).toBe(storage.puts[0]?.key);
      expect(storage.removed[0]).toBe(storage.removed[1]);
      expect(storage.presigned).toHaveLength(0);
    },
  );

  it("removes an object exactly once on an ordinary failure after the upload", async () => {
    const storage = fakeStorage({
      async presignGet() {
        throw new Error("sign failed");
      },
    });
    const h = await harness({ attachments: linked(storage) });
    await h.call(base({ mode: "link" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(storage.removed).toEqual([storage.puts[0]?.key]);
  });

  it("passes the request signal to the upload so the deadline cancels it", async () => {
    let putSignal: AbortSignal | undefined;
    const storage = fakeStorage({
      put: (_key, _bytes, signal) =>
        new Promise<void>(() => {
          putSignal = signal;
        }),
    });
    const h = await harness({ attachments: linked(storage), deadlineMs: 30 });
    const r = await h.call(base({ mode: "link" }));
    expect(r.data.error).toBe("provider_error");
    expect(putSignal?.aborted).toBe(true);
    expect(storage.removed).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// End to end with the real adapters and a synthetic fetch
// ---------------------------------------------------------------------------

describe("with the real Gmail and Graph adapters", () => {
  const header = (name: string, value: string) => ({ name, value });
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  function gmailFetch(seen: string[], data: Buffer, mimeType: string, declaredSize = data.length) {
    return vi.fn<FetchFn>(async (url) => {
      seen.push(url);
      if (/\/attachments\//.test(url)) return json({ size: data.length, data: data.toString("base64url") });
      return json({
        id: "msg1",
        internalDate: "1767225600000",
        payload: {
          mimeType: "multipart/mixed",
          headers: [header("Subject", "s")],
          parts: [{ mimeType, filename: "f.bin", headers: [], body: { attachmentId: ATT, size: declaredSize } }],
        },
      });
    });
  }

  it("round trips a Gmail handle through get_message and get_attachment after rotation", async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn<FetchFn>(async (url) => {
      seen.push(url);
      if (url.endsWith("/attachments/current")) return json({ size: 5, data: "aGVsbG8" });
      return json({
        id: "msg1", internalDate: "1767225600000",
        payload: {
          mimeType: "multipart/mixed", headers: [],
          parts: [{
            partId: "0", mimeType: "text/plain", filename: "notes.txt",
            body: { attachmentId: seen.length === 1 ? "previous" : "current", size: 5 },
          }],
        },
      });
    });
    const h = await harness({ adapters: { gmail: new GmailAdapter({ fetchImpl }) } });
    const msg = await h.client.callTool({ name: "get_message", arguments: { message_id: MESSAGE } });
    expect(msg.isError).toBeFalsy();
    const text = (msg.content as { text: string }[])[0]!.text;
    expect(text).not.toContain("previous");
    const handle = JSON.parse(text).attachments[0].attachment_id;
    expect(handle).toMatch(/^mb1\./);
    const result = await h.call(base({ attachment_id: handle, mode: "base64" }));
    expect(result.isError).toBe(false);
    expect(result.data).toMatchObject({ attachment_id: handle, content_base64: "aGVsbG8=" });
    expect(result.text).not.toContain("current");
    expect(seen.map(url => url.split("/msg1")[1])).toEqual(["?format=full", "?format=full", "/attachments/current"]);
  });

  it("returns a Gmail binary attachment byte for byte as base64", async () => {
    const seen: string[] = [];
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7) & 0xff));
    const fetchImpl = gmailFetch(seen, bytes, "application/pdf");
    const h = await harness({ adapters: { gmail: new GmailAdapter({ fetchImpl }) } });
    const r = await h.call(base({ mode: "base64", max_bytes: 1000 }));
    expect(r.isError).toBe(false);
    expect(Buffer.from(r.data.content_base64 as string, "base64").equals(bytes)).toBe(true);
    expect(seen).toEqual([
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/msg1?format=full",
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/msg1/attachments/${ATT}`,
    ]);
  });

  it("refuses a Gmail attachment above max_bytes without downloading it", async () => {
    const seen: string[] = [];
    const fetchImpl = gmailFetch(seen, Buffer.alloc(10), "application/pdf", 5000);
    const h = await harness({ adapters: { gmail: new GmailAdapter({ fetchImpl }) } });
    const r = await h.call(base({ mode: "base64", max_bytes: 100 }));
    expect(r.data.error).toBe("too_large");
    expect(seen).toHaveLength(1);
  });

  it("returns a Gmail text attachment as text", async () => {
    const fetchImpl = gmailFetch([], Buffer.from("col1,col2\n1,2\n"), "text/csv");
    const h = await harness({ adapters: { gmail: new GmailAdapter({ fetchImpl }) } });
    const r = await h.call(base());
    expect(r.data).toMatchObject({ mime_type: "text/csv", text: "col1,col2\n1,2\n", truncated: false });
  });

  it("stops the second Gmail request from ever being sent when the call is cancelled during the first", async () => {
    const seen: string[] = [];
    let aborted = false;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetchImpl = vi.fn<FetchFn>(
      (url, init) =>
        new Promise<Response>((_resolve, reject) => {
          seen.push(url);
          init.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
          started();
        }),
    );
    const h = await harness({ adapters: { gmail: new GmailAdapter({ fetchImpl }) } });
    const controller = new AbortController();
    const pending = h.call(base(), controller.signal);
    await startedPromise;
    controller.abort();
    expect((await pending).isError).toBe(true);
    await vi.waitFor(() => expect(h.audit()).toEqual(["acct1:get_attachment:error:provider_error"]));
    expect(aborted).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("reads a shared-mailbox attachment through Graph /users/{address}", async () => {
    const seen: string[] = [];
    const graphId = "AAMkAttach_1=";
    const fetchImpl = vi.fn<FetchFn>(async (url) => {
      seen.push(url);
      return json({
        "@odata.type": "#microsoft.graph.fileAttachment",
        id: graphId,
        name: "terms.txt",
        contentType: "text/plain",
        size: 5,
        isInline: false,
        contentBytes: Buffer.from("hello").toString("base64"),
      });
    });
    const shared = account("sh1", "m365", { mailboxType: "shared", address: "team@example.com" });
    const h = await harness({ accounts: [shared], adapters: { m365: new M365Adapter({ fetchImpl }) } });
    const r = await h.call({ message_id: "sh1:AAMkMsg_1=", attachment_id: graphId });
    expect(r.data).toMatchObject({ text: "hello", account_id: "sh1", filename: "terms.txt" });
    expect(seen).toEqual([`https://graph.microsoft.com/v1.0/users/team%40example.com/messages/AAMkMsg_1%3D/attachments/AAMkAttach_1%3D`]);
  });

  it("refuses a Graph item attachment as unsupported_content", async () => {
    const fetchImpl = vi.fn<FetchFn>(async () =>
      json({ "@odata.type": "#microsoft.graph.itemAttachment", id: "AAMkAttach_1=", name: "mail", contentType: "message/rfc822", size: 10 }),
    );
    const h = await harness({ accounts: [account("m1", "m365")], adapters: { m365: new M365Adapter({ fetchImpl }) } });
    const r = await h.call({ message_id: "m1:AAMkMsg_1=", attachment_id: "AAMkAttach_1=" });
    expect(r.data).toEqual({ error: "unsupported_content", message: new AdapterError("unsupported_content").message });
  });
});

describe("explicit offline OCR", () => {
  const request = base({ mode: "ocr", max_bytes: 2 });
  function service() {
    return {
      limits: resolveOcrLimits({ maxInputBytes: 10 }),
      status: vi.fn(async () => ({ ready: true, missing: [] as string[] })),
      recognize: vi.fn<OcrService["recognize"]>(async () => ({
        text: "hi", textBytes: 2, pagesProcessed: 1, pagesTotal: 2, truncated: true, languages: ["eng"], format: "pdf",
      })),
    };
  }
  it("checks availability before fetch and ownership before readiness", async () => {
    const off = await harness();
    expect((await off.call(request)).data.error).toBe("not_implemented");
    expect(off.getAttachment).not.toHaveBeenCalled();
    const ocr = service();
    ocr.status.mockResolvedValue({ ready: false, missing: ["tesseract"] });
    const h = await harness({ attachments: { ocr } });
    expect((await h.call({ ...request, message_id: "other:m" })).data.error).toBe("not_found");
    expect(ocr.status).not.toHaveBeenCalled();
    expect((await h.call(request)).data.error).toBe("provider_error");
    expect(h.getAttachment).not.toHaveBeenCalled();
    expect(h.audit()).toContain("acct1:get_attachment:error:provider_error");
  });
  it("fetches whole bytes independently of output, never uploads or caches, and audits each result", async () => {
    const ocr = service();
    const storage = fakeStorage();
    const h = await harness({ attachments: { ocr, link: { storage } } });
    for (let n = 0; n < 2; n++) {
      const r = await h.call(request);
      expect(r.data).toMatchObject({ text: "hi", text_bytes: 2, untrusted: true, notice: expect.any(String),
        pages_processed: 1, pages_total: 2, truncated: true });
      expect(r.data.download_url).toBeUndefined();
    }
    expect(storage.puts).toEqual([]);
    expect(h.getAttachment).toHaveBeenCalledWith(expect.anything(), expect.anything(), "msg1", ATT,
      expect.objectContaining({ maxBytes: 10 }));
    expect(ocr.recognize).toHaveBeenCalledTimes(2);
    expect(ocr.recognize).toHaveBeenCalledWith(expect.objectContaining({ bytes: Buffer.from("hello"), maxTextBytes: 2 }));
    expect(h.audit()).toEqual(Array(2).fill("acct1:get_attachment:ok:ocr"));
    ocr.recognize.mockRejectedValue(new OcrError("ocr_busy"));
    expect((await h.call(request)).data.error).toBe("rate_limited");
    expect(h.audit().at(-1)).toBe("acct1:get_attachment:error:rate_limited");
  });
  it("withholds text on audit failure and rejects oversized and incomplete reads before recognition", async () => {
    const ocr = service();
    const h = await harness({ attachments: { ocr }, audit: async () => { throw new Error(); } });
    expect((await h.call(request)).data).toEqual({ error: "internal_error", message: "The request could not be completed." });
    for (const file of [content("12345678901"), content("short", { sizeBytes: 6 })]) {
      const bad = await harness({ attachments: { ocr }, getAttachment: async () => file });
      expect((await bad.call(request)).isError).toBe(true);
    }
    expect(ocr.recognize).toHaveBeenCalledOnce();
  });
  it.each(["caller", "deadline"])("waits for cleanup on %s cancellation", async how => {
    const ocr = service();
    const controller = new AbortController();
    const events: string[] = [];
    ocr.recognize.mockImplementation(async ({ signal }) => {
      await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true }));
      await new Promise(resolve => setTimeout(resolve, 5));
      events.push("cleanup");
      throw new OcrError("ocr_aborted");
    });
    const h = await harness({ attachments: { ocr: { ...ocr, limits: { ...ocr.limits, deadlineMs: 150 } } },
      audit: async e => { events.push(e.result); } });
    const pending = h.call(request, controller.signal);
    await vi.waitFor(() => expect(ocr.recognize).toHaveBeenCalled());
    if (how === "caller") controller.abort();
    await pending;
    await vi.waitFor(() => expect(events).toEqual(["cleanup", "error:provider_error"]));
  });
});
