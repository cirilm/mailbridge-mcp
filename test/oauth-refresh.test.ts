/**
 * Token refresh: Redis lock, compare-and-swap persistence, races with reconnects, error mapping.
 * Synthetic only: fake Redis, fake PostgreSQL, fake provider network.
 */
import { describe, expect, it, vi } from "vitest";
import { AdapterError } from "../src/adapters/errors.js";
import type { Account } from "../src/adapters/types.js";
import { decryptCredentials, encryptCredentials } from "../src/crypto/credentials.js";
import { CredentialService, REFRESH_LOCK_TTL_MS } from "../src/oauth/refresh.js";
import type { OAuthSecret } from "../src/oauth/types.js";
import {
  CLIENTS,
  GOOGLE_TOKEN,
  GRAPH_ID,
  MASTER_KEY,
  MS_TOKEN,
  TENANT,
  harness,
  hang,
  jsonResponse,
  providerHandler,
  type Harness,
  type Req,
} from "./oauth-fakes.js";

const ID = "acc-1";
const LOCK = `mailbridge:oauth:refresh:${ID}`;

function account(over: Partial<Account> = {}): Account {
  return {
    accountId: ID,
    userId: "user-1",
    provider: "gmail",
    address: "alice@example.test",
    label: "alice",
    mailboxType: "own",
    sendPolicy: "draft_only",
    isDefault: true,
    status: "ok",
    ...over,
  };
}

function gmailSecret(h: Harness, over: Partial<OAuthSecret> = {}): OAuthSecret {
  return {
    kind: "oauth2",
    provider: "gmail",
    subject: "1234567890",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: h.redis.clock - 1000,
    ...over,
  } as OAuthSecret;
}

function m365Secret(h: Harness, over: Partial<OAuthSecret> = {}): OAuthSecret {
  return {
    kind: "oauth2",
    provider: "m365",
    tenant: TENANT,
    subject: `${TENANT}:${GRAPH_ID}`,
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: h.redis.clock - 1000,
    ...over,
  } as OAuthSecret;
}

function seed(h: Harness, secret: object, provider = "gmail", over: Record<string, unknown> = {}) {
  return h.pg.seed({
    account_id: ID,
    user_id: "user-1",
    provider,
    address: "alice@example.test",
    credentials: encryptCredentials(MASTER_KEY, ID, secret),
    is_default: true,
    ...over,
  });
}

function service(h: Harness, over: Partial<ConstructorParameters<typeof CredentialService>[0]> = {}): CredentialService {
  return new CredentialService({
    store: h.store,
    redis: h.redis,
    masterKey: MASTER_KEY,
    clients: CLIENTS,
    fetchImpl: h.net.fetchImpl,
    now: () => h.redis.clock,
    // Short real wait; the simulated clock moves by the requested amount so lock TTLs and deadlines elapse.
    sleep: async (ms) => {
      h.redis.advance(ms);
      await new Promise((r) => setTimeout(r, 1));
    },
    ...over,
  });
}

const stored = (h: Harness): OAuthSecret => decryptCredentials<OAuthSecret>(MASTER_KEY, ID, h.pg.row(ID)?.credentials ?? "");
const tokenRequests = (h: Harness) => h.net.requests.filter((r) => r.url === GOOGLE_TOKEN || r.url === MS_TOKEN);

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a failure");
}

