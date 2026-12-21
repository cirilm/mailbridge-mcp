import { describe, expect, it } from "vitest";
import { AdapterError } from "../src/adapters/errors.js";
import { buildPage, decodeCursor, encodeCursor, validateDeltaUrl } from "../src/notifications/cursor.js";
import { classify, ProviderStatusError, providerRequest } from "../src/notifications/http.js";
import { respond } from "./notification-fixtures.js";

const G = "https://gmail.googleapis.com/gmail/v1/users/me/";
const M = "https://graph.microsoft.com/v1.0/";
const delta = M + "me/mailFolders/inbox/messages/delta";

describe("provider endpoint allowlist", () => {
  it("accepts only the exact endpoints", () => {
    for (const [url, kind] of [
      [G + "profile", "gmail-profile"], [G + "history?startHistoryId=1", "gmail-history"], [G + "watch", "gmail-watch"],
      [G + "stop", "gmail-stop"], [delta + "?$skiptoken=a", "graph-delta"], [M + "me/mailFolders('abc-1=')/messages/delta?$deltatoken=x", "graph-delta"],
      [M + "subscriptions", "graph-subscriptions"], [M + "subscriptions/abc-123", "graph-subscription"],
      [M + "subscriptions/abc-123/reauthorize", "graph-reauthorize"],
    ] as const) expect(classify(url).kind).toBe(kind);
    expect(classify(M + "subscriptions/a%2Db").id).toBe("a-b");
    for (const bad of [
      "http://gmail.googleapis.com/gmail/v1/users/me/profile", "https://gmail.googleapis.com:8443/gmail/v1/users/me/profile",
      "https://user@gmail.googleapis.com/gmail/v1/users/me/profile", "https://gmail.googleapis.com/gmail/v1/users/me/messages",
      "https://gmail.googleapis.com/gmail/v1/users/other/profile", "https://gmail.googleapis.com/gmail/v1/users/me/profile/x",
      "https://gmail.googleapis.com.evil.test/gmail/v1/users/me/profile", G + "profile#frag",
      M + "me/messages", M + "users/a@b/mailFolders/inbox/messages/delta", "https://graph.microsoft.com/beta/subscriptions",
      "https://graph.microsoft.com/v1.0/subscriptions/a%2Fb", M + "subscriptions//x", M + "subscriptions/a/b/c",
      "https://graph.microsoft.com.evil.test/v1.0/subscriptions", "https://evil.test/v1.0/subscriptions", "not a url",
      M + "me/mailFolders/inbox/messages/delta/extra", M + "me/mailFolders/%zz/messages/delta",
    ]) expect(() => classify(bad), bad).toThrow(AdapterError);
  });

  it("restricts methods per endpoint and validates tokens before any request", async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return respond(200, {}); };
    await expect(providerRequest({ method: "DELETE", url: G + "profile", token: "t", fetchImpl })).rejects.toThrow(AdapterError);
    await expect(providerRequest({ method: "GET", url: G + "watch", token: "t", fetchImpl })).rejects.toThrow(AdapterError);
    await expect(providerRequest({ method: "POST", url: delta + "?$skiptoken=a", token: "t", fetchImpl })).rejects.toThrow(AdapterError);
    await expect(providerRequest({ method: "GET", url: G + "profile", token: "bad token\r\nX: y", fetchImpl })).rejects.toMatchObject({ code: "auth_expired" });
    await expect(providerRequest({ method: "GET", url: G + "profile", token: "", fetchImpl })).rejects.toMatchObject({ code: "auth_expired" });
    expect(calls).toBe(0);
  });
});

describe("bounded provider requests", () => {
  const base = { method: "GET", url: G + "profile", token: "synthetic" } as const;

  it("never follows redirects and keeps only the status of failures", async () => {
    let init: RequestInit | undefined;
    await expect(providerRequest({ ...base, fetchImpl: async (_u, i) => { init = i; return new Response(null, { status: 302, headers: { location: "https://evil.test" } }); } }))
      .rejects.toMatchObject({ code: "provider_error" });
    expect(init?.redirect).toBe("manual");
    const e = await providerRequest({ ...base, fetchImpl: async () => respond(404, { secret: "private body" }) }).catch(x => x);
    expect(e).toBeInstanceOf(ProviderStatusError);
    expect(e).toMatchObject({ status: 404, code: "not_found" });
    expect(JSON.stringify(e) + e.message).not.toContain("private");
    await expect(providerRequest({ ...base, fetchImpl: async () => respond(401) })).rejects.toMatchObject({ code: "auth_expired" });
  });

  it("caps response size, rejects bad JSON and treats empty bodies as none", async () => {
    await expect(providerRequest({ ...base, maxBytes: 10, fetchImpl: async () => respond(200, { padding: "x".repeat(100) }) }))
      .rejects.toMatchObject({ code: "too_large" });
    const stream = new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024)); } }), { status: 200 });
    await expect(providerRequest({ ...base, maxBytes: 4096, fetchImpl: async () => stream })).rejects.toMatchObject({ code: "too_large" });
    await expect(providerRequest({ ...base, fetchImpl: async () => new Response("{not json", { status: 200 }) })).rejects.toMatchObject({ code: "provider_error" });
    expect(await providerRequest({ method: "POST", url: G + "stop", token: "t", fetchImpl: async () => new Response(null, { status: 204 }) })).toEqual({ status: 204, json: undefined });
  });

  it("stops at the deadline and on caller abort, even when fetch ignores its signal", async () => {
    const hang = () => new Promise<Response>(() => undefined);
    await expect(providerRequest({ ...base, deadlineMs: 30, fetchImpl: hang })).rejects.toMatchObject({ code: "provider_error" });
    const abort = new AbortController();
    const pending = providerRequest({ ...base, signal: abort.signal, fetchImpl: hang });
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: "provider_error" });
    let called = false;
    await expect(providerRequest({ ...base, signal: AbortSignal.abort(), fetchImpl: async () => { called = true; return respond(200, {}); } })).rejects.toThrow();
    expect(called).toBe(false);
  });

  it("sends the token only as a header and JSON bodies only for writes", async () => {
    const seen: RequestInit[] = [];
    await providerRequest({ method: "POST", url: M + "subscriptions", token: "tok", body: { a: 1 }, fetchImpl: async (_u, i) => { seen.push(i); return respond(201, { ok: 1 }); } });
    expect(seen[0]).toMatchObject({ method: "POST", body: '{"a":1}', cache: "no-store" });
    expect((seen[0]!.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });
});

