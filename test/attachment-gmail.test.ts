/**
 * Contract tests for Gmail `getAttachment`. A synthetic `fetch` stands in for Gmail: no network, no
 * credentials, no real mail. Every request is recorded so the tests pin exactly what is sent.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError, type AdapterErrorCode } from "../src/adapters/errors.js";
import { GmailAdapter } from "../src/adapters/gmail.js";
import type { FetchFn } from "../src/adapters/read.js";
import type { Account, AdapterCredentials } from "../src/adapters/types.js";
import { ATTACHMENT_JSON_OVERHEAD_BYTES, attachmentJsonLimit } from "../src/attachments/limits.js";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOKEN = "synthetic-access-token-123";
const CREDS: AdapterCredentials = { accessToken: TOKEN };
const SECRET = "SYNTHETIC-SECRET-CONTENT";

function account(over: Partial<Account> = {}): Account {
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
    ...over,
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const b64url = (value: string | Uint8Array): string => Buffer.from(value).toString("base64url");

async function codeOf(promise: Promise<unknown>): Promise<AdapterErrorCode> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AdapterError) return err.code;
    throw err;
  }
  throw new Error("expected an AdapterError");
}

const header = (name: string, value: string) => ({ name, value });

function filePart(attachmentId: string, over: Record<string, unknown> = {}, size = 5): Record<string, unknown> {
  return {
    mimeType: "text/plain",
    filename: "notes.txt",
    headers: [header("Content-Disposition", 'attachment; filename="notes.txt"')],
    body: { attachmentId, size },
    ...over,
  };
}

function messageWith(parts: unknown[], over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "abc123",
    threadId: "tabc123",
    labelIds: ["INBOX"],
    internalDate: "1767225600000",
    payload: {
      mimeType: "multipart/mixed",
      headers: [header("From", "Alice <alice@example.com>"), header("Subject", "Subject")],
      parts: [{ mimeType: "text/plain", filename: "", body: { size: 2, data: b64url("hi") } }, ...parts],
    },
    ...over,
  };
}

interface Seen {
  url: string;
  init: RequestInit;
}

/** Routes the two attachment calls. Records everything in `seen`. */
function gmail(
  seen: Seen[],
  options: {
    message?: () => Response | Promise<Response>;
    attachment?: (id: string) => Response | Promise<Response>;
  } = {},
) {
  return vi.fn<FetchFn>(async (url, init) => {
    seen.push({ url, init });
    const m = /\/messages\/([^/?]+)\/attachments\/([^/?]+)$/.exec(new URL(url).pathname);
    if (m === null) return (options.message ?? (() => json(messageWith([filePart("ATT1")]))))();
    return (options.attachment ?? (() => json({ size: 5, data: b64url("hello") })))(decodeURIComponent(m[2] as string));
  });
}