describe("records that need no refresh", () => {
  it("returns a still-valid OAuth access token without any provider or Redis call, and never the refresh token", async () => {
    const h = harness();
    seed(h, gmailSecret(h, { expiresAt: h.redis.clock + 10 * 60_000 }));
    const creds = await service(h).credentialsFor("user-1", account());
    expect(creds).toEqual({ accessToken: "old-access" });
    expect(h.net.requests).toEqual([]);
    expect(h.redis.keys()).toEqual([]);
  });

  it("returns legacy access-only and IMAP records exactly as stored", async () => {
    const h = harness();
    seed(h, { accessToken: "legacy-token" });
    const svc = service(h);
    expect(await svc.credentialsFor("user-1", account())).toEqual({ accessToken: "legacy-token" });
    const imap = { username: "alice", imapPassword: "pw", host: "imap.example.test", port: 993, smtpHost: "smtp.example.test", smtpPort: 587 };
    h.pg.row(ID)!.credentials = encryptCredentials(MASTER_KEY, ID, imap);
    expect(await svc.credentialsFor("user-1", account())).toEqual(imap);
    expect(h.net.requests).toEqual([]);
    expect(h.redis.keys()).toEqual([]);
  });

  it("does not hand out a malformed record that claims to be OAuth", async () => {
    const h = harness();
    seed(h, { kind: "oauth2", provider: "gmail", subject: "s", accessToken: "x", refreshToken: "secret-refresh" });
    const err = await failure(service(h).credentialsFor("user-1", account()));
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain("secret-refresh");
    expect(h.net.requests).toEqual([]);
  });

  it("keeps the existing behaviour for missing credentials and for another user's account", async () => {
    const h = harness({ users: ["user-1", "user-2"] });
    seed(h, gmailSecret(h, { expiresAt: h.redis.clock + 600_000 }));
    const svc = service(h);
    await expect(svc.credentialsFor("user-2", account({ userId: "user-2" }))).rejects.toThrow("Credentials missing");
    await expect(svc.credentialsFor("user-1", account({ accountId: "nope" }))).rejects.toThrow("Credentials missing");
  });
});

describe("refresh", () => {
  it("exchanges the refresh token, persists the result with compare-and-swap, and returns only the access token", async () => {
    const h = harness();
    const row = seed(h, gmailSecret(h));
    const before = row.credentials;
    const creds = await service(h).credentialsFor("user-1", account());
    expect(creds).toEqual({ accessToken: "g-access-2" });
    const [req] = tokenRequests(h);
    expect(req?.method).toBe("POST");
    expect(req?.form).toEqual({
      grant_type: "refresh_token",
      client_id: "google-client-id",
      client_secret: "google-client-secret",
      refresh_token: "old-refresh",
    });
    expect(req?.init.redirect).toBe("error");
    expect(h.pg.row(ID)?.credentials).not.toBe(before);
    expect(stored(h)).toMatchObject({ accessToken: "g-access-2", refreshToken: "old-refresh", subject: "1234567890", provider: "gmail" });
    expect(stored(h).expiresAt).toBe(h.redis.clock + 3600_000);
    expect(h.redis.keys()).toEqual([]);
    // The statement is a user- and account-scoped compare-and-swap on the exact old blob.
    expect(h.pg.statements).toContainEqual(expect.stringContaining("WHERE user_id = $1 AND account_id = $2 AND credentials = $3"));
  });

  it("persists a rotated refresh token before the new access token is used", async () => {
    const h = harness();
    seed(h, m365Secret(h), "m365");
    const svc = service(h);
    const order: string[] = [];
    h.pg.before(/^UPDATE accounts SET credentials = \$4/, async () => {
      order.push("persist");
    });
    const creds = await svc.credentialsFor("user-1", account({ provider: "m365" }));
    order.push("use");
    expect(order).toEqual(["persist", "use"]);
    expect(creds).toEqual({ accessToken: "m-access-2" });
    expect(tokenRequests(h)[0]?.url).toBe(MS_TOKEN);
    expect(stored(h)).toMatchObject({ accessToken: "m-access-2", refreshToken: "m-refresh-2", tenant: TENANT });
  });

  it("never returns the new access token when persisting it fails", async () => {
    const h = harness();
    const row = seed(h, gmailSecret(h));
    const before = row.credentials;
    h.pg.failNext = /^UPDATE accounts SET credentials = \$4/;
    const err = await failure(service(h).credentialsFor("user-1", account()));
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe("provider_error");
    expect(JSON.stringify(err)).not.toContain("g-access-2");
    expect(h.pg.row(ID)?.credentials).toBe(before);
    expect(h.redis.keys()).toEqual([]);
  });

  it("refreshes before expiry, inside the safety margin", async () => {
    const h = harness();
    seed(h, gmailSecret(h, { expiresAt: h.redis.clock + 30_000 }));
    expect(await service(h).credentialsFor("user-1", account())).toEqual({ accessToken: "g-access-2" });
    const h2 = harness();
    seed(h2, gmailSecret(h2, { expiresAt: h2.redis.clock + 120_000 }));
    expect(await service(h2).credentialsFor("user-1", account())).toEqual({ accessToken: "old-access" });
  });
});

