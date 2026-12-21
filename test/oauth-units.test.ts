/** Unit tests for the OAuth building blocks. Synthetic only. */
import { describe, expect, it, vi } from "vitest";
import { assertProviderUrl, getBearerJson, postForm } from "../src/oauth/http.js";
import { publicOrigin } from "../src/oauth/onboarding.js";
import {
  authorizeEndpoint,
  buildAuthorizeUrl,
  hasRequiredScopes,
  normalizeAddress,
  parseTokenResponse,
  tokenEndpoint,
  validateTenant,
} from "../src/oauth/providers.js";
import { redisLike, type RedisClient } from "../src/oauth/redis.js";
import { createOAuthService, oauthClients } from "../src/oauth/service.js";
import { OAuthError, parseOAuthSecret } from "../src/oauth/types.js";
import { FakePg, FakeRedis, MASTER_KEY, TENANT } from "./oauth-fakes.js";
import { encryptCredentials } from "../src/crypto/credentials.js";
import type { Account } from "../src/adapters/types.js";

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof OAuthError ? err.code : "other";
  }
  return "none";
}

function streamOf(chunks: string[], onCancel?: () => void): Response {
  const enc = new TextEncoder();
  let i = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const c = chunks[i++];
        if (c === undefined) controller.close();
        else controller.enqueue(enc.encode(c));
      },
      cancel() {
        onCancel?.();
      },
    }),
    { status: 200 },
  );
}

