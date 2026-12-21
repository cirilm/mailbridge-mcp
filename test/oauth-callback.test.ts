/**
 * Callback: state and binding checks, code exchange, identity, storage, reconnect and race handling.
 * Synthetic only: fake Redis, fake PostgreSQL, fake provider network, loopback HTTP server.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { decryptCredentials, encryptCredentials } from "../src/crypto/credentials.js";
import {
  GOOGLE_TOKEN,
  GRAPH_ID,
  MASTER_KEY,
  MS_TOKEN,
  TENANT,
  begin,
  callbackPath,
  cookieValue,
  hang,
  harness,
  jsonResponse,
  providerHandler,
  serve,
  type Begun,
  type Harness,
  type Server_,
} from "./oauth-fakes.js";

let srv: Server_ | undefined;
afterEach(async () => {
  await srv?.close();
  srv = undefined;
});

async function setup(over: Parameters<typeof harness>[0] = {}, extra: Parameters<typeof serve>[2] = {}) {
  const h = harness(over);
  srv = await serve(h, { "bearer-user-1": "user-1", "bearer-user-2": "user-2" }, extra);
  return { h, srv };
}

function secretOf(h: Harness, accountId: string): Record<string, unknown> {
  const row = h.pg.row(accountId);
  if (!row) throw new Error("no row");
  return decryptCredentials<Record<string, unknown>>(MASTER_KEY, accountId, row.credentials);
}

const SECRETS = ["g-access-1", "g-refresh-1", "m-access-1", "m-refresh-1", "auth-code-1", "UNVERIFIED.ID.TOKEN", "google-client-secret", "m365-client-secret"];

function expectNoSecrets(h: Harness, text: string): void {
  const haystack = text + JSON.stringify(h.logs);
  for (const s of SECRETS) expect(haystack, s).not.toContain(s);
}

async function callback(srv: Server_, provider: "gmail" | "m365", b: Begun, extra?: string, cookie: string | null = b.cookie) {
  return srv.call(callbackPath(provider, b, extra), { headers: cookie === null ? {} : { cookie } });
}

describe("successful onboarding", () => {
  it("connects a Gmail mailbox: code exchange with PKCE, identity from provider APIs, encrypted storage", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    const res = await callback(srv, "gmail", b);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("Mailbox connected");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    // The binding cookie is spent and cleared.
    expect(res.headers.getSetCookie()[0]).toMatch(/^__Host-mb_oauth_gmail=; Max-Age=0; Path=\/; Secure; HttpOnly; SameSite=Lax/);

    const [exchange, userinfo, profile] = h.net.requests;
    expect(h.net.requests).toHaveLength(3);
    expect(exchange?.url).toBe(GOOGLE_TOKEN);
    expect(exchange?.method).toBe("POST");
    expect(exchange?.form).toMatchObject({
      grant_type: "authorization_code",
      client_id: "google-client-id",
      client_secret: "google-client-secret",
      code: "auth-code-1",
      redirect_uri: "https://mail.example.test/oauth/gmail/callback",
    });
    expect(createHash("sha256").update(exchange?.form?.code_verifier ?? "").digest("base64url")).toBe(b.location.searchParams.get("code_challenge"));
    expect(userinfo?.url).toBe("https://openidconnect.googleapis.com/v1/userinfo");
    expect(userinfo?.headers.authorization).toBe("Bearer g-access-1");
    expect(profile?.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/profile");
    for (const r of h.net.requests) {
      expect(r.init.redirect).toBe("error");
      expect(r.init.signal).toBeInstanceOf(AbortSignal);
    }

    expect(h.pg.accounts).toHaveLength(1);
    const row = h.pg.accounts[0];
    expect(row).toMatchObject({
      user_id: "user-1",
      provider: "gmail",
      address: "alice@example.test",
      label: "alice@example.test",
      mailbox_type: "own",
      auth_type: "oauth2",
      send_policy: "draft_only",
      is_default: true,
      status: "ok",
    });
    expect(row?.account_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const secret = secretOf(h, row?.account_id ?? "");
    expect(secret).toMatchObject({
      kind: "oauth2",
      provider: "gmail",
      subject: "1234567890",
      accessToken: "g-access-1",
      refreshToken: "g-refresh-1",
    });
    expect(Math.abs(Number(secret.expiresAt) - (Date.now() + 3600_000))).toBeLessThan(10_000);
    expect(JSON.stringify(secret)).not.toContain("UNVERIFIED");
    expect(row?.credentials).not.toContain("g-refresh-1");
    // The envelope is bound to the account id.
    expect(() => decryptCredentials(MASTER_KEY, "another-account", row?.credentials ?? "")).toThrow();
    expectNoSecrets(h, page);
  });

  it("connects a Microsoft 365 mailbox through the tenant endpoint, binding tenant and Graph id", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "m365");
    const res = await callback(srv, "m365", b);
    expect(res.status).toBe(200);
    const [exchange, me] = h.net.requests;
    expect(exchange?.url).toBe(MS_TOKEN);
    expect(exchange?.form?.redirect_uri).toBe("https://mail.example.test/oauth/m365/callback");
    expect(me?.url).toBe("https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName");
    expect(me?.headers.authorization).toBe("Bearer m-access-1");
    const row = h.pg.accounts[0];
    expect(row).toMatchObject({ provider: "m365", address: "bob@corp.example.test", is_default: true, send_policy: "draft_only" });
    expect(secretOf(h, row?.account_id ?? "")).toMatchObject({
      provider: "m365",
      tenant: TENANT,
      subject: `${TENANT}:${GRAPH_ID}`,
      refreshToken: "m-refresh-1",
    });
  });

  it("makes only the first account the default", async () => {
    const { h, srv } = await setup();
    await callback(srv, "gmail", await begin(srv, "gmail"));
    await callback(srv, "m365", await begin(srv, "m365"));
    expect(h.pg.accounts.map((a) => [a.provider, a.is_default])).toEqual([
      ["gmail", true],
      ["m365", false],
    ]);
  });

  it("falls back to the user principal name when Graph has no mail address", async () => {
    const { h, srv } = await setup({
      handler: providerHandler({
        "https://graph.microsoft.com/": () => jsonResponse({ id: GRAPH_ID, mail: null, userPrincipalName: "Carol@Corp.example.test" }),
      }),
    });
    expect((await callback(srv, "m365", await begin(srv, "m365"))).status).toBe(200);
    expect(h.pg.accounts[0]?.address).toBe("carol@corp.example.test");
  });

  it("scopes accounts to the user: the same mailbox for another user is a separate account", async () => {
    const { h, srv } = await setup({ users: ["user-1", "user-2"] });
    await callback(srv, "gmail", await begin(srv, "gmail"));
    const b2 = await begin(srv, "gmail", { bearer: "bearer-user-2" });
    expect((await callback(srv, "gmail", b2)).status).toBe(200);
    expect(h.pg.accounts.map((a) => [a.user_id, a.is_default])).toEqual([
      ["user-1", true],
      ["user-2", true],
    ]);
  });
});

describe("state and browser binding", () => {
  it("rejects a callback without the binding cookie, makes no provider request, and spends the state", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    const res = await callback(srv, "gmail", b, undefined, null);
    expect(res.status).toBe(400);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(h.net.requests).toEqual([]);
    expect((await callback(srv, "gmail", b)).status).toBe(400);
    expect(h.net.requests).toEqual([]);
    expect(h.pg.accounts).toEqual([]);
  });

  it("rejects another browser's binding (login CSRF) even with a valid state", async () => {
    const { h, srv } = await setup();
    const victim = await begin(srv, "gmail");
    const attacker = await begin(srv, "gmail");
    // The attacker's state and code, delivered to the victim's browser with the victim's cookie.
    const res = await callback(srv, "gmail", attacker, undefined, victim.cookie);
    expect(res.status).toBe(400);
    expect(h.net.requests).toEqual([]);
    expect(h.pg.accounts).toEqual([]);
    // The victim's own flow is untouched.
    expect((await callback(srv, "gmail", victim)).status).toBe(200);
  });

  it("rejects duplicated, malformed and other-provider cookies", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    const other = await begin(srv, "gmail");
    const cases = [
      `${b.cookie}; ${other.cookie}`,
      `${b.cookieName}=short`,
      `__Host-mb_oauth_m365=${b.binding}`,
      `mb_oauth_gmail=${b.binding}`,
    ];
    for (const cookie of cases) {
      const fresh = await begin(srv, "gmail");
      const res = await srv.call(callbackPath("gmail", fresh), { headers: { cookie } });
      expect(res.status, cookie).toBe(400);
    }
    expect(h.net.requests).toEqual([]);
  });

  it("is single use: a replay of the same callback fails and does not exchange the code twice", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    expect((await callback(srv, "gmail", b)).status).toBe(200);
    const requests = h.net.requests.length;
    const replay = await callback(srv, "gmail", b);
    expect(replay.status).toBe(400);
    expect(h.net.requests).toHaveLength(requests);
    expect(h.pg.accounts).toHaveLength(1);
  });

  it("lets only one of many concurrent callbacks with the same state through", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    const results = await Promise.all(Array.from({ length: 5 }, () => callback(srv, "gmail", b)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(h.net.requests.filter((r) => r.url === GOOGLE_TOKEN)).toHaveLength(1);
    expect(h.pg.accounts).toHaveLength(1);
  });

  it("refuses a state started for the other provider", async () => {
    const { h, srv } = await setup();
    const g = await begin(srv, "gmail");
    // Same state value presented to the Microsoft callback, with a cookie of that name carrying the right binding.
    const res = await srv.call(callbackPath("m365", g), { headers: { cookie: `__Host-mb_oauth_m365=${g.binding}` } });
    expect(res.status).toBe(400);
    expect(h.net.requests).toEqual([]);
    expect(h.pg.accounts).toEqual([]);
  });

  it("refuses an unknown, malformed or expired state", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    expect((await srv.call(`/oauth/gmail/callback?code=x&state=${"A".repeat(43)}`, { headers: { cookie: b.cookie } })).status).toBe(400);
    h.redis.advance(600_001);
    expect((await callback(srv, "gmail", b)).status).toBe(400);
    expect(h.net.requests).toEqual([]);
  });

  it("checks the issuer when the provider sends one", async () => {
    const { h, srv } = await setup();
    const bad = await begin(srv, "gmail");
    expect((await callback(srv, "gmail", bad, "code=c&iss=https%3A%2F%2Fevil.test")).status).toBe(400);
    expect(h.net.requests).toEqual([]);
    const good = await begin(srv, "gmail");
    expect((await callback(srv, "gmail", good, "code=c&iss=https%3A%2F%2Faccounts.google.com")).status).toBe(200);
    const ms = await begin(srv, "m365");
    expect((await callback(srv, "m365", ms, `code=c&iss=${encodeURIComponent(`https://login.microsoftonline.com/${TENANT}/v2.0`)}`)).status).toBe(200);
  });
});

describe("strict callback parameters", () => {
  it.each([
    ["an unknown parameter", "code=c&evil=1"],
    ["a repeated code", "code=a&code=b"],
    ["code and error together", "code=c&error=access_denied"],
    ["neither code nor error", "scope=x"],
    ["an oversize code", `code=${"a".repeat(3000)}`],
    ["a Microsoft-only parameter on Gmail", "code=c&session_state=x"],
  ])("rejects %s without spending the state", async (_name, extra) => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    const res = await callback(srv, "gmail", b, extra);
    expect(res.status).toBe(400);
    expect(h.net.requests).toEqual([]);
    expect((await callback(srv, "gmail", b)).status).toBe(200);
  });

  it("rejects a missing, repeated or oversize state", async () => {
    const { srv } = await setup();
    const b = await begin(srv, "gmail");
    for (const path of [
      "/oauth/gmail/callback?code=c",
      `/oauth/gmail/callback?code=c&state=${b.state}&state=${b.state}`,
      `/oauth/gmail/callback?code=c&state=${b.state}x`,
    ]) {
      expect((await srv.call(path, { headers: { cookie: b.cookie } })).status, path).toBe(400);
    }
  });

  it("treats a provider error as a failed attempt, spends the state, and never echoes the description", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    const res = await callback(srv, "gmail", b, "error=access_denied&error_description=SECRET-DETAIL%3Cb%3E");
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(text).not.toContain("SECRET-DETAIL");
    expect(res.headers.getSetCookie()[0]).toContain("Max-Age=0");
    expect(h.net.requests).toEqual([]);
    expect((await callback(srv, "gmail", b)).status).toBe(400);
    expect(JSON.stringify(h.logs)).not.toContain("SECRET-DETAIL");
  });
});

describe("provider responses", () => {
  const bad: [string, string, Parameters<typeof providerHandler>[0], number][] = [
    ["a rejected code", "gmail", { [GOOGLE_TOKEN]: () => jsonResponse({ error: "invalid_grant", error_description: "SECRET-DETAIL" }, 400) }, 400],
    ["a token endpoint failure", "gmail", { [GOOGLE_TOKEN]: () => new Response("<html>oops SECRET-DETAIL</html>", { status: 500 }) }, 502],
    ["a non-JSON token response", "gmail", { [GOOGLE_TOKEN]: () => new Response("not json", { status: 200 }) }, 502],
    ["a redirecting token endpoint", "gmail", { [GOOGLE_TOKEN]: () => new Response(null, { status: 302, headers: { location: "https://evil.test/" } }) }, 502],
    ["a network failure", "gmail", { [GOOGLE_TOKEN]: () => { throw new Error("boom SECRET-DETAIL"); } }, 502],
    ["no refresh token", "gmail", { [GOOGLE_TOKEN]: () => jsonResponse({ access_token: "g-access-1", expires_in: 3600, token_type: "Bearer", scope: "openid https://www.googleapis.com/auth/gmail.readonly" }) }, 400],
    ["a missing Gmail scope", "gmail", { [GOOGLE_TOKEN]: () => jsonResponse({ access_token: "g-access-1", refresh_token: "g-refresh-1", expires_in: 3600, token_type: "Bearer", scope: "openid" }) }, 400],
    ["no scope field", "gmail", { [GOOGLE_TOKEN]: () => jsonResponse({ access_token: "g-access-1", refresh_token: "g-refresh-1", expires_in: 3600, token_type: "Bearer" }) }, 400],
    ["a missing Graph scope", "m365", { [MS_TOKEN]: () => jsonResponse({ access_token: "m-access-1", refresh_token: "m-refresh-1", expires_in: 3600, token_type: "Bearer", scope: "User.Read" }) }, 400],
    ["a non-bearer token type", "gmail", { [GOOGLE_TOKEN]: () => jsonResponse({ access_token: "g-access-1", refresh_token: "g-refresh-1", expires_in: 3600, token_type: "mac", scope: "openid https://www.googleapis.com/auth/gmail.readonly" }) }, 502],
    ["a string expires_in", "gmail", { [GOOGLE_TOKEN]: () => jsonResponse({ access_token: "g-access-1", refresh_token: "g-refresh-1", expires_in: "3600", token_type: "Bearer", scope: "openid https://www.googleapis.com/auth/gmail.readonly" }) }, 502],
    ["an access token with control characters", "gmail", { [GOOGLE_TOKEN]: () => jsonResponse({ access_token: "a\r\nX-Evil: 1", refresh_token: "g-refresh-1", expires_in: 3600, token_type: "Bearer", scope: "openid https://www.googleapis.com/auth/gmail.readonly" }) }, 502],
    ["an oversize response", "gmail", { [GOOGLE_TOKEN]: () => new Response(JSON.stringify({ pad: "x".repeat(70_000) }), { status: 200 }) }, 502],
    ["no Google sub", "gmail", { "https://openidconnect.googleapis.com/": () => jsonResponse({ email: "a@example.test" }) }, 502],
    ["a Google sub that is not a plain string", "gmail", { "https://openidconnect.googleapis.com/": () => jsonResponse({ sub: 12345 }) }, 502],
    ["an invalid Gmail address", "gmail", { "https://gmail.googleapis.com/": () => jsonResponse({ emailAddress: "not an address" }) }, 502],
    ["a failing Gmail profile", "gmail", { "https://gmail.googleapis.com/": () => new Response("no", { status: 403 }) }, 502],
    ["a Graph id that is not a GUID", "m365", { "https://graph.microsoft.com/": () => jsonResponse({ id: "../admin", mail: "a@corp.example.test" }) }, 502],
    ["no usable Graph address", "m365", { "https://graph.microsoft.com/": () => jsonResponse({ id: GRAPH_ID, mail: null, userPrincipalName: "x" }) }, 502],
  ];

  it.each(bad)("fails safely on %s", async (_name, provider, over, status) => {
    const { h, srv } = await setup({ handler: providerHandler(over) });
    const b = await begin(srv, provider as "gmail" | "m365");
    const res = await callback(srv, provider as "gmail" | "m365", b);
    const text = await res.text();
    expect(res.status).toBe(status);
    expect(h.pg.accounts).toEqual([]);
    expect(text).not.toContain("SECRET-DETAIL");
    expect(text).not.toMatch(/<html>oops/);
    expectNoSecrets(h, text);
    expect(JSON.stringify(h.logs)).not.toContain("SECRET-DETAIL");
    // The state is spent whatever the outcome.
    expect((await callback(srv, provider as "gmail" | "m365", b)).status).toBe(400);
  });

  it("never reads ID token claims: a token response with only an id_token is unusable", async () => {
    const { h, srv } = await setup({
      handler: providerHandler({
        [GOOGLE_TOKEN]: () => jsonResponse({ id_token: "x.y.z", refresh_token: "g-refresh-1", expires_in: 3600, token_type: "Bearer", scope: "openid https://www.googleapis.com/auth/gmail.readonly" }),
      }),
    });
    const res = await callback(srv, "gmail", await begin(srv, "gmail"));
    expect(res.status).toBe(502);
    expect(h.pg.accounts).toEqual([]);
  });
});

describe("deadlines", () => {
  it("fails a hanging token endpoint at the per-request deadline", async () => {
    const { h, srv } = await setup({
      handler: providerHandler({ [GOOGLE_TOKEN]: () => new Promise(() => undefined) }),
      deps: { requestDeadlineMs: 40 },
    });
    // A fetch that ignores the signal still cannot hold the callback past the deadline.
    const started = Date.now();
    const res = await callback(srv, "gmail", await begin(srv, "gmail"));
    expect(res.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(h.pg.accounts).toEqual([]);
  });

  it("aborts the in-flight request when the deadline passes", async () => {
    let aborted = false;
    const { srv } = await setup({
      handler: providerHandler({
        "https://openidconnect.googleapis.com/": (req) => {
          req.init.signal?.addEventListener("abort", () => (aborted = true));
          return hang(req.init);
        },
      }),
      deps: { requestDeadlineMs: 40 },
    });
    expect((await callback(srv, "gmail", await begin(srv, "gmail"))).status).toBe(502);
    expect(aborted).toBe(true);
  });

  it("enforces an overall callback deadline across all provider calls", async () => {
    let calls = 0;
    const { h, srv } = await setup(
      {
        handler: providerHandler({
          [GOOGLE_TOKEN]: async (req) => {
            calls += 1;
            return hang(req.init);
          },
        }),
      },
      { callbackDeadlineMs: 50 },
    );
    const res = await callback(srv, "gmail", await begin(srv, "gmail"));
    expect(res.status).toBe(502);
    expect(calls).toBe(1);
    expect(h.net.requests).toHaveLength(1);
    expect(h.pg.accounts).toEqual([]);
  });
});

describe("reconnect", () => {
  async function firstConnection(h: Harness, srv: Server_): Promise<string> {
    await callback(srv, "gmail", await begin(srv, "gmail"));
    const row = h.pg.accounts[0];
    if (!row) throw new Error("not connected");
    return row.account_id;
  }

  it("keeps id, label, policy, default flag and recipient rules, replaces credentials and sets status ok", async () => {
    const { h, srv } = await setup();
    const id = await firstConnection(h, srv);
    const row = h.pg.row(id);
    if (!row) throw new Error("no row");
    Object.assign(row, { label: "Work", send_policy: "confirm", status: "reauth_required" });
    h.pg.recipientRules.push({ account_id: id, kind: "allow", pattern: "@example.test" });
    const before = row.credentials;

    h.net.fetchImpl.mockClear();
    const b = await begin(srv, "gmail");
    expect((await callback(srv, "gmail", b)).status).toBe(200);

    expect(h.pg.accounts).toHaveLength(1);
    expect(h.pg.row(id)).toMatchObject({ account_id: id, label: "Work", send_policy: "confirm", is_default: true, status: "ok" });
    expect(h.pg.row(id)?.credentials).not.toBe(before);
    expect(h.pg.recipientRules).toEqual([{ account_id: id, kind: "allow", pattern: "@example.test" }]);
    expect(secretOf(h, id)).toMatchObject({ subject: "1234567890", refreshToken: "g-refresh-1" });
  });

  it("reconnects case-insensitively on the address", async () => {
    const { h, srv } = await setup();
    const id = await firstConnection(h, srv);
    const row = h.pg.row(id);
    if (row) row.address = "Alice@Example.test";
    expect((await callback(srv, "gmail", await begin(srv, "gmail"))).status).toBe(200);
    expect(h.pg.accounts).toHaveLength(1);
    expect(h.pg.row(id)?.status).toBe("ok");
  });

  const seedExisting = (h: Harness, id: string, over: Record<string, unknown>, secret: object = { accessToken: "old" }) =>
    h.pg.seed({
      account_id: id,
      user_id: "user-1",
      provider: "gmail",
      address: "alice@example.test",
      credentials: encryptCredentials(MASTER_KEY, id, secret),
      is_default: true,
      ...over,
    });

  const oauthSecret = (over: Record<string, unknown> = {}): object => ({
    kind: "oauth2",
    provider: "gmail",
    subject: "1234567890",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: 1,
    ...over,
  });

  type Case = readonly [string, Record<string, unknown>, () => object | string];
  it.each<Case>([
    ["a legacy record without a subject", { provider: "gmail" }, () => ({ accessToken: "legacy-token" })],
    ["a different Google subject", { provider: "gmail" }, () => oauthSecret({ subject: "999" })],
    ["a different provider", { provider: "m365" }, () => oauthSecret({ provider: "m365", tenant: TENANT, subject: `${TENANT}:${GRAPH_ID}` })],
    ["an IMAP account", { provider: "imap", auth_type: "app_password" }, () => ({ username: "alice", imapPassword: "pw", host: "imap.example.test" })],
    ["a shared mailbox row", { mailbox_type: "shared" }, () => oauthSecret()],
    ["an unreadable record", { provider: "gmail" }, () => "garbage"],
  ])("rejects reconnecting over %s and leaves the row untouched", async (_name, over, secret) => {
    const { h, srv } = await setup();
    const id = "existing-1";
    const row = seedExisting(h, id, over, secret() as object);
    if (_name === "an unreadable record") row.credentials = "not-a-valid-envelope";
    const snapshot = { ...row };
    const res = await callback(srv, "gmail", await begin(srv, "gmail"));
    expect(res.status).toBe(409);
    expect(h.pg.accounts).toHaveLength(1);
    expect(h.pg.row(id)).toEqual(snapshot);
    expect(h.pg.statements.at(-1)).toBe("ROLLBACK");
    expectNoSecrets(h, await res.text());
  });

  it("rejects a Microsoft reconnect from a different tenant or user", async () => {
    const { h, srv } = await setup();
    const id = "existing-m";
    const row = h.pg.seed({
      account_id: id,
      user_id: "user-1",
      provider: "m365",
      address: "bob@corp.example.test",
      credentials: encryptCredentials(MASTER_KEY, id, {
        kind: "oauth2",
        provider: "m365",
        tenant: "99999999-2222-3333-4444-555555555555",
        subject: `99999999-2222-3333-4444-555555555555:${GRAPH_ID}`,
        accessToken: "a",
        refreshToken: "r",
        expiresAt: 1,
      }),
    });
    const snapshot = { ...row };
    expect((await callback(srv, "m365", await begin(srv, "m365"))).status).toBe(409);
    expect(h.pg.row(id)).toEqual(snapshot);
  });

  it("allows a Microsoft reconnect for the same tenant and Graph id", async () => {
    const { h, srv } = await setup();
    const id = "existing-m2";
    h.pg.seed({
      account_id: id,
      user_id: "user-1",
      provider: "m365",
      address: "bob@corp.example.test",
      status: "reauth_required",
      credentials: encryptCredentials(MASTER_KEY, id, {
        kind: "oauth2",
        provider: "m365",
        tenant: TENANT,
        subject: `${TENANT}:${GRAPH_ID}`,
        accessToken: "a",
        refreshToken: "r",
        expiresAt: 1,
      }),
    });
    expect((await callback(srv, "m365", await begin(srv, "m365"))).status).toBe(200);
    expect(h.pg.row(id)?.status).toBe("ok");
    expect(secretOf(h, id).refreshToken).toBe("m-refresh-1");
  });

  it("locks the user row, then the account row, inside one transaction", async () => {
    const { h, srv } = await setup();
    await firstConnection(h, srv);
    h.pg.statements.length = 0;
    await callback(srv, "gmail", await begin(srv, "gmail"));
    const sql = h.pg.statements;
    expect(sql[0]).toBe("BEGIN");
    expect(sql[1]).toBe("SELECT user_id FROM users WHERE user_id = $1 AND disabled_at IS NULL FOR UPDATE");
    expect(sql[2]).toContain("FROM identities WHERE user_id=$1 FOR SHARE");
    expect(sql[3]).toContain("FROM accounts WHERE user_id = $1 AND lower(address) = $2 FOR UPDATE");
    expect(sql[4]).toContain("UPDATE accounts SET credentials = $3");
    expect(sql[5]).toBe("COMMIT");
  });

  it("rolls back and reports a fixed error when the database fails mid-transaction", async () => {
    const { h, srv } = await setup();
    h.pg.failNext = /^INSERT INTO accounts/;
    const res = await callback(srv, "gmail", await begin(srv, "gmail"));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("synthetic database failure");
    expect(h.pg.accounts).toEqual([]);
    expect(h.pg.statements.at(-1)).toBe("ROLLBACK");
  });

  it("refuses an unknown user", async () => {
    const { h, srv } = await setup({ users: [] });
    const res = await callback(srv, "gmail", await begin(srv, "gmail"));
    expect(res.status).toBe(409);
    expect(h.pg.accounts).toEqual([]);
  });
});

describe("concurrent onboarding", () => {
  it("serializes two different new mailboxes of one user: exactly one default", async () => {
    const { h, srv } = await setup();
    const g = await begin(srv, "gmail");
    const m = await begin(srv, "m365");
    const [a, b] = await Promise.all([callback(srv, "gmail", g), callback(srv, "m365", m)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(h.pg.accounts).toHaveLength(2);
    expect(h.pg.accounts.filter((x) => x.is_default)).toHaveLength(1);
  });

  it("turns two simultaneous connections of the same new mailbox into one account", async () => {
    const { h, srv } = await setup();
    const a = await begin(srv, "gmail");
    const b = await begin(srv, "gmail");
    const results = await Promise.all([callback(srv, "gmail", a), callback(srv, "gmail", b)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(h.pg.accounts).toHaveLength(1);
    expect(h.pg.accounts[0]?.is_default).toBe(true);
  });

  it("blocks a reconnect behind the user lock held by another onboarding", async () => {
    const { h, srv } = await setup();
    const id = (await callback(srv, "gmail", await begin(srv, "gmail")), h.pg.accounts[0]?.account_id ?? "");
    const first = await begin(srv, "gmail");
    const second = await begin(srv, "gmail");
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // The first transaction stalls right before writing; the second must not get past the user lock meanwhile.
    h.pg.before(/^UPDATE accounts SET credentials = \$3/, async () => {
      order.push("first holds lock");
      await gate;
    });
    const p1 = callback(srv, "gmail", first).then((r) => (order.push("first done"), r));
    await new Promise((r) => setTimeout(r, 30));
    const p2 = callback(srv, "gmail", second).then((r) => (order.push("second done"), r));
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(["first holds lock"]);
    release();
    expect((await Promise.all([p1, p2])).map((r) => r.status)).toEqual([200, 200]);
    expect(order).toEqual(["first holds lock", "first done", "second done"]);
    expect(h.pg.accounts).toHaveLength(1);
    expect(h.pg.accounts[0]?.account_id).toBe(id);
  });
});

it("sets no cookie other than the binding cookie", async () => {
  const { srv } = await setup();
  const b = await begin(srv, "gmail");
  const res = await callback(srv, "gmail", b);
  expect(res.headers.getSetCookie()).toHaveLength(1);
  expect(cookieValue(res, b.cookieName)).toBe("");
});

it.each(["gmail", "m365"] as const)("limits %s write consent to the requested existing mailbox and access", async (provider) => {
  const scope = provider === "gmail"
    ? "openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose"
    : "User.Read Mail.ReadWrite Mail.Send";
  const { h, srv } = await setup({ handler: providerHandler({
    [provider === "gmail" ? GOOGLE_TOKEN : MS_TOKEN]: () => jsonResponse({
      access_token: "synthetic", refresh_token: "synthetic", token_type: "Bearer", expires_in: 3600, scope,
    }),
  }) });
  expect((await callback(srv, provider, await begin(srv, provider))).status).toBe(200);
  const row = h.pg.accounts[0]!;
  expect(row.granted_capabilities).toEqual([]);
  for (const write_access of ["draft", "send"]) {
    const b = await begin(srv, provider, { consent: { account_id: row.account_id, write_access } });
    expect(b.location.searchParams.get("scope")).toContain(provider === "gmail" ? "gmail.compose" : "Mail.ReadWrite");
    expect((await callback(srv, provider, b)).status).toBe(200);
    expect(row.granted_capabilities).toEqual(write_access === "draft" ? ["draft"] : ["draft", "send"]);
    expect(row.send_policy).toBe("draft_only");
  }
  expect((await callback(srv, provider, await begin(srv, provider))).status).toBe(200);
  expect(row.granted_capabilities).toEqual([]);
});

it("denies missing write grants and foreign consent starts", async () => {
  const { h, srv } = await setup();
  await callback(srv, "gmail", await begin(srv, "gmail"));
  const consent = { account_id: h.pg.accounts[0]!.account_id, write_access: "send" };
  await expect(begin(srv, "gmail", { consent, bearer: "bearer-user-2" })).rejects.toThrow("409");
  expect((await callback(srv, "gmail", await begin(srv, "gmail", { consent }))).status).toBe(400);
  expect(h.pg.accounts[0]!.granted_capabilities).toEqual([]);
});

it("requires explicit organize scope, policy and current consent revision", async () => {
  const { h, srv } = await setup({deps:{organizeEnabled:true},handler:providerHandler({
    [MS_TOKEN]:()=>jsonResponse({access_token:"test",refresh_token:"test",token_type:"Bearer",expires_in:3600,
      scope:"User.Read Mail.ReadWrite Mail.Send"}),
  })},{organize:true});
  await callback(srv,"m365",await begin(srv,"m365"));
  const row = h.pg.accounts[0]!;
  const consent = {account_id:row.account_id,write_access:"organize"};
  await expect(begin(srv,"m365",{consent})).rejects.toThrow("409");
  row.organize_enabled = true;
  row.consent_revision = TENANT;
  row.granted_capabilities = ["draft","send"];
  const b = await begin(srv,"m365",{consent});
  expect(b.location.searchParams.get("scope")).toContain("Mail.Send");
  expect((await callback(srv,"m365",b)).status).toBe(200);
  expect(row.granted_capabilities).toEqual(["draft","send","organize"]);
  const stale = await begin(srv,"m365",{consent});
  row.consent_revision = GRAPH_ID;
  row.granted_capabilities = [];
  expect((await callback(srv,"m365",stale)).status).toBe(409);
  expect(row.granted_capabilities).toEqual([]);
});

it("refuses organize without global opt-in or MCP scope", async () => {
  const { h, srv } = await setup();
  const consent = {account_id:"a",write_access:"organize"};
  await expect(begin(srv,"gmail",{consent})).rejects.toThrow("403");
  await expect(h.onboarding.start("user-1","gmail",undefined,{accountId:"a",access:"organize"}))
    .rejects.toMatchObject({code:"not_configured"});
});

it("blocks write starts, previously issued tickets and bound states before exchange", async () => {
  const { randomValue, sha256Hex } = await import("../src/oauth/sessions.js");
  const { h, srv } = await setup({ deps: { readOnly: true } });
  for (const access of ["draft", "send", "organize"] as const) {
    const start = await srv.call("/oauth/gmail/start", { method: "POST",
      headers: { authorization: "Bearer bearer-user-1", "content-type": "application/json" },
      body: JSON.stringify({ account_id: "a", write_access: access }) });
    expect(start.status).toBe(403);
    const record = { userId: "user-1", provider: "gmail" as const, consent: { access, accountId: "a" } };
    const ticket = await h.sessions.createTicket(record);
    await expect(h.onboarding.launch("gmail", ticket)).rejects.toMatchObject({ code: "forbidden" });
    const binding = randomValue();
    const state = await h.sessions.createState({ ...record, bindingHash: sha256Hex(binding), codeVerifier: randomValue() });
    expect(await h.onboarding.callback("gmail", { state, code: "code", providerError: false }, binding))
      .toEqual({ ok: false, code: "forbidden", clearBinding: true });
  }
  expect(h.net.requests).toEqual([]);
  expect(h.pg.accounts).toEqual([]);
});

it("checks mailbox tenants throughout onboarding independently of the bearer identity", async () => {
  const allowed = new Set([TENANT]);
  const { h, srv } = await setup({ deps: { mailboxTenants: allowed } });
  await expect(h.onboarding.start("user-1", "m365", GRAPH_ID)).rejects.toMatchObject({ code: "forbidden" });
  const ticket = new URL(await h.onboarding.start("user-1", "m365", TENANT)).searchParams.get("ticket")!;
  const pending = await begin(srv, "m365");
  allowed.clear();
  await expect(h.onboarding.launch("m365", ticket)).rejects.toMatchObject({ code: "forbidden" });
  expect((await callback(srv, "m365", pending)).status).toBe(403);
  expect(h.net.requests).toEqual([]);
  allowed.add(TENANT);
  expect((await callback(srv, "m365", await begin(srv, "m365"))).status).toBe(200);
  expect((await callback(srv, "gmail", await begin(srv, "gmail"))).status).toBe(200);
});

it("rechecks the fetched Microsoft identity before saving a connection", async () => {
  const allowed = new Set([TENANT]);
  const { h, srv } = await setup({ deps: { mailboxTenants: allowed }, handler: providerHandler({
    "https://graph.microsoft.com/": () => {
      allowed.clear();
      return jsonResponse({ id: GRAPH_ID, mail: "user@example.test" });
    },
  }) });
  expect((await callback(srv, "m365", await begin(srv, "m365"))).status).toBe(403);
  expect(h.pg.accounts).toEqual([]);
});

it("clears local write grants on explicit read-only reconnect even for a broad token", async () => {
  const { h, srv } = await setup({ deps: { readOnly: true }, handler: providerHandler({
    [MS_TOKEN]: () => jsonResponse({ access_token: "access", refresh_token: "refresh", token_type: "Bearer",
      expires_in: 3600, scope: "Mail.ReadWrite Mail.Send User.Read" }),
  }) });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) h.pg.accounts[0]!.granted_capabilities = ["draft","send","organize"];
    expect((await callback(srv, "m365", await begin(srv, "m365"))).status).toBe(200);
    expect(h.pg.accounts[0]?.granted_capabilities).toEqual([]);
  }
});