describe("lock", () => {
  it("performs one provider refresh for many concurrent callers", async () => {
    const h = harness({
      handler: providerHandler({
        [GOOGLE_TOKEN]: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return jsonResponse({ access_token: "g-access-2", refresh_token: "g-refresh-2", expires_in: 3600, token_type: "Bearer" });
        },
      }),
    });
    seed(h, gmailSecret(h));
    // Waiters share one simulated clock here, so their sleeps must not move it.
    const svc = service(h, { sleep: () => new Promise((r) => setTimeout(r, 2)) });
    const results = await Promise.all(Array.from({ length: 6 }, () => svc.credentialsFor("user-1", account())));
    expect(tokenRequests(h)).toHaveLength(1);
    expect(results.every((c) => c.accessToken === "g-access-2")).toBe(true);
    expect(stored(h).refreshToken).toBe("g-refresh-2");
    expect(h.redis.keys()).toEqual([]);
  });

  it("holds the lock with a TTL while refreshing and releases it afterwards", async () => {
    const h = harness({
      handler: providerHandler({
        [GOOGLE_TOKEN]: (req) => {
          expect(h.redis.ttlMs(LOCK)).toBe(REFRESH_LOCK_TTL_MS);
          expect(h.redis.data.get(LOCK)?.value).toMatch(/^[0-9a-f]{32}$/);
          return jsonResponse({ access_token: "g-access-2", expires_in: 3600, token_type: "Bearer" });
        },
      }),
    });
    seed(h, gmailSecret(h));
    await service(h).credentialsFor("user-1", account());
    expect(h.redis.keys()).toEqual([]);
  });

  it("never releases a lock that now belongs to someone else", async () => {
    const h = harness({
      handler: providerHandler({
        [GOOGLE_TOKEN]: async () => {
          // Our lock expires mid-refresh and another process takes it.
          h.redis.advance(REFRESH_LOCK_TTL_MS + 1);
          await h.redis.setPx(LOCK, "other-owner", 30_000, true);
          return jsonResponse({ access_token: "g-access-2", expires_in: 3600, token_type: "Bearer" });
        },
      }),
    });
    seed(h, gmailSecret(h));
    await service(h).credentialsFor("user-1", account());
    expect(h.redis.data.get(LOCK)?.value).toBe("other-owner");
  });

  it("waits a bounded time for a foreign lock, then fails without touching it or the provider", async () => {
    const h = harness();
    seed(h, gmailSecret(h));
    await h.redis.setPx(LOCK, "other-owner", 10 * 60_000, true);
    const err = await failure(service(h, { waitMs: 2000 }).credentialsFor("user-1", account()));
    expect((err as AdapterError).code).toBe("provider_error");
    expect(h.redis.data.get(LOCK)?.value).toBe("other-owner");
    expect(h.net.requests).toEqual([]);
  });

  it("takes over once the foreign lock expires", async () => {
    const h = harness();
    seed(h, gmailSecret(h));
    await h.redis.setPx(LOCK, "crashed-owner", 1000, true);
    expect(await service(h).credentialsFor("user-1", account())).toEqual({ accessToken: "g-access-2" });
    expect(h.redis.keys()).toEqual([]);
  });

  it("uses a refresh finished by the lock holder instead of refreshing again", async () => {
    const h = harness();
    const row = seed(h, gmailSecret(h));
    await h.redis.setPx(LOCK, "other-owner", 10 * 60_000, true);
    const svc = service(h, {
      sleep: async (ms) => {
        // The holder completes: fresh credentials appear, the lock disappears.
        h.redis.advance(ms);
        row.credentials = encryptCredentials(MASTER_KEY, ID, gmailSecret(h, { accessToken: "holder-access", expiresAt: h.redis.clock + 3600_000 }));
        h.redis.data.delete(LOCK);
      },
    });
    expect(await svc.credentialsFor("user-1", account())).toEqual({ accessToken: "holder-access" });
    expect(h.net.requests).toEqual([]);
  });

  it("re-reads after taking the lock, because the credentials may have changed in between", async () => {
    const h = harness();
    const row = seed(h, gmailSecret(h));
    let reads = 0;
    const store = {
      getAccount: h.store.getAccount.bind(h.store),
      getEncryptedCredentials: async (u: string, a: string) => {
        reads += 1;
        const blob = await h.store.getEncryptedCredentials(u, a);
        if (reads === 1) {
          // Someone refreshes right after our first read.
          row.credentials = encryptCredentials(MASTER_KEY, ID, gmailSecret(h, { accessToken: "newer", expiresAt: h.redis.clock + 3600_000 }));
        }
        return blob;
      },
      replaceCredentials: h.store.replaceCredentials.bind(h.store),
      markReauthRequired: h.store.markReauthRequired.bind(h.store),
    };
    expect(await service(h, { store }).credentialsFor("user-1", account())).toEqual({ accessToken: "newer" });
    expect(h.net.requests).toEqual([]);
    expect(h.redis.keys()).toEqual([]);
  });

  it("fails with a fixed error when Redis is down, but still serves fresh and legacy records", async () => {
    const h = harness();
    seed(h, gmailSecret(h));
    h.redis.down = true;
    const err = await failure(service(h).credentialsFor("user-1", account()));
    expect((err as AdapterError).code).toBe("provider_error");
    expect(String(err)).not.toContain("redis down");
    h.pg.row(ID)!.credentials = encryptCredentials(MASTER_KEY, ID, { accessToken: "legacy" });
    expect(await service(h).credentialsFor("user-1", account())).toEqual({ accessToken: "legacy" });
  });
});