describe("cursors and pages", () => {
  const url = delta + "?$deltatoken=abc";
  it("round-trips and rejects anything foreign or malformed as a reset", () => {
    for (const c of [{ p: "gmail", h: "123" }, { p: "gmail", h: "9", t: "tok_1", s: 500 }, { p: "m365", m: "delta", u: validateDeltaUrl(url), b: 5 },
      { p: "m365", m: "base", u: validateDeltaUrl(delta + "?$skiptoken=zz") }, { p: "imap", y: 7, n: 12 }] as const) {
      expect(decodeCursor(encodeCursor(c), c.p as never)).toEqual(c);
    }
    const good = encodeCursor({ p: "gmail", h: "123" });
    expect(decodeCursor(good, "m365")).toBeUndefined();
    expect(decodeCursor(good, "imap")).toBeUndefined();
    for (const bad of [null, undefined, "", "x", "[]", "null", '{"v":2,"p":"gmail","h":"1"}', '{"v":1,"p":"gmail","h":"0"}',
      '{"v":1,"p":"gmail","h":"1","extra":1}', '{"v":1,"p":"gmail","h":"1","t":"a b"}', '{"v":1,"p":"gmail","h":"1","s":0}',
      '{"v":1,"p":"imap","y":0,"n":1}', '{"v":1,"p":"imap","y":1,"n":4294967296}', '{"v":1,"p":"imap","y":1.5,"n":2}',
      '{"v":1,"p":"m365","m":"delta","u":"https://evil.test/x"}', JSON.stringify({ v: 1, p: "m365", m: "delta", u: url }),
      "x".repeat(20000)]) expect(decodeCursor(bad as string, "gmail") ?? decodeCursor(bad as string, "imap") ?? decodeCursor(bad as string, "m365"), String(bad)).toBeUndefined();
  });

  it("validates Graph continuation URLs exactly", () => {
    expect(validateDeltaUrl(url)).toBe(url);
    expect(validateDeltaUrl(M + "me/mailFolders('AAMk-1=')/messages/delta?$skiptoken=a&$select=id")).toContain("skiptoken=a");
    for (const bad of [
      "http://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=a",
      "https://graph.microsoft.com.evil.test/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=a",
      "https://graph.microsoft.com:8443/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=a",
      "https://user:pw@graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=a",
      "https://graph.microsoft.com/beta/me/mailFolders/inbox/messages/delta?$deltatoken=a",
      "https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=a", "https://graph.microsoft.com/v1.0/subscriptions?$deltatoken=a",
      delta, delta + "?$deltatoken=a&$skiptoken=b", delta + "?$deltatoken=a&$deltatoken=b", delta + "?$deltatoken=", delta + "?$deltatoken=a&other=1",
      delta + "?$deltatoken=a#f", delta + "?$deltatoken=" + "x".repeat(9000), "", 5, null,
    ]) expect(() => validateDeltaUrl(bad), String(bad)).toThrow(AdapterError);
  });

  it("bounds pages to the stored limits", () => {
    const cursor = { p: "gmail", h: "1" } as const;
    expect(buildPage(cursor, ["a", "a", "b"], true)).toMatchObject({ messageIds: ["a", "b"], more: true });
    expect(buildPage(cursor, []).more).toBeUndefined();
    expect(() => buildPage(cursor, Array.from({ length: 501 }, (_, i) => "m" + i))).toThrow(AdapterError);
    expect(buildPage(cursor, Array.from({ length: 500 }, (_, i) => "m" + i)).messageIds).toHaveLength(500);
    expect(() => buildPage(cursor, ["x".repeat(1025)])).toThrow(AdapterError);
    expect(() => buildPage(cursor, ["é".repeat(513)])).toThrow(AdapterError);
    expect(() => buildPage(cursor, ["a\nb"])).toThrow(AdapterError);
    expect(() => buildPage(cursor, [""])).toThrow(AdapterError);
    expect(() => encodeCursor({ p: "gmail", h: "1", t: "t".repeat(20000) })).toThrow(AdapterError);
  });
});