function adapterOver(f: FetchFn): GmailAdapter {
  return new GmailAdapter({ fetchImpl: f });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Gmail getAttachment", () => {
  it("reads the exact message, then the attachment, with GET only and no redirects", async () => {
    const seen: Seen[] = [];
    const content = await adapterOver(gmail(seen)).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes: 1000 });

    expect(seen.map((s) => s.url)).toEqual([`${BASE}/messages/abc123?format=full`, `${BASE}/messages/abc123/attachments/ATT1`]);
    for (const { init } of seen) {
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("manual");
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
      expect(init.body).toBeUndefined();
    }
    expect(content.bytes.toString("utf8")).toBe("hello");
    expect(content.meta).toEqual({
      attachmentId: "ATT1",
      filename: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
      isInline: false,
    });
  });

  it("reports the decoded size, not the declared one, and accepts unpadded and padded base64url", async () => {
    const seen: Seen[] = [];
    const padded = `${Buffer.from("ab").toString("base64url")}=`;
    const f = gmail(seen, {
      message: () => json(messageWith([filePart("ATT1", {}, 99)])),
      attachment: () => json({ data: padded }),
    });
    const content = await adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes: 99 });
    expect(content.bytes.toString("utf8")).toBe("ab");
    expect(content.meta.sizeBytes).toBe(2);
  });

  it("handles an empty attachment", async () => {
    const f = gmail([], {
      message: () => json(messageWith([filePart("ATT1", {}, 0)])),
      attachment: () => json({ size: 0, data: "" }),
    });
    const content = await adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1");
    expect(content.bytes.length).toBe(0);
  });

  it("encodes ids in the path and never builds another host or path from them", async () => {
    const seen: Seen[] = [];
    const id = "A+B~c=d.e-f_g";
    const f = gmail(seen, { message: () => json(messageWith([filePart(id)])) });
    await adapterOver(f).getAttachment(account(), CREDS, "abc123", id);
    expect(seen[1]?.url).toBe(`${BASE}/messages/abc123/attachments/A%2BB~c%3Dd.e-f_g`);
  });

  it("selects the requested attachment among several and ignores inline bodies", async () => {
    const f = gmail([], {
      message: () => json(messageWith([filePart("ATT1", { filename: "one.txt" }), filePart("ATT2", { filename: "two.txt", mimeType: "text/csv" })])),
      attachment: (id) => json({ size: 3, data: b64url(id === "ATT2" ? "two" : "one") }),
    });
    const content = await adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT2");
    expect(content.meta.filename).toBe("two.txt");
    expect(content.meta.mimeType).toBe("text/csv");
    expect(content.bytes.toString("utf8")).toBe("two");
  });

  describe("scoped part handles", () => {
    it("keeps identical files distinct across rotation and reordering, scoped to message and account", async () => {
      const seen: Seen[] = [];
      let id = "abc123";
      let parts = [filePart("old", { partId: "1.2" }), filePart("other", { partId: "1.3" })];
      const adapter = adapterOver(gmail(seen, { message: () => json(messageWith(parts, { id })) }));
      const list = async () => (await adapter.getMessage(account(), CREDS, id)).attachments.map(a => a.attachmentId);
      const [first, second] = await list();
      expect(first).toMatch(/^mb1\.[A-Za-z0-9_-]{43}$/);
      expect(first).not.toBe(second);
      parts = [filePart("other2", { partId: "1.3" }), filePart("new", { partId: "1.2" })];
      expect(await list()).toEqual([second, first]);
      const result = await adapter.getAttachment(account(), CREDS, id, first!);
      expect(result.meta.attachmentId).toBe(first);
      expect(seen.at(-1)?.url).toBe(BASE + "/messages/abc123/attachments/new");
      seen.length = 0;
      expect(await codeOf(adapter.getAttachment(account(), CREDS, id, "new"))).toBe("not_found");
      expect(await codeOf(adapter.getAttachment(account({ accountId: "acc2" }), CREDS, id, first!))).toBe("not_found");
      id = "def456";
      expect(await codeOf(adapter.getAttachment(account(), CREDS, id, first!))).toBe("not_found");
      expect(seen.every(s => s.url.endsWith("?format=full"))).toBe(true);
    });

    it("supports an empty root part ID", async () => {
      const seen: Seen[] = [];
      const adapter = adapterOver(gmail(seen, {
        message: () => json(messageWith([], { payload: filePart("root" + seen.length, { partId: "" }) })),
      }));
      const msg = await adapter.getMessage(account(), CREDS, "abc123");
      const handle = msg.attachments[0]!.attachmentId;
      expect(handle).toMatch(/^mb1\./);
      await adapter.getAttachment(account(), CREDS, "abc123", handle);
      expect(seen.at(-1)?.url).toContain("/attachments/root2");
    });

    it("rejects malformed, oversized or ambiguous part identities anywhere in the tree", async () => {
      for (const extra of [
        ...["", null, 1, "1.", ".2", "1..2", "x", "1".repeat(129)].map(partId => filePart("bad", { partId })),
        filePart("other", { partId: "1" }),
        { mimeType: "multipart/mixed", partId: "1", parts: [] },
        { mimeType: "message/rfc822", parts: [{ mimeType: "text/plain", partId: "1" }] },
        filePart("raw", { partId: "2" }),
      ]) {
        const seen: Seen[] = [];
        const adapter = adapterOver(gmail(seen, {
          message: () => json(messageWith([filePart("raw", { partId: "1" }), extra])),
        }));
        expect(await codeOf(adapter.getMessage(account(), CREDS, "abc123"))).toBe("provider_error");
        expect(await codeOf(adapter.getAttachment(account(), CREDS, "abc123", "raw"))).toBe("provider_error");
        expect(seen).toHaveLength(2);
      }
    });

    it("never treats a reserved handle as a legacy ID", async () => {
      const seen: Seen[] = [];
      const fake = "mb1." + "a".repeat(43);
      const adapter = adapterOver(gmail(seen, { message: () => json(messageWith([filePart(fake)])) }));
      for (const bad of ["mb1.", "MB1.test", "mb2.test", fake + "x", fake.slice(0, -1), "mb1." + "x".repeat(2048), ".", ".."]) {
        expect(await codeOf(adapter.getAttachment(account(), CREDS, "abc123", bad))).toBe("not_found");
      }
      expect(seen).toHaveLength(0);
      expect(await codeOf(adapter.getAttachment(account(), CREDS, "abc123", fake))).toBe("provider_error");
      expect(seen).toHaveLength(1);
    });

    it("fails closed on rotated or duplicated legacy IDs", async () => {
      const seen: Seen[] = [];
      let parts = [filePart("old")];
      const adapter = adapterOver(gmail(seen, { message: () => json(messageWith(parts)) }));
      const msg = await adapter.getMessage(account(), CREDS, "abc123");
      expect(msg.attachments[0]?.attachmentId).toBe("old");
      parts = [filePart("new")];
      expect(await codeOf(adapter.getAttachment(account(), CREDS, "abc123", "old"))).toBe("not_found");
      parts = [filePart("old"), filePart("old")];
      expect(await codeOf(adapter.getAttachment(account(), CREDS, "abc123", "old"))).toBe("provider_error");
      expect(seen).toHaveLength(3);
    });
  });

  describe("message and attachment identity", () => {
    it("fails with not_found, without a second request, when the message does not list the attachment", async () => {
      const seen: Seen[] = [];
      const f = gmail(seen);
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "OTHER"))).toBe("not_found");
      expect(seen).toHaveLength(1);
    });

    it("fails with provider_error when Gmail returns a different message", async () => {
      const seen: Seen[] = [];
      const f = gmail(seen, { message: () => json(messageWith([filePart("ATT1")], { id: "zzz999" })) });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1"))).toBe("provider_error");
      expect(seen).toHaveLength(1);
    });

    it("fails with provider_error for a message without a payload or that is not an object", async () => {
      for (const body of [{ id: "abc123" }, [], "x", null]) {
        const f = gmail([], { message: () => json(body) });
        expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1"))).toBe("provider_error");
      }
    });

    it("maps a missing message or attachment (404) to not_found", async () => {
      expect(await codeOf(adapterOver(gmail([], { message: () => json({}, 404) })).getAttachment(account(), CREDS, "abc123", "ATT1"))).toBe("not_found");
      expect(await codeOf(adapterOver(gmail([], { attachment: () => json({}, 404) })).getAttachment(account(), CREDS, "abc123", "ATT1"))).toBe("not_found");
    });

    it.each(["", "a/b", "../x", "a%2fb", "a b", "a?x=1", "a#b", "x".repeat(65), "é", "a\nb"])(
      "refuses message id %j before any request",
      async (providerId) => {
        const seen: Seen[] = [];
        expect(await codeOf(adapterOver(gmail(seen)).getAttachment(account(), CREDS, providerId, "ATT1"))).toBe("not_found");
        expect(seen).toHaveLength(0);
      },
    );

    it.each(["", "a/b", "../x", "a%2fb", "a b", "a?x=1", "a#b", "x".repeat(2049), "é", "a\nb"])(
      "refuses attachment id %j before any request",
      async (attachmentId) => {
        const seen: Seen[] = [];
        expect(await codeOf(adapterOver(gmail(seen)).getAttachment(account(), CREDS, "abc123", attachmentId))).toBe("not_found");
        expect(seen).toHaveLength(0);
      },
    );
  });

  describe("file attachments only", () => {
    it("refuses an attached message with unsupported_content and fetches nothing more", async () => {
      const seen: Seen[] = [];
      const f = gmail(seen, {
        message: () => json(messageWith([filePart("ATT1", { mimeType: "message/rfc822", filename: "fwd.eml" })])),
      });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1"))).toBe("unsupported_content");
      expect(seen).toHaveLength(1);
    });
  });

  describe("size limits", () => {
    it("is strict about decoded bytes: exactly maxBytes works, one more is too_large", async () => {
      const f = gmail([], {
        message: () => json(messageWith([filePart("ATT1", {}, 0)])),
        attachment: () => json({ size: 10, data: b64url("0123456789") }),
      });
      expect((await adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes: 10 })).bytes.length).toBe(10);
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes: 9 }))).toBe("too_large");
    });

    it("refuses a declared oversize without requesting the content", async () => {
      const seen: Seen[] = [];
      const f = gmail(seen, { message: () => json(messageWith([filePart("ATT1", {}, 5000)])) });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes: 4999 }))).toBe("too_large");
      expect(seen).toHaveLength(1);
    });

    it("cuts the provider stream off at the base64 cap before buffering, whatever the provider sends", async () => {
      const maxBytes = 1000;
      const cap = attachmentJsonLimit(maxBytes);
      let pulled = 0;
      const chunk = new Uint8Array(64 * 1024).fill(0x41);
      const endless = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += chunk.byteLength;
            controller.enqueue(chunk);
            if (pulled > 50 * 1024 * 1024) controller.close();
          },
        }),
        { status: 200 },
      );
      const f = gmail([], { message: () => json(messageWith([filePart("ATT1", {}, 0)])), attachment: () => endless });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes }))).toBe("too_large");
      // Nothing beyond the cap plus the chunk that crossed it was ever pulled from the provider.
      expect(pulled).toBeLessThanOrEqual(cap + 2 * chunk.byteLength);
      expect(pulled).toBeLessThan(1024 * 1024);
    });

    it("refuses on Content-Length above the cap without reading the body", async () => {
      let consumed = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            consumed += 1;
            controller.enqueue(new Uint8Array(8));
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const f = gmail([], {
        message: () => json(messageWith([filePart("ATT1", {}, 0)])),
        attachment: () => new Response(body, { status: 200, headers: { "content-length": String(attachmentJsonLimit(100) + 1) } }),
      });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes: 100 }))).toBe("too_large");
      expect(consumed).toBe(0);
      expect(cancelled).toBe(true);
    });

    it("allows the base64 expansion and JSON overhead: a full-size attachment fits the cap", async () => {
      const maxBytes = 300_000;
      const raw = Buffer.alloc(maxBytes, 0x5a);
      const f = gmail([], {
        message: () => json(messageWith([filePart("ATT1", {}, maxBytes)])),
        attachment: () => json({ attachmentId: "ATT1", size: maxBytes, data: raw.toString("base64url") }),
      });
      const content = await adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes });
      expect(content.bytes.length).toBe(maxBytes);
      expect(attachmentJsonLimit(maxBytes)).toBeGreaterThan(Math.ceil(maxBytes / 3) * 4 + ATTACHMENT_JSON_OVERHEAD_BYTES - 1);
    });

    it("applies the 2,000,000 byte maximum by default and refuses invalid limits before any request", async () => {
      const seen: Seen[] = [];
      for (const maxBytes of [0, -5, 1.5, 2_000_001, Number.NaN]) {
        expect(await codeOf(adapterOver(gmail(seen)).getAttachment(account(), CREDS, "abc123", "ATT1", { maxBytes }))).toBe("provider_error");
      }
      expect(seen).toHaveLength(0);
      const f = gmail([], {
        message: () => json(messageWith([filePart("ATT1", {}, 2_000_001)])),
      });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1"))).toBe("too_large");
    });
  });

  describe("unusable provider responses", () => {
    it.each([
      ["wrong download ID", { attachmentId: "other", size: 5, data: b64url("hello") }],
      ["missing data", { size: 5 }],
      ["non-string data", { size: 5, data: 5 }],
      ["standard base64 alphabet", { size: 3, data: "a+b/" }],
      ["whitespace in data", { size: 5, data: "aGVs bG8" }],
      ["size mismatch", { size: 4, data: b64url("hello") }],
      ["negative size", { size: -1, data: b64url("hello") }],
      ["fractional size", { size: 5.5, data: b64url("hello") }],
      ["string size", { size: "5", data: b64url("hello") }],
      ["not an object", []],
    ])("is a provider_error: %s", async (_name, body) => {
      const f = gmail([], { attachment: () => json(body) });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1"))).toBe("provider_error");
    });

    it("never follows a redirect, and reads no error body", async () => {
      const seen: Seen[] = [];
      const f = gmail(seen, {
        attachment: () => new Response(SECRET, { status: 302, headers: { location: "https://attacker.example.invalid/x" } }),
      });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1"))).toBe("provider_error");
      expect(seen).toHaveLength(2);
      expect(seen.some((s) => s.url.includes("attacker"))).toBe(false);
    });

    it.each([
      [401, "auth_expired"],
      [403, "provider_error"],
      [404, "not_found"],
      [413, "too_large"],
      [429, "rate_limited"],
      [500, "provider_error"],
    ] as const)("maps HTTP %i on the content request to %s with a fixed message", async (status, code) => {
      const f = gmail([], { attachment: () => new Response(`${SECRET} ${TOKEN}`, { status }) });
      let caught: unknown;
      try {
        await adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AdapterError);
      expect((caught as AdapterError).code).toBe(code);
      expect((caught as AdapterError).message).toBe(new AdapterError(code).message);
      expect((caught as AdapterError).message).not.toContain(SECRET);
      expect((caught as AdapterError).message).not.toContain(TOKEN);
    });
  });

  describe("account and credentials", () => {
    it("does not support shared mailboxes yet and refuses a foreign provider, before any request", async () => {
      const seen: Seen[] = [];
      const f = gmail(seen);
      expect(await codeOf(adapterOver(f).getAttachment(account({ mailboxType: "shared" }), CREDS, "abc123", "ATT1"))).toBe("not_implemented");
      expect(await codeOf(adapterOver(f).getAttachment(account({ provider: "m365" }), CREDS, "abc123", "ATT1"))).toBe("provider_error");
      expect(seen).toHaveLength(0);
    });

    it("needs a header-safe access token", async () => {
      const seen: Seen[] = [];
      for (const accessToken of [undefined, "", "has space", "line\nbreak", "é"]) {
        expect(await codeOf(adapterOver(gmail(seen)).getAttachment(account(), { accessToken }, "abc123", "ATT1"))).toBe("auth_expired");
      }
      expect(seen).toHaveLength(0);
    });
  });

  describe("cancellation and deadline", () => {
    it("makes no request when the signal is already aborted", async () => {
      const seen: Seen[] = [];
      const controller = new AbortController();
      controller.abort();
      expect(await codeOf(adapterOver(gmail(seen)).getAttachment(account(), CREDS, "abc123", "ATT1", { signal: controller.signal }))).toBe("provider_error");
      expect(seen).toHaveLength(0);
    });

    it("stops during the message read and starts no content request", async () => {
      const seen: Seen[] = [];
      const controller = new AbortController();
      const f = gmail(seen, {
        message: () =>
          new Promise<Response>((_resolve, reject) => {
            controller.signal.addEventListener("abort", () => reject(new Error("aborted")));
            queueMicrotask(() => controller.abort());
          }),
      });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { signal: controller.signal }))).toBe("provider_error");
      expect(seen).toHaveLength(1);
    });

    it("cancels the content body stream when the signal aborts mid-read", async () => {
      const controller = new AbortController();
      let cancelled = false;
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          pulls += 1;
          c.enqueue(new Uint8Array(10).fill(0x20));
          if (pulls === 2) controller.abort();
          return new Promise<void>((resolve) => setTimeout(resolve, 5));
        },
        cancel() {
          cancelled = true;
        },
      });
      const f = gmail([], { message: () => json(messageWith([filePart("ATT1", {}, 0)])), attachment: () => new Response(stream) });
      expect(await codeOf(adapterOver(f).getAttachment(account(), CREDS, "abc123", "ATT1", { signal: controller.signal, maxBytes: 100_000 }))).toBe("provider_error");
      expect(cancelled).toBe(true);
      expect(pulls).toBeLessThan(10);
    });

    it("passes the signal to every request it makes", async () => {
      const seen: Seen[] = [];
      const controller = new AbortController();
      await adapterOver(gmail(seen)).getAttachment(account(), CREDS, "abc123", "ATT1", { signal: controller.signal });
      expect(seen).toHaveLength(2);
      for (const { init } of seen) expect(init.signal).toBeInstanceOf(AbortSignal);
    });
  });

  it("logs nothing and keeps the token and content out of errors", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    await adapterOver(gmail([])).getAttachment(account(), CREDS, "abc123", "ATT1");
    const failing = gmail([], { attachment: () => json({ size: 1, data: b64url(SECRET) }) });
    let message = "";
    try {
      await adapterOver(failing).getAttachment(account(), CREDS, "abc123", "ATT1");
    } catch (err) {
      message = err instanceof Error ? err.message : "";
    }
    expect(message).not.toContain(SECRET);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