describe("races with reconnect (compare-and-swap)", () => {
  const reconnected = (h: Harness) =>
    encryptCredentials(MASTER_KEY, ID, gmailSecret(h, { accessToken: "reconnected-access", refreshToken: "reconnected-refresh", expiresAt: h.redis.clock + 3600_000 }));

  it("discards a refresh result when a reconnect replaced the credentials meanwhile", async () => {
    const h = harness({
      handler: providerHandler({
        [GOOGLE_TOKEN]: () => {
          const row = h.pg.row(ID)!;
          row.credentials = reconnected(h);
          row.status = "ok";
          return jsonResponse({ access_token: "stale-access", refresh_token: "stale-refresh", expires_in: 3600, token_type: "Bearer" });
        },
      }),
    });
    seed(h, gmailSecret(h));
    const creds = await service(h).credentialsFor("user-1", account());
    expect(creds).toEqual({ accessToken: "reconnected-access" });
    expect(stored(h)).toMatchObject({ accessToken: "reconnected-access", refreshToken: "reconnected-refresh" });
    expect(tokenRequests(h)).toHaveLength(1);
    expect(h.redis.keys()).toEqual([]);
  });

  it("does not let a stale invalid_grant overwrite a reconnect", async () => {
    const h = harness({
      handler: providerHandler({
        [GOOGLE_TOKEN]: () => {
          const row = h.pg.row(ID)!;
          row.credentials = reconnected(h);
          row.status = "ok";
          return jsonResponse({ error: "invalid_grant" }, 400);
        },
      }),
    });
    seed(h, gmailSecret(h), "gmail", { status: "reauth_required" });
    h.pg.row(ID)!.status = "ok";
    const creds = await service(h).credentialsFor("user-1", account());
    expect(creds).toEqual({ accessToken: "reconnected-access" });
    expect(h.pg.row(ID)?.status).toBe("ok");
    expect(stored(h).refreshToken).toBe("reconnected-refresh");
  });

  it("serializes a refresh commit behind an in-flight reconnect transaction", async () => {
    const h = harness();
    seed(h, gmailSecret(h));
    const svc = service(h);

    // Open a reconnect transaction by hand: it locks the user and the account row.
    const pool = h.pg.pool() as unknown as { connect(): Promise<{ query(t: string, p?: unknown[]): Promise<unknown>; release(): void }> };
    const tx = await pool.connect();
    await tx.query("BEGIN");
    await tx.query("SELECT user_id FROM users WHERE user_id = $1 FOR NO KEY UPDATE", ["user-1"]);
    await tx.query("SELECT account_id, provider, mailbox_type, credentials, granted_capabilities, organize_enabled, consent_revision FROM accounts WHERE user_id = $1 AND lower(address) = $2 FOR UPDATE", ["user-1", "alice@example.test"]);

    const pending = svc.credentialsFor("user-1", account());
    await new Promise((r) => setTimeout(r, 30));
    // The refresh request went out, but its CAS is parked behind the row lock.
    expect(tokenRequests(h)).toHaveLength(1);
    await tx.query("UPDATE accounts SET credentials = $3, auth_type = 'oauth2', status = 'ok' WHERE user_id = $1 AND account_id = $2", ["user-1", ID, reconnected(h)]);
    await tx.query("COMMIT");
    tx.release();

    expect(await pending).toEqual({ accessToken: "reconnected-access" });
    expect(stored(h).refreshToken).toBe("reconnected-refresh");
  });
});

