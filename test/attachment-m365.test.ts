/**
 * Contract tests for Microsoft Graph `getAttachment` (own and shared mailboxes). A synthetic `fetch`
 * stands in for Graph: no network, no credentials, no real mail.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError, type AdapterErrorCode } from "../src/adapters/errors.js";
import { M365Adapter } from "../src/adapters/m365.js";
import type { FetchFn } from "../src/adapters/read.js";
import type { Account, AdapterCredentials } from "../src/adapters/types.js";
import { attachmentJsonLimit } from "../src/attachments/limits.js";

const ORIGIN = "https://graph.microsoft.com";
const TOKEN = "synthetic-graph-token-123";
const SECRET = "SYNTHETIC-SECRET-CONTENT";
const creds: AdapterCredentials = { accessToken: TOKEN };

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
const shared: Account = { ...own, accountId: "acc_shared", address: "team.inbox+ops@example.com", label: "Shared", mailboxType: "shared", isDefault: false };

const MSG_ID = "AAMkAGVmMDEzMTM4LTZmYWUtNDdkNC1hMDZiLTU1OGY5OTZhYmY4OABGAAAAAAAiQ8W967B7TKBjgx9rVEURBwAiIsqMbYjsT5e-T7KTzTO4AAAAAAEMAAA=";
const ATT_ID = "AAMkAGVmMDEzMTM4LTZmYWUtNDdkNC1hMDZiLTU1OGY5OTZhYmY4OABGAAAAAAAiQ8W967B7TKBjgx9rVEURBwAiIsqMbYjsT5e-T7KTzTO4AAAAAAEMAAABEgAQAFh_a2Zh=";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function codeOf(promise: Promise<unknown>): Promise<AdapterErrorCode> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AdapterError) return err.code;
    throw err;
  }
  throw new Error("expected an AdapterError");
}

function fileAttachment(content: string | Buffer, over: Record<string, unknown> = {}): Record<string, unknown> {
  const raw = Buffer.from(content);
  return {
    "@odata.context": `${ORIGIN}/v1.0/$metadata#users('x')/messages('y')/attachments/$entity`,
    "@odata.type": "#microsoft.graph.fileAttachment",
    id: ATT_ID,
    name: "report.csv",
    contentType: "text/csv",
    size: raw.length,
    isInline: false,
    contentBytes: raw.toString("base64"),
    ...over,
  };
}

interface Seen {
  url: string;
  init: RequestInit;
}

function graph(seen: Seen[], respond: () => Response | Promise<Response>) {
  return vi.fn<FetchFn>(async (url, init) => {
    seen.push({ url, init });
    return respond();
  });
}

const adapterOver = (f: FetchFn): M365Adapter => new M365Adapter({ fetchImpl: f });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Graph getAttachment", () => {
  it("reads one attachment of one own-mailbox message with GET only and no redirects", async () => {
    const seen: Seen[] = [];
    const content = await adapterOver(graph(seen, () => json(fileAttachment("a,b\n1,2\n")))).getAttachment(own, creds, MSG_ID, ATT_ID, { maxBytes: 1000 });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${ORIGIN}/v1.0/me/messages/${encodeURIComponent(MSG_ID)}/attachments/${encodeURIComponent(ATT_ID)}`);
    const init = seen[0]?.init as RequestInit;
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(content.bytes.toString("utf8")).toBe("a,b\n1,2\n");
    expect(content.meta).toEqual({ attachmentId: ATT_ID, filename: "report.csv", mimeType: "text/csv", sizeBytes: 8, isInline: false });
  });

  it("addresses a shared mailbox as /users/{address}", async () => {
    const seen: Seen[] = [];
    await adapterOver(graph(seen, () => json(fileAttachment("x")))).getAttachment(shared, creds, MSG_ID, ATT_ID);
    expect(seen[0]?.url).toBe(
      `${ORIGIN}/v1.0/users/${encodeURIComponent("team.inbox+ops@example.com")}/messages/${encodeURIComponent(MSG_ID)}/attachments/${encodeURIComponent(ATT_ID)}`,
    );
  });

  it("refuses a shared mailbox whose address is not a safe path segment, before any request", async () => {
    const seen: Seen[] = [];
    for (const address of ["a/b@example.com", "../x", "a b@example.com", "x@y/../z", ""]) {
      expect(await codeOf(adapterOver(graph(seen, () => json(fileAttachment("x")))).getAttachment({ ...shared, address }, creds, MSG_ID, ATT_ID))).toBe("provider_error");
    }
    expect(seen).toHaveLength(0);
  });

  it("uses the decoded size, not Graph's size field, and handles an empty file", async () => {
    const a = await adapterOver(graph([], () => json(fileAttachment("abc", { size: 99999 })))).getAttachment(own, creds, MSG_ID, ATT_ID);
    expect(a.meta.sizeBytes).toBe(3);
    const empty = await adapterOver(graph([], () => json(fileAttachment("", { size: 0 })))).getAttachment(own, creds, MSG_ID, ATT_ID);
    expect(empty.bytes.length).toBe(0);
  });

  it("normalizes untrusted metadata: unsafe file names and unusable types", async () => {
    const f = graph([], () => json(fileAttachment("x", { name: "..\\..\\evil\u0007\n.txt", contentType: "text/plain; charset=utf-8", isInline: true })));
    const { meta } = await adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID);
    expect(meta.filename).toBe(".._.._evil .txt");
    expect(meta.mimeType).toBe("application/octet-stream");
    expect(meta.isInline).toBe(true);
  });

  describe("file attachments only", () => {
    it.each(["#microsoft.graph.itemAttachment", "#microsoft.graph.referenceAttachment", "#microsoft.graph.somethingNew"])(
      "refuses %s with unsupported_content",
      async (type) => {
        const f = graph([], () => json({ "@odata.type": type, id: ATT_ID, name: "x", contentType: "message/rfc822", size: 10, isInline: false }));
        expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID))).toBe("unsupported_content");
      },
    );

    it.each([
      ["no @odata.type", { id: ATT_ID, contentBytes: "eA==" }],
      ["a foreign @odata.type", { "@odata.type": "#other.fileAttachment", id: ATT_ID, contentBytes: "eA==" }],
      ["not an object", [fileAttachment("x")]],
    ])("treats a response with %s as a provider_error", async (_name, body) => {
      expect(await codeOf(adapterOver(graph([], () => json(body))).getAttachment(own, creds, MSG_ID, ATT_ID))).toBe("provider_error");
    });
  });

  describe("identity", () => {
    it("rejects a response for a different attachment", async () => {
      const f = graph([], () => json(fileAttachment("x", { id: "AAMkOtherAttachment=" })));
      expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID))).toBe("provider_error");
    });

    it("maps a missing message or attachment (404) to not_found", async () => {
      expect(await codeOf(adapterOver(graph([], () => json({}, 404))).getAttachment(own, creds, MSG_ID, ATT_ID))).toBe("not_found");
    });

    it.each(["", "a/b", "../x", ".", "..", "a%2fb", "a b", "a?x=1", "a#b", "x".repeat(513), "é", "a\nb", "a\\b"])(
      "refuses unsafe id %j before any request",
      async (bad) => {
        const seen: Seen[] = [];
        const f = graph(seen, () => json(fileAttachment("x")));
        expect(await codeOf(adapterOver(f).getAttachment(own, creds, bad, ATT_ID))).toBe("not_found");
        expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, bad))).toBe("not_found");
        expect(seen).toHaveLength(0);
      },
    );
  });

  describe("size limits", () => {
    it("is strict about decoded bytes: exactly maxBytes works, one more is too_large", async () => {
      const f = graph([], () => json(fileAttachment("0123456789")));
      expect((await adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID, { maxBytes: 10 })).bytes.length).toBe(10);
      expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID, { maxBytes: 9 }))).toBe("too_large");
    });

    it("cuts the provider stream off at the base64 cap before buffering, whatever the provider sends", async () => {
      const maxBytes = 1000;
      const chunk = new Uint8Array(64 * 1024).fill(0x41);
      let pulled = 0;
      const endless = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += chunk.byteLength;
            controller.enqueue(chunk);
            if (pulled > 50 * 1024 * 1024) controller.close();
          },
        }),
      );
      expect(await codeOf(adapterOver(graph([], () => endless)).getAttachment(own, creds, MSG_ID, ATT_ID, { maxBytes }))).toBe("too_large");
      expect(pulled).toBeLessThanOrEqual(attachmentJsonLimit(maxBytes) + 2 * chunk.byteLength);
      expect(pulled).toBeLessThan(1024 * 1024);
    });

    it("refuses on a Content-Length above the cap without reading the body", async () => {
      let consumed = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            consumed += 1;
            c.enqueue(new Uint8Array(8));
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const f = graph([], () => new Response(body, { headers: { "content-length": String(attachmentJsonLimit(100) + 1) } }));
      expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID, { maxBytes: 100 }))).toBe("too_large");
      expect(consumed).toBe(0);
      expect(cancelled).toBe(true);
    });

    it("lets a full-size attachment through the cap (base64 expansion and JSON overhead)", async () => {
      const maxBytes = 300_000;
      const f = graph([], () => json(fileAttachment(Buffer.alloc(maxBytes, 0x5a))));
      expect((await adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID, { maxBytes })).bytes.length).toBe(maxBytes);
    });

    it("refuses invalid limits before any request and defaults to the 2,000,000 byte maximum", async () => {
      const seen: Seen[] = [];
      const f = graph(seen, () => json(fileAttachment("x")));
      for (const maxBytes of [0, -1, 1.5, 2_000_001, Number.NaN]) {
        expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID, { maxBytes }))).toBe("provider_error");
      }
      expect(seen).toHaveLength(0);
      const big = graph([], () => json(fileAttachment(Buffer.alloc(2_000_001, 1))));
      expect(await codeOf(adapterOver(big).getAttachment(own, creds, MSG_ID, ATT_ID))).toBe("too_large");
    });
  });

  describe("unusable provider responses", () => {
    it.each([
      ["missing contentBytes", { contentBytes: undefined }],
      ["null contentBytes", { contentBytes: null }],
      ["numeric contentBytes", { contentBytes: 12 }],
      ["base64url alphabet", { contentBytes: "a-b_" }],
      ["whitespace in contentBytes", { contentBytes: "aGVs bG8=" }],
      ["bad padding", { contentBytes: "aGVsbG8==" }],
    ])("is a provider_error: %s", async (_name, over) => {
      const f = graph([], () => json(fileAttachment("hello", over)));
      expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID))).toBe("provider_error");
    });

    it("never follows a redirect and reads no error body", async () => {
      const seen: Seen[] = [];
      const f = graph(seen, () => new Response(SECRET, { status: 302, headers: { location: "https://attacker.example.invalid/x" } }));
      expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID))).toBe("provider_error");
      expect(seen).toHaveLength(1);
    });

    it.each([
      [401, "auth_expired"],
      [403, "provider_error"],
      [404, "not_found"],
      [413, "too_large"],
      [429, "rate_limited"],
      [500, "provider_error"],
    ] as const)("maps HTTP %i to %s with a fixed message", async (status, code) => {
      const f = graph([], () => new Response(`${SECRET} ${TOKEN}`, { status }));
      let caught: unknown;
      try {
        await adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID);
      } catch (err) {
        caught = err;
      }
      expect((caught as AdapterError).code).toBe(code);
      expect((caught as AdapterError).message).toBe(new AdapterError(code).message);
    });

    it("needs an access token and refuses a foreign provider's account", async () => {
      const seen: Seen[] = [];
      const f = graph(seen, () => json(fileAttachment("x")));
      expect(await codeOf(adapterOver(f).getAttachment(own, {}, MSG_ID, ATT_ID))).toBe("auth_expired");
      expect(await codeOf(adapterOver(f).getAttachment({ ...own, provider: "gmail" }, creds, MSG_ID, ATT_ID))).toBe("provider_error");
      expect(seen).toHaveLength(0);
    });
  });

  describe("cancellation", () => {
    it("makes no request when the signal is already aborted", async () => {
      const seen: Seen[] = [];
      const controller = new AbortController();
      controller.abort();
      const f = graph(seen, () => json(fileAttachment("x")));
      expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID, { signal: controller.signal }))).toBe("provider_error");
      expect(seen).toHaveLength(0);
    });

    it("cancels the request and the body stream when aborted mid-read", async () => {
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
      const f = graph([], () => new Response(stream));
      expect(await codeOf(adapterOver(f).getAttachment(own, creds, MSG_ID, ATT_ID, { signal: controller.signal, maxBytes: 100_000 }))).toBe("provider_error");
      expect(cancelled).toBe(true);
      expect(pulls).toBeLessThan(10);
    });

    it("passes the signal to the request", async () => {
      const seen: Seen[] = [];
      await adapterOver(graph(seen, () => json(fileAttachment("x")))).getAttachment(own, creds, MSG_ID, ATT_ID, { signal: new AbortController().signal });
      expect(seen[0]?.init.signal).toBeInstanceOf(AbortSignal);
    });
  });

  it("logs nothing", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    await adapterOver(graph([], () => json(fileAttachment("x")))).getAttachment(own, creds, MSG_ID, ATT_ID);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
