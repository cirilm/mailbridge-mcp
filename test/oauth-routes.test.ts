/**
 * Start and launch: authentication, one-time ticket, binding cookie, provider redirect.
 * Synthetic only: fake Redis, fake PostgreSQL, fake provider network, loopback HTTP server.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/oauth/sessions.js";
import { CLIENTS, ORIGIN, TENANT, begin, cookieValue, harness, serve, type Harness, type Server_ } from "./oauth-fakes.js";

let srv: Server_ | undefined;
afterEach(async () => {
  await srv?.close();
  srv = undefined;
});

async function setup(over: Parameters<typeof harness>[0] = {}): Promise<{ h: Harness; srv: Server_ }> {
  const h = harness(over);
  srv = await serve(h);
  return { h, srv };
}

const AUTH = { authorization: "Bearer bearer-user-1" };
const JSON_HEADERS = { ...AUTH, "content-type": "application/json" };

describe("POST /oauth/{provider}/start", () => {
  it("requires a known bearer token and stores nothing without one", async () => {
    const { h, srv } = await setup();
    for (const headers of [{} as Record<string, string>, { authorization: "Bearer nope" }, { authorization: "Basic abc" }, { authorization: "Bearer " }]) {
      const res = await srv.call("/oauth/gmail/start", { method: "POST", headers });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      expect(await res.json()).toEqual({ error: "unauthorized", message: "Authentication is required." });
    }
    expect(h.redis.keys()).toEqual([]);
  });

  it("returns a one-time launch URL on this server, never carrying the bearer token", async () => {
    const { h, srv } = await setup();
    const res = await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { launch_url: string; expires_in: number };
    expect(body.expires_in).toBe(120);
    const url = new URL(body.launch_url);
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe("/oauth/gmail/launch");
    expect([...url.searchParams.keys()]).toEqual(["ticket"]);
    expect(body.launch_url).not.toContain("bearer-user-1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    // Redis holds the record under a hash of the ticket for 120 s, tied to user and provider.
    const ticket = url.searchParams.get("ticket") ?? "";
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [key] = h.redis.keys("mailbridge:oauth:ticket:");
    expect(key).toBe(`mailbridge:oauth:ticket:${sha256Hex(ticket)}`);
    expect(key).not.toContain(ticket);
    expect(h.redis.ttlMs(key ?? "")).toBe(120_000);
    expect(JSON.parse(h.redis.data.get(key ?? "")?.value ?? "")).toEqual({ userId: "user-1", provider: "gmail" });
  });

  it("issues a different ticket each time", async () => {
    const { srv } = await setup();
    const a = (await (await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH })).json()) as { launch_url: string };
    const b = (await (await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH })).json()) as { launch_url: string };
    expect(a.launch_url).not.toBe(b.launch_url);
  });

  it("requires a tenant GUID for Microsoft 365 and stores it lower-cased with the ticket", async () => {
    const { h, srv } = await setup();
    const res = await srv.call("/oauth/m365/start", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ tenant: TENANT.toUpperCase() }),
    });
    expect(res.status).toBe(200);
    const [key] = h.redis.keys("mailbridge:oauth:ticket:");
    expect(JSON.parse(h.redis.data.get(key ?? "")?.value ?? "")).toEqual({ userId: "user-1", provider: "m365", tenant: TENANT });
  });

  it.each([
    ["m365", undefined, "no body"],
    ["m365", "{}", "empty object"],
    ["m365", '{"tenant":"common"}', "common"],
    ["m365", '{"tenant":"organizations"}', "organizations"],
    ["m365", '{"tenant":"consumers"}', "consumers"],
    ["m365", '{"tenant":"contoso.onmicrosoft.com"}', "a domain"],
    ["m365", '{"tenant":"00000000-0000-0000-0000-000000000000"}', "the nil GUID"],
    ["m365", `{"tenant":"${TENANT}/evil"}`, "a path"],
    ["m365", `{"tenant":["${TENANT}"]}`, "an array"],
    ["m365", `{"tenant":"${TENANT}","redirect_uri":"https://evil.test"}`, "an extra key"],
    ["m365", "[]", "an array body"],
    ["m365", "not json", "invalid JSON"],
    ["gmail", `{"tenant":"${TENANT}"}`, "a tenant for Gmail"],
    ["gmail", '{"login_hint":"a@b.test"}', "an unknown key for Gmail"],
  ])("rejects %s start with %s (%s)", async (provider, body, _why) => {
    const { h, srv } = await setup();
    const res = await srv.call(`/oauth/${provider}/start`, { method: "POST", headers: JSON_HEADERS, body });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
    expect(h.redis.keys()).toEqual([]);
  });

  it("rejects a body that is not declared as JSON and an oversize body", async () => {
    const { h, srv } = await setup();
    const text = await srv.call("/oauth/m365/start", {
      method: "POST",
      headers: { ...AUTH, "content-type": "text/plain" },
      body: JSON.stringify({ tenant: TENANT }),
    });
    expect(text.status).toBe(400);
    const big = await srv.call("/oauth/m365/start", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ tenant: TENANT, pad: "x".repeat(10_000) }),
    });
    expect(big.status).toBe(400);
    expect(h.redis.keys()).toEqual([]);
  });

  it("answers 503 for a provider without a configured client", async () => {
    const { h, srv } = await setup({ deps: { clients: { m365: CLIENTS.m365 } } });
    const res = await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("not_configured");
    expect(h.redis.keys()).toEqual([]);
  });

  it("fails with a fixed message when Redis is down", async () => {
    const { h, srv } = await setup();
    h.redis.down = true;
    const res = await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal", message: "The request could not be completed." });
    expect(JSON.stringify(h.logs)).not.toContain("redis down");
  });
});

describe("routing", () => {
  it("matches fixed routes only", async () => {
    const { srv } = await setup();
    for (const path of [
      "/oauth/gmail/start/",
      "/oauth/gmail",
      "/oauth/imap/start",
      "/oauth/gmail/other",
      "/oauth/GMAIL/start",
      "/oauth/%67mail/start",
      "/oauth/gmail%2fstart",
    ]) {
      const res = await srv.call(path, { method: "POST", headers: AUTH });
      expect(res.status, path).toBe(404);
    }
  });

  it("answers the wrong method with 405 and an Allow header, and never consumes a ticket for it", async () => {
    const { srv } = await setup();
    const get = await srv.call("/oauth/gmail/start");
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const start = (await (await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH })).json()) as { launch_url: string };
    const path = new URL(start.launch_url).pathname + new URL(start.launch_url).search;
    for (const method of ["HEAD", "POST", "PUT"]) {
      const res = await srv.call(path, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
    }
    expect((await srv.call(path)).status).toBe(302);
  });
});

describe("GET /oauth/{provider}/launch", () => {
  it("redirects Gmail to Google with PKCE S256, state, offline consent and the fixed callback URL", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "gmail");
    const q = b.location.searchParams;
    expect(`${b.location.origin}${b.location.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(q.get("client_id")).toBe(CLIENTS.gmail.clientId);
    expect(q.get("redirect_uri")).toBe(`${ORIGIN}/oauth/gmail/callback`);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly openid");
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toContain("consent");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.has("client_secret")).toBe(false);
    expect(q.has("code_verifier")).toBe(false);

    // The state record is hashed in Redis and bound to user, provider, browser and verifier.
    const key = `mailbridge:oauth:state:${sha256Hex(b.state)}`;
    const rec = JSON.parse(h.redis.data.get(key)?.value ?? "") as Record<string, string>;
    expect(h.redis.ttlMs(key)).toBe(600_000);
    expect(rec.userId).toBe("user-1");
    expect(rec.provider).toBe("gmail");
    expect(rec.bindingHash).toBe(sha256Hex(b.binding));
    expect(createHash("sha256").update(rec.codeVerifier ?? "").digest("base64url")).toBe(q.get("code_challenge"));
    // The binding is independent of every other secret of the flow.
    const ticket = new URL(b.launchUrl).searchParams.get("ticket");
    expect(new Set([b.binding, b.state, rec.codeVerifier, ticket]).size).toBe(4);
    expect(h.redis.keys("mailbridge:oauth:ticket:")).toEqual([]);
  });

  it("redirects Microsoft 365 to the tenant-specific endpoint with query response mode", async () => {
    const { h, srv } = await setup();
    const b = await begin(srv, "m365");
    const q = b.location.searchParams;
    expect(`${b.location.origin}${b.location.pathname}`).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
    expect(q.get("scope")).toBe("Mail.Read User.Read offline_access");
    expect(q.get("response_mode")).toBe("query");
    expect(q.get("redirect_uri")).toBe(`${ORIGIN}/oauth/m365/callback`);
    expect(q.get("code_challenge_method")).toBe("S256");
    const rec = JSON.parse(h.redis.data.get(`mailbridge:oauth:state:${sha256Hex(b.state)}`)?.value ?? "") as Record<string, string>;
    expect(rec.tenant).toBe(TENANT);
  });

  it("sets a __Host- Secure HttpOnly SameSite=Lax cookie and no-store, no-referrer headers", async () => {
    const { srv } = await setup();
    const start = (await (await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH })).json()) as { launch_url: string };
    const u = new URL(start.launch_url);
    const res = await srv.call(u.pathname + u.search);
    expect(res.status).toBe(302);
    const [cookie] = res.headers.getSetCookie();
    expect(cookie).toMatch(/^__Host-mb_oauth_gmail=[A-Za-z0-9_-]{43}; /);
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toMatch(/Domain=/i);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("location")).not.toContain("bearer-user-1");
  });

  it("is single use, also under concurrency", async () => {
    const { srv } = await setup();
    const start = (await (await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH })).json()) as { launch_url: string };
    const u = new URL(start.launch_url);
    const results = await Promise.all(Array.from({ length: 6 }, () => srv.call(u.pathname + u.search)));
    expect(results.filter((r) => r.status === 302)).toHaveLength(1);
    expect(results.filter((r) => r.status === 400)).toHaveLength(5);
    const replay = await srv.call(u.pathname + u.search);
    expect(replay.status).toBe(400);
    expect(replay.headers.get("location")).toBeNull();
    expect(replay.headers.getSetCookie()).toEqual([]);
  });

  it("expires the ticket after 120 seconds", async () => {
    const { h, srv } = await setup();
    const start = (await (await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH })).json()) as { launch_url: string };
    const u = new URL(start.launch_url);
    h.redis.advance(120_001);
    expect((await srv.call(u.pathname + u.search)).status).toBe(400);
  });

  it("refuses a ticket issued for the other provider, and spends it", async () => {
    const { h, srv } = await setup();
    const start = (await (await srv.call("/oauth/m365/start", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ tenant: TENANT }),
    })).json()) as { launch_url: string };
    const ticket = new URL(start.launch_url).searchParams.get("ticket");
    const wrong = await srv.call(`/oauth/gmail/launch?ticket=${ticket}`);
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("location")).toBeNull();
    const right = await srv.call(`/oauth/m365/launch?ticket=${ticket}`);
    expect(right.status).toBe(400);
    expect(h.redis.keys("mailbridge:oauth:state:")).toEqual([]);
  });

  it("rejects malformed, repeated and unknown parameters without spending the ticket", async () => {
    const { srv } = await setup();
    const start = (await (await srv.call("/oauth/gmail/start", { method: "POST", headers: AUTH })).json()) as { launch_url: string };
    const ticket = new URL(start.launch_url).searchParams.get("ticket") ?? "";
    for (const query of [
      "",
      "ticket=",
      "ticket=short",
      `ticket=${ticket}&ticket=${ticket}`,
      `ticket=${ticket}&x=1`,
      `ticket=${ticket}&redirect_uri=https://evil.test`,
      `ticket=${ticket}${"a".repeat(10_000)}`,
    ]) {
      const res = await srv.call(`/oauth/gmail/launch?${query}`);
      expect(res.status, query.slice(0, 40)).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    expect((await srv.call(`/oauth/gmail/launch?ticket=${ticket}`)).status).toBe(302);
  });

  it("does not echo request values in error pages", async () => {
    const { srv } = await setup();
    const res = await srv.call("/oauth/gmail/launch?ticket=<script>alert(1)</script>");
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(text).not.toContain("script");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("has a distinct binding for every launch", async () => {
    const { srv } = await setup();
    const a = await begin(srv, "gmail");
    const b = await begin(srv, "gmail");
    expect(a.binding).not.toBe(b.binding);
    expect(a.state).not.toBe(b.state);
    expect(cookieValue(new Response(null, { headers: { "set-cookie": a.cookie + "; Path=/" } }), a.cookieName)).toBe(a.binding);
  });
});