describe("provider and ownership checks", () => {
  const valid = (h: Harness) => ({ expiresAt: h.redis.clock + 10 * 60_000 });

  it.each([
    ["a Gmail record on a Microsoft 365 account", "gmail", "m365"],
    ["a Microsoft 365 record on a Gmail account", "m365", "gmail"],
  ] as const)("fails closed for %s, before any token is returned or any request is made", async (_name, recordProvider, rowProvider) => {
    for (const fresh of [true, false]) {
      const h = harness();
      const secret = recordProvider === "gmail" ? gmailSecret(h, fresh ? valid(h) : {}) : m365Secret(h, fresh ? valid(h) : {});
      seed(h, secret, rowProvider);
      const err = await failure(service(h).credentialsFor("user-1", account({ provider: rowProvider })));
      expect(String(err)).toBe("Error: Credentials invalid");
      expect(String(err)).not.toContain("old-");
      expect(h.net.requests).toEqual([]);
      expect(h.redis.keys()).toEqual([]);
    }
  });

  it("fails closed when the caller's account disagrees with the stored one, even with a valid token", async () => {
    const h = harness();
    seed(h, gmailSecret(h, valid(h)));
    const svc = service(h);
    await expect(svc.credentialsFor("user-1", account({ provider: "m365" }))).rejects.toThrow("Credentials invalid");
    await expect(svc.credentialsFor("user-1", account({ mailboxType: "shared" }))).rejects.toThrow("Credentials invalid");
    await expect(svc.credentialsFor("user-1", account({ userId: "user-2" }))).rejects.toThrow("Credentials invalid");
    expect(h.net.requests).toEqual([]);
    // The matching call still works.
    expect(await svc.credentialsFor("user-1", account())).toEqual({ accessToken: "old-access" });
  });

  it("refuses an OAuth record on a shared mailbox row", async () => {
    const h = harness();
    seed(h, gmailSecret(h, valid(h)), "gmail", { mailbox_type: "shared" });
    await expect(service(h).credentialsFor("user-1", account({ mailboxType: "shared" }))).rejects.toThrow("Credentials invalid");
    await expect(service(h).credentialsFor("user-1", account())).rejects.toThrow("Credentials invalid");
    expect(h.net.requests).toEqual([]);
  });

  it("still returns legacy access-only and IMAP records whatever the provider or mailbox type", async () => {
    const h = harness();
    seed(h, { accessToken: "legacy-token" }, "m365", { mailbox_type: "shared", auth_type: "access_token" });
    expect(await service(h).credentialsFor("user-1", account({ provider: "m365", mailboxType: "shared" }))).toEqual({ accessToken: "legacy-token" });
    expect(await service(h).credentialsFor("user-1", account({ provider: "gmail" }))).toEqual({ accessToken: "legacy-token" });
    expect(h.net.requests).toEqual([]);
  });
});

