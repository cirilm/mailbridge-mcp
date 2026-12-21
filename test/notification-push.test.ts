import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createGooglePushHandler, GOOGLE_JWKS_URL, pinnedGoogleJwks } from "../src/notifications/google-push.js";
import { createGraphHookHandler } from "../src/notifications/graph-hook.js";
import { GRAPH_RESOURCE } from "../src/notifications/graph.js";

const settings = {
  audience: "https://mail.example.test/webhooks/google",
  serviceAccount: "push@project-1.iam.gserviceaccount.com",
  subscription: "projects/project-1/subscriptions/mail-push",
};
let key: CryptoKey, other: CryptoKey, jwk: JWK;
beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "fixture-1", alg: "RS256", use: "sig" };
  other = (await generateKeyPair("RS256")).privateKey;
});

async function token(claims: Record<string, unknown> = {}, opts: { key?: CryptoKey; alg?: string; kid?: string; issuer?: string; aud?: string; exp?: string | number } = {}) {
  return new SignJWT({ email: settings.serviceAccount, email_verified: true, ...claims })
    .setProtectedHeader({ alg: opts.alg ?? "RS256", kid: opts.kid ?? "fixture-1" })
    .setIssuer(opts.issuer ?? "https://accounts.google.com").setAudience(opts.aud ?? settings.audience)
    .setSubject("1234").setIssuedAt().setExpirationTime(opts.exp ?? "1h").sign(opts.key ?? key);
}
const envelope = (hint: unknown = { emailAddress: "Person@Example.Test", historyId: "12345" }, extra: Record<string, unknown> = {}) => JSON.stringify({
  subscription: settings.subscription,
  message: { data: Buffer.from(typeof hint === "string" ? hint : JSON.stringify(hint)).toString("base64"), messageId: "7001", publishTime: "2026-12-21T10:00:00Z", ...extra },
});

function google() {
  const repository = { wakeGmail: vi.fn(async () => 1) };
  const handle = createGooglePushHandler({ repository, settings, jwks: createLocalJWKSet({ keys: [jwk] }) });
  return { repository, handle };
}