describe("assertProviderUrl", () => {
  it.each([
    "https://oauth2.googleapis.com/token",
    "https://accounts.google.com/o/oauth2/v2/auth",
    "https://openidconnect.googleapis.com/v1/userinfo",
    "https://gmail.googleapis.com/gmail/v1/users/me/profile",
    `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
    "https://graph.microsoft.com/v1.0/me?$select=id",
  ])("accepts %s", (url) => {
    expect(assertProviderUrl(url).href).toBe(url);
  });

  it.each([
    "http://oauth2.googleapis.com/token",
    "https://evil.test/token",
    "https://oauth2.googleapis.com.evil.test/token",
    "https://user:pw@oauth2.googleapis.com/token",
    "https://oauth2.googleapis.com:8443/token",
    "https://oauth2.googleapis.com/token#x",
    "https://login.microsoftonline.com/a%2fb/oauth2/v2.0/token",
    "//oauth2.googleapis.com/token",
    "javascript:alert(1)",
    "",
  ])("refuses %s", (url) => {
    expect(() => assertProviderUrl(url)).toThrow(OAuthError);
  });
});

describe("outbound requests", () => {
  const url = "https://oauth2.googleapis.com/token";

  it("sends form posts with redirect:error, no credentials, no cache and an abort signal", async () => {
    const fetchImpl = vi.fn(async (_u: string, _i: RequestInit) => new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    const res = await postForm(url, { a: "b c" }, { fetchImpl });
    expect(res).toEqual({ status: 200, json: { ok: 1 } });
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit;
    expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store", credentials: "omit", body: "a=b+c" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("makes no request for an aborted signal or a disallowed host", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}"));
    const ctl = new AbortController();
    ctl.abort();
    expect(await code(postForm(url, {}, { fetchImpl, signal: ctl.signal }))).toBe("provider_error");
    expect(await code(postForm("https://evil.test/token", {}, { fetchImpl }))).toBe("provider_error");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats redirects, a rejecting fetch and a bad status of a GET as provider_error", async () => {
    expect(await code(postForm(url, {}, { fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.test" } }) }))).toBe("provider_error");
    expect(await code(postForm(url, {}, { fetchImpl: async () => { throw new TypeError("redirect mode is set to error"); } }))).toBe("provider_error");
    expect(await code(getBearerJson(url, "t", { fetchImpl: async () => new Response("{}", { status: 401 }) }))).toBe("provider_error");
  });

  it("caps a streamed body, cancels it, and rejects an oversize content-length without reading", async () => {
    let cancelled = false;
    const big = streamOf(["x".repeat(600), "x".repeat(600), "x".repeat(600)], () => (cancelled = true));
    expect(await code(postForm(url, {}, { fetchImpl: async () => big, maxBytes: 1000 }))).toBe("provider_error");
    expect(cancelled).toBe(true);
    const declared = new Response("{}", { headers: { "content-length": "999999" } });
    expect(await code(postForm(url, {}, { fetchImpl: async () => declared, maxBytes: 1000 }))).toBe("provider_error");
  });

  it("applies the deadline to a slow body as well as to the headers", async () => {
    let cancelled = false;
    const slow = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("{"));
        },
        pull: () => new Promise(() => undefined),
        cancel() {
          cancelled = true;
        },
      }),
    );
    const started = Date.now();
    expect(await code(postForm(url, {}, { fetchImpl: async () => slow, deadlineMs: 30 }))).toBe("provider_error");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(cancelled).toBe(true);
  });

  it("aborts an in-flight request when the caller signal fires", async () => {
    const ctl = new AbortController();
    let seen: AbortSignal | null | undefined;
    const p = postForm(url, {}, { signal: ctl.signal, fetchImpl: (_u, init) => ((seen = init.signal), new Promise(() => undefined)) });
    ctl.abort();
    expect(await code(p)).toBe("provider_error");
    expect(seen?.aborted).toBe(true);
  });

  it("returns non-2xx statuses of POSTs with parsed JSON when there is one, and rejects a 2xx that is not JSON", async () => {
    expect(await postForm(url, {}, { fetchImpl: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }) })).toEqual({
      status: 400,
      json: { error: "invalid_grant" },
    });
    expect(await postForm(url, {}, { fetchImpl: async () => new Response("<html>", { status: 502 }) })).toEqual({ status: 502, json: undefined });
    expect(await code(postForm(url, {}, { fetchImpl: async () => new Response("<html>", { status: 200 }) }))).toBe("provider_error");
    expect(await code(postForm(url, {}, { fetchImpl: async () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }) }))).toBe("provider_error");
  });

  it("errors carry only a fixed message", async () => {
    try {
      await postForm(url, { client_secret: "SECRET" }, { fetchImpl: async () => { throw new Error("leaks https://oauth2.googleapis.com/token?client_secret=SECRET"); } });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain("SECRET");
      expect(String(err)).not.toContain("googleapis");
    }
  });
});

describe("providers", () => {
  it("validates tenants as GUIDs only", () => {
    expect(validateTenant(TENANT.toUpperCase())).toBe(TENANT);
    for (const bad of ["common", "organizations", "consumers", "contoso.com", `${TENANT}x`, "", 5, undefined, null, `${TENANT}\n`]) {
      expect(() => validateTenant(bad)).toThrow(OAuthError);
    }
  });

  it("builds fixed endpoints and refuses a bad tenant", () => {
    expect(tokenEndpoint("gmail")).toBe("https://oauth2.googleapis.com/token");
    expect(authorizeEndpoint("gmail")).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(tokenEndpoint("m365", TENANT)).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(() => tokenEndpoint("m365")).toThrow(OAuthError);
    expect(() => tokenEndpoint("m365", "common")).toThrow(OAuthError);
    expect(() => authorizeEndpoint("m365", "../x")).toThrow(OAuthError);
  });

  it("builds authorize URLs with PKCE and the right provider parameters", () => {
    const p = { clientId: "c", redirectUri: "https://x.test/cb", state: "s", codeChallenge: "ch", tenant: TENANT };
    const g = new URL(buildAuthorizeUrl("gmail", p)).searchParams;
    expect(g.get("access_type")).toBe("offline");
    expect(g.get("response_mode")).toBeNull();
    const m = new URL(buildAuthorizeUrl("m365", p)).searchParams;
    expect(m.get("response_mode")).toBe("query");
    expect(m.get("access_type")).toBeNull();
    for (const q of [g, m]) {
      expect(q.get("code_challenge")).toBe("ch");
      expect(q.get("code_challenge_method")).toBe("S256");
    }
  });

  it("checks granted scopes", () => {
    expect(hasRequiredScopes("gmail", ["openid", "https://www.googleapis.com/auth/gmail.readonly"])).toBe(true);
    expect(hasRequiredScopes("gmail", ["https://www.googleapis.com/auth/gmail.readonly"])).toBe(false);
    expect(hasRequiredScopes("gmail", ["openid", "https://www.googleapis.com/auth/gmail.send"])).toBe(false);
    expect(hasRequiredScopes("m365", ["Mail.Read", "User.Read", "profile"])).toBe(true);
    expect(hasRequiredScopes("m365", ["https://graph.microsoft.com/Mail.Read", "https://graph.microsoft.com/User.Read"])).toBe(true);
    expect(hasRequiredScopes("m365", ["Mail.Read"])).toBe(false);
  });

  it("validates token responses", () => {
    const ok = { access_token: "a", token_type: "bearer", expires_in: 3600, refresh_token: "r", scope: "x y" };
    expect(parseTokenResponse(ok, 1000)).toEqual({ accessToken: "a", refreshToken: "r", expiresAt: 1000 + 3_600_000, scopes: ["x", "y"] });
    for (const bad of [
      null,
      [],
      { ...ok, token_type: "mac" },
      { ...ok, access_token: "" },
      { ...ok, access_token: "a b" },
      { ...ok, access_token: "é" },
      { ...ok, expires_in: 5 },
      { ...ok, expires_in: 1e9 },
      { ...ok, expires_in: 3600.5 },
      { ...ok, refresh_token: 7 },
    ]) {
      expect(() => parseTokenResponse(bad, 0)).toThrow(OAuthError);
    }
  });

  it("normalizes mailbox addresses", () => {
    expect(normalizeAddress("Alice@Example.TEST")).toBe("alice@example.test");
    for (const bad of ["alice", "a@b", "a b@example.test", "<a@example.test>", 'a"@example.test', "a@exa mple.test", "", 5, null, `${"a".repeat(300)}@example.test`]) {
      expect(normalizeAddress(bad)).toBeUndefined();
    }
  });

  it("reads OAuth records strictly", () => {
    const base = { kind: "oauth2", provider: "gmail", subject: "s", accessToken: "a", refreshToken: "r", expiresAt: 1 };
    expect(parseOAuthSecret(base)).toEqual(base);
    expect(parseOAuthSecret({ ...base, provider: "m365", tenant: TENANT })).toMatchObject({ tenant: TENANT });
    for (const bad of [
      { accessToken: "legacy" },
      { ...base, provider: "m365" },
      { ...base, provider: "m365", tenant: "common" },
      { ...base, tenant: TENANT },
      { ...base, refreshToken: "" },
      { ...base, expiresAt: "1" },
      { ...base, subject: "" },
      { ...base, kind: "oauth" },
      null,
      "x",
    ]) {
      expect(parseOAuthSecret(bad)).toBeUndefined();
    }
  });
});

describe("publicOrigin", () => {
  it("accepts https origins and loopback http, and rejects everything else", () => {
    expect(publicOrigin("https://mail.example.test")).toBe("https://mail.example.test");
    expect(publicOrigin("https://mail.example.test:8443/")).toBe("https://mail.example.test:8443");
    expect(publicOrigin("http://localhost:8080")).toBe("http://localhost:8080");
    expect(publicOrigin("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
    for (const bad of ["http://mail.example.test", "https://mail.example.test/app", "https://mail.example.test/?x=1", "https://u:p@mail.example.test", "ftp://x.test", "nope"]) {
      expect(() => publicOrigin(bad), bad).toThrow();
    }
  });
});

describe("redis adapter", () => {
  it("maps each operation to one atomic Redis command", async () => {
    const calls: unknown[][] = [];
    const client = {
      set: async (...a: unknown[]) => (calls.push(["set", ...a]), calls.length === 2 ? null : "OK"),
      getdel: async (...a: unknown[]) => (calls.push(["getdel", ...a]), "v"),
      eval: async (...a: unknown[]) => (calls.push(["eval", ...a]), 1),
    } as unknown as RedisClient;
    const r = redisLike(client);
    expect(await r.setPx("k", "v", 100, true)).toBe(true);
    expect(await r.setPx("k", "v", 100, true)).toBe(false);
    expect(await r.setPx("k", "v", 100, false)).toBe(true);
    expect(await r.getDel("k")).toBe("v");
    expect(await r.delIfEquals("k", "owner")).toBe(true);
    expect(calls[0]).toEqual(["set", "k", "v", "PX", 100, "NX"]);
    expect(calls[2]).toEqual(["set", "k", "v", "PX", 100]);
    expect(calls[3]).toEqual(["getdel", "k"]);
    const evalCall = calls[4] as [string, string, number, string, string];
    expect(evalCall.slice(2)).toEqual([1, "k", "owner"]);
    expect(evalCall[1]).toContain('redis.call("get", KEYS[1]) == ARGV[1]');
    expect(evalCall[1]).toContain('redis.call("del", KEYS[1])');
  });
});

describe("service wiring", () => {
  const config = {
    PUBLIC_URL: "https://mail.example.test",
    GOOGLE_CLIENT_ID: "gid",
    GOOGLE_CLIENT_SECRET: "gsecret",
    M365_CLIENT_ID: undefined,
    M365_CLIENT_SECRET: "only-secret",
  };

  it("configures a provider only when both id and secret are set", () => {
    expect(Object.keys(oauthClients(config))).toEqual(["gmail"]);
    expect(Object.keys(oauthClients({ ...config, M365_CLIENT_ID: "mid" }))).toEqual(["gmail", "m365"]);
  });

  it("disables the routes, but not credential lookup, when PUBLIC_URL cannot carry callbacks", async () => {
    const pg = new FakePg();
    pg.addUser("user-1");
    pg.seed({ account_id: "a1", user_id: "user-1", provider: "gmail", address: "a@example.test", credentials: encryptCredentials(MASTER_KEY, "a1", { accessToken: "legacy" }) });
    const warn = vi.fn();
    const svc = createOAuthService({
      auth: { authenticate: async () => null, challenge: "Bearer", policy: undefined },
      config: { ...config, PUBLIC_URL: "http://mail.example.test/app" },
      store: Object.assign(pg.store(), {}),
      redis: new FakeRedis(),
      masterKey: MASTER_KEY,
      log: { warn },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const handled = await svc.handle({ url: "/oauth/gmail/start", method: "POST", headers: {} } as never, {} as never);
    expect(handled).toBe(false);
    const account = { accountId: "a1" } as Account;
    expect(await svc.credentials.credentialsFor("user-1", account)).toEqual({ accessToken: "legacy" });
  });
});