describe("account status is read from the database", () => {
  it("does not trust the caller's copy: a persisted reauth_required stops a refresh the caller thought possible", async () => {
    const h = harness();
    seed(h, gmailSecret(h), "gmail", { status: "reauth_required" });
    const err = await failure(service(h).credentialsFor("user-1", account({ status: "ok" })));
    expect((err as AdapterError).code).toBe("auth_expired");
    expect(h.net.requests).toEqual([]);
    expect(h.redis.keys()).toEqual([]);
  });

  it("does not hand out an access token of an account that needs reauthorization", async () => {
    const h = harness();
    seed(h, gmailSecret(h, { expiresAt: h.redis.clock + 10 * 60_000 }), "gmail", { status: "reauth_required" });
    const err = await failure(service(h).credentialsFor("user-1", account()));
    expect((err as AdapterError).code).toBe("auth_expired");
  });

  it("does not fail on a stale reauth_required copy once the account was reconnected", async () => {
    const h = harness();
    seed(h, gmailSecret(h));
    const creds = await service(h).credentialsFor("user-1", account({ status: "reauth_required" }));
    expect(creds).toEqual({ accessToken: "g-access-2" });
    expect(tokenRequests(h)).toHaveLength(1);
  });

  it("believes a reauth_required status only for the credentials it was read with: a reconnect in between wins", async () => {
    const h = harness();
    const row = seed(h, gmailSecret(h), "gmail", { status: "reauth_required" });
    let reads = 0;
    const store = {
      getAccount: h.store.getAccount.bind(h.store),
      getEncryptedCredentials: async (u: string, a: string) => {
        reads += 1;
        // The status was just read as reauth_required; a reconnect lands before the credentials are read again.
        if (reads === 2) {
          row.credentials = encryptCredentials(MASTER_KEY, ID, gmailSecret(h, { accessToken: "reconnected-access", expiresAt: h.redis.clock + 3600_000 }));
          row.status = "ok";
        }
        return h.store.getEncryptedCredentials(u, a);
      },
      replaceCredentials: h.store.replaceCredentials.bind(h.store),
      markReauthRequired: h.store.markReauthRequired.bind(h.store),
    };
    expect(await service(h, { store }).credentialsFor("user-1", account({ status: "reauth_required" }))).toEqual({ accessToken: "reconnected-access" });
    expect(h.net.requests).toEqual([]);
  });

  it("re-reads the status after taking the lock and never uses a refresh token that was rejected meanwhile", async () => {
    const h = harness();
    const row = seed(h, gmailSecret(h));
    let reads = 0;
    const store = {
      getAccount: async (u: string, a: string) => {
        reads += 1;
        // First read: before the lock. Second read: after it. Another process marks the account in between.
        if (reads === 2) row.status = "reauth_required";
        return h.store.getAccount(u, a);
      },
      getEncryptedCredentials: h.store.getEncryptedCredentials.bind(h.store),
      replaceCredentials: h.store.replaceCredentials.bind(h.store),
      markReauthRequired: h.store.markReauthRequired.bind(h.store),
    };
    const err = await failure(service(h, { store }).credentialsFor("user-1", account()));
    expect((err as AdapterError).code).toBe("auth_expired");
    expect(h.net.requests).toEqual([]);
    expect(h.redis.keys()).toEqual([]);
  });

  it("starts over when the credentials changed under the lock, then believes the status stored with the new ones", async () => {
    const h = harness();
    const row = seed(h, gmailSecret(h));
    let reads = 0;
    const store = {
      getAccount: async (u: string, a: string) => {
        reads += 1;
        if (reads === 2) {
          // After the lock: other processes replaced the credentials and the new ones were rejected right away.
          row.credentials = encryptCredentials(MASTER_KEY, ID, gmailSecret(h, { accessToken: "newer-access" }));
          row.status = "reauth_required";
        }
        return h.store.getAccount(u, a);
      },
      getEncryptedCredentials: h.store.getEncryptedCredentials.bind(h.store),
      replaceCredentials: h.store.replaceCredentials.bind(h.store),
      markReauthRequired: h.store.markReauthRequired.bind(h.store),
    };
    const err = await failure(service(h, { store }).credentialsFor("user-1", account()));
    expect((err as AdapterError).code).toBe("auth_expired");
    expect(h.net.requests).toEqual([]);
    expect(h.redis.keys()).toEqual([]);
  });
});