describe("Google Pub/Sub push verification", () => {
  it("wakes only after the full OIDC check, with an untrusted lowercase address and a stable delivery ID", async () => {
    const { repository, handle } = google();
    for (const issuer of ["accounts.google.com", "https://accounts.google.com"]) {
      const res = await handle({ authorization: "Bearer " + await token({}, { issuer }), body: envelope() });
      expect(res.status).toBe(204);
    }
    expect(repository.wakeGmail.mock.calls).toEqual([["person@example.test", "pubsub:7001"], ["person@example.test", "pubsub:7001"]]);
    // No delivery ID: a deterministic digest of the individual notification.
    const bare = JSON.parse(envelope()); delete bare.message.messageId;
    const auth = "Bearer " + await token();
    await handle({ authorization: auth, body: JSON.stringify(bare) });
    await handle({ authorization: auth, body: JSON.stringify(bare) });
    const [first, second] = repository.wakeGmail.mock.calls.slice(2).map(c => c[1] as string);
    expect(first).toMatch(/^digest:[0-9a-f]{64}$/);
    expect(second).toBe(first);
    // Hints never choose cursor state: only the address and the hint ID reach the repository.
    expect(repository.wakeGmail.mock.calls.every(c => c.length === 2)).toBe(true);
  });

  it("rejects every deviation before any wake", async () => {
    const { repository, handle } = google();
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, string | undefined, number][] = [
      ["no header", undefined, 401],
      ["wrong scheme", "bearer " + await token(), 401],
      ["junk", "Bearer not.a.jwt", 401],
      ["extra spaces", "Bearer  " + await token(), 401],
      ["wrong issuer", "Bearer " + await token({}, { issuer: "https://evil.test" }), 401],
      ["lookalike issuer", "Bearer " + await token({}, { issuer: "https://accounts.google.com/" }), 401],
      ["wrong audience", "Bearer " + await token({}, { aud: "https://other.example.test" }), 401],
      ["other service account", "Bearer " + await token({ email: "x@project-1.iam.gserviceaccount.com" }), 401],
      ["unverified email", "Bearer " + await token({ email_verified: false }), 401],
      ["string verified", "Bearer " + await token({ email_verified: "true" }), 401],
      ["missing email", "Bearer " + await token({ email: undefined }), 401],
      ["expired", "Bearer " + await token({}, { exp: now - 3600 }), 401],
      ["unknown key", "Bearer " + await token({}, { key: other }), 401],
      ["unknown kid", "Bearer " + await token({}, { kid: "nope" }), 401],
      ["HS256", "Bearer " + await new SignJWT({ email: settings.serviceAccount, email_verified: true }).setProtectedHeader({ alg: "HS256", kid: "fixture-1" })
        .setIssuer("accounts.google.com").setAudience(settings.audience).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode("shared-secret-shared-secret-1234")), 401],
      ["alg none", "Bearer " + Buffer.from('{"alg":"none"}').toString("base64url") + "." + Buffer.from(JSON.stringify({ iss: "accounts.google.com", aud: settings.audience, email: settings.serviceAccount, email_verified: true, exp: now + 60, iat: now })).toString("base64url") + ".", 401],
      ["long lived", "Bearer " + await token({}, { exp: now + 7200 }), 401],
    ];
    for (const [name, authorization, status] of cases) expect((await handle({ authorization, body: envelope() })).status, name).toBe(status);
    expect(repository.wakeGmail).not.toHaveBeenCalled();
    // A valid token for another subscription is refused, not acknowledged.
    const auth = "Bearer " + await token();
    expect((await handle({ authorization: auth, body: envelope().replace("mail-push", "other") })).status).toBe(403);
    expect((await handle({ authorization: auth, body: "x".repeat(300_000) })).status).toBe(413);
    expect((await handle({ authorization: auth, body: "{" })).status).toBe(400);
    expect(repository.wakeGmail).not.toHaveBeenCalled();
  });

  it("drops malformed hints from the verified subscription and reports repository failures", async () => {
    const { repository, handle } = google();
    const authorization = "Bearer " + await token();
    for (const body of [envelope("not json"), envelope({ emailAddress: 5 }), envelope({ emailAddress: "no-at-sign" }), envelope([1]),
      envelope({ emailAddress: "a@b.test" }, { data: "!!!" }), JSON.stringify({ subscription: settings.subscription, message: {} }),
      JSON.stringify({ subscription: settings.subscription })]) {
      expect((await handle({ authorization, body })).status).toBe(204);
    }
    expect(repository.wakeGmail).not.toHaveBeenCalled();
    repository.wakeGmail.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "policy_blocked" }));
    expect((await handle({ authorization, body: envelope() })).status).toBe(404);
    repository.wakeGmail.mockRejectedValueOnce(new Error("db down"));
    expect((await handle({ authorization, body: envelope() })).status).toBe(503);
  });

  it("validates settings and pins the key set URL without redirects", async () => {
    expect(() => createGooglePushHandler({ repository: { wakeGmail: vi.fn() }, settings: { ...settings, audience: "http://x.test" } })).toThrow();
    expect(() => createGooglePushHandler({ repository: { wakeGmail: vi.fn() }, settings: { ...settings, serviceAccount: "user@example.test" } })).toThrow();
    const calls: { url: string; redirect?: string }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, redirect: init.redirect });
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const repository = { wakeGmail: vi.fn(async () => 0) };
    const handle = createGooglePushHandler({ repository, settings, jwks: pinnedGoogleJwks(fetchImpl) });
    expect((await handle({ authorization: "Bearer " + await token(), body: envelope() })).status).toBe(204);
    expect(calls).toEqual([{ url: GOOGLE_JWKS_URL, redirect: "error" }]);
    expect(GOOGLE_JWKS_URL).toBe("https://www.googleapis.com/oauth2/v3/certs");
  });
});