describe("failures", () => {
  it("maps invalid_grant to auth_expired and marks the account reauth_required, then stops trying", async () => {
    const h = harness({ handler: providerHandler({ [GOOGLE_TOKEN]: () => jsonResponse({ error: "invalid_grant", error_description: "SECRET-DETAIL" }, 400) }) });
    const row = seed(h, gmailSecret(h));
    const before = row.credentials;
    const svc = service(h);
    const err = await failure(svc.credentialsFor("user-1", account()));
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe("auth_expired");
    expect(String(err)).not.toContain("SECRET-DETAIL");
    expect(h.pg.row(ID)?.status).toBe("reauth_required");
    expect(h.pg.row(ID)?.credentials).toBe(before);

    // With the status known, no further provider call is made.
    h.net.requests.length = 0;
    const again = await failure(svc.credentialsFor("user-1", account({ status: "reauth_required" })));
    expect((again as AdapterError).code).toBe("auth_expired");
    expect(h.net.requests).toEqual([]);
  });

  it("recovers after a real reconnect", async () => {
    const h = harness({ handler: providerHandler({ [GOOGLE_TOKEN]: (req) => (req.form?.grant_type === "refresh_token" ? jsonResponse({ error: "invalid_grant" }, 400) : jsonResponse({ access_token: "g-access-1", refresh_token: "g-refresh-1", expires_in: 3600, token_type: "Bearer", scope: "openid https://www.googleapis.com/auth/gmail.readonly" })) }) });
    seed(h, gmailSecret(h));
    const svc = service(h);
    await failure(svc.credentialsFor("user-1", account()));
    expect(h.pg.row(ID)?.status).toBe("reauth_required");

    const ticket = await h.sessions.createTicket({ userId: "user-1", provider: "gmail" });
    const { location, binding } = await h.onboarding.launch("gmail", ticket);
    const result = await h.onboarding.callback("gmail", { code: "c", state: location_state(location), providerError: false }, binding);
    expect(result).toEqual({ ok: true, created: false });
    expect(h.pg.row(ID)?.status).toBe("ok");
    expect(await svc.credentialsFor("user-1", account())).toEqual({ accessToken: "g-access-1" });
  });

  it.each([
    ["rate limiting", () => jsonResponse({ error: "slow_down" }, 429), "rate_limited"],
    ["a server error", () => new Response("<html>SECRET-DETAIL</html>", { status: 503 }), "provider_error"],
    ["an unexpected 400", () => jsonResponse({ error: "invalid_request" }, 400), "provider_error"],
    ["a non-JSON success", () => new Response("nope", { status: 200 }), "provider_error"],
    ["a response without an access token", () => jsonResponse({ token_type: "Bearer", expires_in: 3600 }), "provider_error"],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.test" } }), "provider_error"],
    ["a network error", () => { throw new Error("SECRET-DETAIL"); }, "provider_error"],
  ] as const)("maps %s to %s without leaking provider text, and does not mark the account", async (_name, respond, code) => {
    const h = harness({ handler: providerHandler({ [GOOGLE_TOKEN]: respond }) });
    seed(h, gmailSecret(h));
    const err = await failure(service(h).credentialsFor("user-1", account()));
    expect((err as AdapterError).code).toBe(code);
    expect(String(err)).not.toContain("SECRET-DETAIL");
    expect(h.pg.row(ID)?.status).toBe("ok");
    expect(h.redis.keys()).toEqual([]);
  });

  it("fails a hanging refresh at its deadline and releases the lock", async () => {
    const h = harness({ handler: providerHandler({ [GOOGLE_TOKEN]: (req: Req) => hang(req.init) }) });
    seed(h, gmailSecret(h));
    const err = await failure(service(h, { requestDeadlineMs: 30 }).credentialsFor("user-1", account()));
    expect((err as AdapterError).code).toBe("provider_error");
    expect(h.redis.keys()).toEqual([]);
  });

  it("fails when no client is configured for the provider", async () => {
    const h = harness();
    seed(h, gmailSecret(h));
    const err = await failure(service(h, { clients: { m365: CLIENTS.m365 } }).credentialsFor("user-1", account()));
    expect((err as AdapterError).code).toBe("provider_error");
    expect(h.net.requests).toEqual([]);
  });

  it("refuses to build a token URL from a tampered tenant", async () => {
    const h = harness();
    seed(h, m365Secret(h, { tenant: "evil.test/x" }), "m365");
    const err = await failure(service(h).credentialsFor("user-1", account({ provider: "m365" })));
    expect(err).toBeInstanceOf(Error);
    expect(h.net.requests).toEqual([]);
  });

  it("surfaces a persist failure as a fixed error", async () => {
    const h = harness();
    seed(h, gmailSecret(h));
    const spy = vi.spyOn(h.store, "replaceCredentials").mockRejectedValue(new Error("pg password=hunter2"));
    const err = await failure(service(h).credentialsFor("user-1", account()));
    expect(String(err)).not.toContain("hunter2");
    spy.mockRestore();
  });
});

function location_state(location: string): string {
  return new URL(location).searchParams.get("state") ?? "";
}

it.each([
  ["Mail.ReadWrite Mail.Send", ["organize"], ["organize"]],
  ["Mail.Read", ["organize"], []],
  ["Mail.ReadWrite Mail.Send", ["draft"], ["draft"]],
  ["Mail.ReadWrite", ["draft", "send"], ["draft"]],
  ["Mail.Read", ["draft", "send"], []],
  [undefined, ["draft", "send"], []],
] as const)("atomically intersects existing grants on refresh with %s", async (scope, before, after) => {
  const h = harness({ handler: providerHandler({
    [MS_TOKEN]: () => jsonResponse({ access_token: "synthetic", expires_in: 3600, token_type: "Bearer", scope }),
  }) });
  const row = seed(h, m365Secret(h), "m365", { granted_capabilities: before });
  await service(h).credentialsFor("user-1", account({ provider: "m365" }));
  expect(row.granted_capabilities).toEqual(after);
});

it("never introduces write grants on broad refresh responses or clears still-verified existing grants", async () => {
  for (const existing of [[], ["draft"]]) {
    const h = harness({ handler: providerHandler({
      [MS_TOKEN]: () => jsonResponse({ access_token: "fresh", expires_in: 3600, token_type: "Bearer",
        scope: "Mail.ReadWrite Mail.Send User.Read" }),
    }) });
    seed(h, m365Secret(h), "m365", { granted_capabilities: existing });
    await service(h).credentialsFor("user-1", account({ provider: "m365" }));
    expect(h.pg.row(ID)?.granted_capabilities).toEqual(existing);
  }
});