describe("Microsoft Graph webhook handling", () => {
  const nonce = "n".repeat(43);
  const state = "s".repeat(43);
  const tenant = "11111111-2222-4333-8444-555555555555";
  function graph() {
    const repository = { pendingGraph: vi.fn(async (n: string) => n === nonce), wakeGraph: vi.fn(async () => 1) };
    return { repository, handle: createGraphHookHandler({ repository }) };
  }
  const post = (extra: Record<string, unknown> = {}) => ({
    method: "POST", nonce, contentType: "application/json; charset=utf-8",
    body: JSON.stringify({ value: [{ subscriptionId: "sub-1", tenantId: tenant.toUpperCase(), clientState: state, changeType: "created",
      resource: "Users/x/Messages/AAA", resourceData: { id: "AAA", "@odata.type": "#Microsoft.Graph.Message" }, encryptedContent: { data: "secret-ish" }, ...extra }] }),
  });

  it("answers the validation handshake only while the subscription is pending", async () => {
    const { repository, handle } = graph();
    const ok = await handle({ method: "POST", nonce, validationToken: "Validation: Token=1 2" });
    expect(ok).toMatchObject({ status: 200, body: "Validation: Token=1 2" });
    expect(ok.headers).toMatchObject({ "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    expect(repository.pendingGraph).toHaveBeenCalledWith(nonce);
    expect((await handle({ method: "POST", nonce: "x".repeat(43), validationToken: "t" })).status).toBe(404);
    repository.pendingGraph.mockResolvedValueOnce(false);
    const refused = await handle({ method: "POST", nonce, validationToken: "do-not-echo" });
    expect(refused.status).toBe(404);
    expect(refused.body).toBe("");
    repository.pendingGraph.mockRejectedValueOnce(new Error("disabled"));
    expect((await handle({ method: "POST", nonce, validationToken: "t" })).status).toBe(404);
    for (const bad of ["", "a\r\nSet-Cookie: x=1", "x".repeat(2049), "tab\there"]) {
      expect((await handle({ method: "POST", nonce, validationToken: bad })).status, JSON.stringify(bad).slice(0, 20)).toBe(400);
    }
    expect((await handle({ method: "GET", nonce, validationToken: "t" })).status).toBe(405);
    expect((await handle({ method: "POST", nonce: "short", validationToken: "t" })).status).toBe(404);
    expect(repository.wakeGraph).not.toHaveBeenCalled();
  });

  it("maps notifications to the registered resource and never forwards payload data", async () => {
    const { repository, handle } = graph();
    expect((await handle(post())).status).toBe(202);
    expect(repository.wakeGraph).toHaveBeenCalledTimes(1);
    const [binding, hint, event] = repository.wakeGraph.mock.calls[0] as unknown as [Record<string, string>, string, unknown];
    expect(binding).toEqual({ tenant, resource: GRAPH_RESOURCE, subscriptionId: "sub-1", clientState: state });
    expect(hint).toMatch(/^graph:[0-9a-f]{64}$/);
    expect(event).toBeUndefined();
    expect(JSON.stringify(repository.wakeGraph.mock.calls)).not.toMatch(/AAA|secret-ish|Users\/x/);
    // A retried delivery has the same hint. Every notification has its own hint, so a batch gives one call per item.
    await handle(post());
    expect(repository.wakeGraph.mock.calls[1]![1]).toBe(hint);
    const more = { method: "POST", nonce, contentType: "application/json", body: JSON.stringify({ value: [1, 2].map(i =>
      ({ subscriptionId: "sub-1", tenantId: tenant, clientState: state, changeType: "created", resource: "Users/x/Messages/B" + i })) }) };
    await handle(more);
    expect(repository.wakeGraph).toHaveBeenCalledTimes(4);
    const fresh = repository.wakeGraph.mock.calls.slice(2).map(c => c[1] as string);
    expect(new Set(fresh).size).toBe(2);
    expect(fresh).not.toContain(hint);
  });

  it("maps lifecycle signals and ignores everything malformed", async () => {
    const { repository, handle } = graph();
    for (const lifecycleEvent of ["missed", "reauthorizationRequired", "subscriptionRemoved"]) {
      await handle(post({ lifecycleEvent, changeType: undefined, resource: undefined, resourceData: undefined }));
    }
    expect(repository.wakeGraph.mock.calls.map(c => c[2])).toEqual(["missed", "reauthorizationRequired", "subscriptionRemoved"]);
    repository.wakeGraph.mockClear();
    for (const bad of [{ lifecycleEvent: "other" }, { changeType: "updated" }, { changeType: "deleted" }, { clientState: "short" }, { clientState: "s".repeat(600) },
      { clientState: 5 }, { tenantId: "not-a-guid" }, { tenantId: "00000000-0000-0000-0000-000000000000" }, { tenantId: undefined },
      { subscriptionId: "a/b" }, { subscriptionId: "" }, { subscriptionId: 7 }, { subscriptionId: "x".repeat(600) }]) {
      expect((await handle(post(bad))).status).toBe(202);
    }
    expect(repository.wakeGraph).not.toHaveBeenCalled();
  });

  it("bounds the request and reports repository failures", async () => {
    const { repository, handle } = graph();
    expect((await handle({ ...post(), contentType: "text/plain" })).status).toBe(415);
    expect((await handle({ ...post(), body: "{" })).status).toBe(400);
    expect((await handle({ ...post(), body: JSON.stringify({ value: {} }) })).status).toBe(400);
    expect((await handle({ ...post(), body: JSON.stringify({ value: new Array(1001).fill({}) }) })).status).toBe(400);
    expect((await handle({ ...post(), body: Buffer.alloc(300_000, 32) })).status).toBe(413);
    expect((await handle({ ...post(), body: undefined })).status).toBe(400);
    const many = { ...post(), body: JSON.stringify({ value: Array.from({ length: 21 }, (_, i) =>
      ({ subscriptionId: "sub-" + i, tenantId: tenant, clientState: state, changeType: "created" })) }) };
    expect((await handle(many)).status).toBe(400);
    expect(repository.wakeGraph).not.toHaveBeenCalled();
    repository.wakeGraph.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "policy_blocked" }));
    expect((await handle(post())).status).toBe(404);
    repository.wakeGraph.mockRejectedValueOnce(new Error("db down"));
    expect((await handle(post())).status).toBe(503);
  });
});
