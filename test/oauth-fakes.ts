/**
 * Synthetic collaborators for the OAuth tests: Redis, PostgreSQL and the provider network.
 * Nothing here touches a real service, credential or mailbox.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { vi } from "vitest";
import type { FetchFn } from "../src/adapters/read.js";
import { Store } from "../src/db/store.js";
import { OAuthOnboarding } from "../src/oauth/onboarding.js";
import { handleOAuthRequest } from "../src/oauth/routes.js";
import { OAuthSessions } from "../src/oauth/sessions.js";
import type { OAuthClient, OAuthProvider, RedisLike } from "../src/oauth/types.js";

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------

export class FakeRedis implements RedisLike {
  readonly data = new Map<string, { value: string; expiresAt: number }>();
  clock = 1_000_000;
  /** Set to make every command fail like a broken connection. */
  down = false;

  advance(ms: number): void {
    this.clock += ms;
  }

  private live(key: string): { value: string; expiresAt: number } | undefined {
    const e = this.data.get(key);
    if (e !== undefined && e.expiresAt <= this.clock) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }

  async setPx(key: string, value: string, ttlMs: number, onlyIfAbsent: boolean): Promise<boolean> {
    if (this.down) throw new Error("redis down");
    if (onlyIfAbsent && this.live(key) !== undefined) return false;
    this.data.set(key, { value, expiresAt: this.clock + ttlMs });
    return true;
  }

  async getDel(key: string): Promise<string | null> {
    if (this.down) throw new Error("redis down");
    const e = this.live(key);
    this.data.delete(key);
    return e?.value ?? null;
  }

  async delIfEquals(key: string, value: string): Promise<boolean> {
    if (this.down) throw new Error("redis down");
    const e = this.live(key);
    if (e === undefined || e.value !== value) return false;
    this.data.delete(key);
    return true;
  }

  /** Keys currently stored, TTL-aware. */
  keys(prefix = ""): string[] {
    return [...this.data.keys()].filter((k) => this.live(k) !== undefined && k.startsWith(prefix));
  }

  ttlMs(key: string): number | undefined {
    const e = this.live(key);
    return e === undefined ? undefined : e.expiresAt - this.clock;
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------

export interface AccountRow {
  account_id: string;
  user_id: string;
  provider: string;
  address: string;
  label: string;
  mailbox_type: string;
  auth_type: string;
  credentials: string;
  granted_capabilities?: string[];
  consent_revision?: string;
  organize_enabled?: boolean;
  send_policy: string;
  is_default: boolean;
  status: string;
}

interface FakeClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
  release(): void;
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

/**
 * A just-enough PostgreSQL: users, accounts and recipient rules in memory; READ COMMITTED
 * transactions with rollback; `FOR NO KEY UPDATE` / `FOR UPDATE` row locks held until the end of the
 * transaction; and an UPDATE that waits for a row lock and then re-evaluates its WHERE clause, which is
 * the behaviour compare-and-swap depends on. Any statement it does not know throws, so a changed query shows up as a failing test.
 */
export class FakePg {
  users = new Set<string>();
  accounts: AccountRow[] = [];
  recipientRules: { account_id: string; kind: string; pattern: string }[] = [];
  /** token hash -> user id (static MCP bearer tokens). */
  tokens = new Map<string, string>();
  readonly audits: unknown[][] = [];
  readonly statements: string[] = [];
  private userLocks = new Map<string, symbol>();
  private rowLocks = new Map<string, symbol>();
  private waiters: (() => void)[] = [];
  private hooks: { match: RegExp; run: () => Promise<void> }[] = [];
  failNext: RegExp | undefined;

  /** Runs `run` before any statement matching `match` executes (once), to interleave other work. */
  before(match: RegExp, run: () => Promise<void>): void {
    this.hooks.push({ match, run });
  }

  addUser(userId: string): void {
    this.users.add(userId);
  }

  /** Registers a synthetic bearer token for `userId`, stored by hash like the real `mcp_tokens` table. */
  addToken(bearer: string, userId: string): void {
    this.tokens.set(createHash("sha256").update(bearer).digest("hex"), userId);
  }

  seed(row: Partial<AccountRow> & Pick<AccountRow, "account_id" | "user_id" | "provider" | "address" | "credentials">): AccountRow {
    const full: AccountRow = {
      label: row.address,
      mailbox_type: "own",
      auth_type: "oauth2",
      send_policy: "draft_only",
      is_default: false,
      status: "ok",
      ...row,
    };
    this.accounts.push(full);
    return full;
  }

  row(accountId: string): AccountRow | undefined {
    return this.accounts.find((a) => a.account_id === accountId);
  }

  pool(): pg.Pool {
    const run = (text: string, params: unknown[], tx?: Tx) => this.exec(text, params, tx);
    const pool = {
      query: (text: string, params: unknown[] = []) => run(text, params),
      connect: async (): Promise<FakeClient> => {
        const tx: Tx = { id: Symbol("tx"), snapshot: undefined, user: undefined, rows: [] };
        return {
          query: (text: string, params: unknown[] = []) => run(text, params, tx),
          release: () => {
            if (tx.snapshot !== undefined) this.finish(tx, true);
          },
        };
      },
    };
    return pool as unknown as pg.Pool;
  }

  store(): Store {
    return new Store(this.pool());
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private async until(free: () => boolean): Promise<void> {
    while (!free()) await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private finish(tx: Tx, rollback: boolean): void {
    if (rollback && tx.snapshot !== undefined) {
      this.accounts = tx.snapshot;
    }
    for (const [k, v] of this.userLocks) if (v === tx.id) this.userLocks.delete(k);
    for (const [k, v] of this.rowLocks) if (v === tx.id) this.rowLocks.delete(k);
    tx.snapshot = undefined;
    this.wake();
  }

  private async exec(
    text: string,
    p: unknown[],
    tx?: Tx,
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const sql = norm(text);
    this.statements.push(sql);
    const i = this.hooks.findIndex((h) => h.match.test(sql));
    if (i !== -1) {
      const [hook] = this.hooks.splice(i, 1);
      await hook?.run();
    }
    if (this.failNext?.test(sql)) {
      this.failNext = undefined;
      throw new Error("synthetic database failure");
    }
    const ok = (rows: Record<string, unknown>[] = [], rowCount = rows.length) => ({ rows, rowCount });

    if (sql === "BEGIN") {
      if (tx) tx.snapshot = this.accounts.map((a) => ({ ...a }));
      return ok();
    }
    if (sql === "COMMIT") {
      if (tx) this.finish(tx, false);
      return ok();
    }
    if (sql === "ROLLBACK") {
      if (tx) this.finish(tx, true);
      return ok();
    }

    if (sql.startsWith("SELECT user_id, scopes FROM mcp_tokens JOIN users")) {
      const user = this.tokens.get(String(p[0]));
      return ok(user === undefined ? [] : [{ user_id: user, scopes: ["read","draft","send","connect"] }]);
    }

    if (sql === "SELECT * FROM accounts WHERE user_id = $1 ORDER BY is_default DESC, label") {
      const rows = this.accounts
        .filter((r) => r.user_id === p[0])
        .sort((a, b) => Number(b.is_default) - Number(a.is_default) || a.label.localeCompare(b.label));
      return ok(rows.map((r) => ({ ...r })));
    }

    if (sql === "SELECT * FROM accounts WHERE user_id = $1 AND account_id = $2") {
      const a = this.accounts.find((r) => r.user_id === p[0] && r.account_id === p[1]);
      return ok(a ? [{ ...a }] : []);
    }

    if (sql.startsWith("INSERT INTO audit_log(")) {
      this.audits.push([...p]);
      return ok([], 1);
    }

    if (sql === "SELECT credentials FROM accounts WHERE user_id = $1 AND account_id = $2") {
      const a = this.accounts.find((r) => r.user_id === p[0] && r.account_id === p[1]);
      return ok(a ? [{ credentials: a.credentials }] : []);
    }

    if (sql === "SELECT disabled_at FROM identities WHERE user_id=$1 FOR SHARE") return ok();
    if (sql === "SELECT user_id FROM users WHERE user_id = $1 FOR NO KEY UPDATE" ||
        sql === "SELECT user_id FROM users WHERE user_id = $1 AND disabled_at IS NULL FOR UPDATE") {
      const user = String(p[0]);
      if (!this.users.has(user)) return ok();
      const me = tx?.id;
      await this.until(() => {
        const holder = this.userLocks.get(user);
        return holder === undefined || holder === me;
      });
      if (me !== undefined) this.userLocks.set(user, me);
      return ok([{ user_id: user }]);
    }

    if (sql.startsWith("SELECT account_id, provider, mailbox_type, credentials, granted_capabilities, organize_enabled, consent_revision FROM accounts WHERE user_id = $1 AND lower(address) = $2 FOR UPDATE")) {
      const rows = this.accounts.filter((r) => r.user_id === p[0] && r.address.toLowerCase() === p[1]);
      const me = tx?.id;
      for (const r of rows) {
        await this.until(() => {
          const holder = this.rowLocks.get(r.account_id);
          return holder === undefined || holder === me;
        });
        if (me !== undefined) this.rowLocks.set(r.account_id, me);
      }
      return ok(
        rows.map((r) => ({
          account_id: r.account_id,
          provider: r.provider,
          mailbox_type: r.mailbox_type,
          granted_capabilities: r.granted_capabilities,
          consent_revision: r.consent_revision,
          organize_enabled: r.organize_enabled,
          credentials: r.credentials,
        })),
      );
    }

    if (sql === "SELECT count(*)::int AS n FROM accounts WHERE user_id = $1") {
      return ok([{ n: this.accounts.filter((r) => r.user_id === p[0]).length }]);
    }

    if (sql.startsWith("INSERT INTO accounts(account_id, user_id, provider, address, label, mailbox_type, auth_type, credentials, send_policy, is_default, status, granted_capabilities)")) {
      const [account_id, user_id, provider, address, label, credentials, is_default] = p as [string, string, string, string, string, string, boolean];
      if (this.accounts.some((r) => r.user_id === user_id && r.address === address)) throw new Error("unique violation");
      if (is_default && this.accounts.some((r) => r.user_id === user_id && r.is_default)) throw new Error("unique violation");
      this.accounts.push({
        account_id,
        user_id,
        provider,
        address,
        label,
        mailbox_type: "own",
        auth_type: "oauth2",
        credentials,
        granted_capabilities: p[7] as string[],
        send_policy: "draft_only",
        is_default,
        status: "ok",
      });
      return ok([], 1);
    }

    const waitRow = async (accountId: unknown): Promise<void> => {
      await this.until(() => {
        const holder = this.rowLocks.get(String(accountId));
        return holder === undefined || holder === tx?.id;
      });
    };

    if (sql === "UPDATE accounts SET credentials = $3, auth_type = 'oauth2', status = 'ok' WHERE user_id = $1 AND account_id = $2" ||
        sql === "UPDATE accounts SET credentials = $3, auth_type = 'oauth2', status = 'ok', granted_capabilities = $4 WHERE user_id = $1 AND account_id = $2") {
      await waitRow(p[1]);
      const a = this.accounts.find((r) => r.user_id === p[0] && r.account_id === p[1]);
      if (!a) return ok([], 0);
      a.credentials = String(p[2]);
      if (p.length === 4) a.granted_capabilities = p[3] as string[];
      a.auth_type = "oauth2";
      a.status = "ok";
      return ok([], 1);
    }

    if (sql.startsWith("UPDATE accounts SET credentials = $4, granted_capabilities = ARRAY(")) {
      await waitRow(p[1]);
      const a = this.accounts.find((r) => r.user_id === p[0] && r.account_id === p[1] && r.credentials === p[2]);
      if (!a) return ok([], 0);
      a.credentials = String(p[3]);
      a.granted_capabilities = a.granted_capabilities?.filter((g) => (p[4] as string[]).includes(g)) ?? [];
      return ok([], 1);
    }

    if (sql === "UPDATE accounts SET status = 'reauth_required' WHERE user_id = $1 AND account_id = $2 AND credentials = $3") {
      await waitRow(p[1]);
      const a = this.accounts.find((r) => r.user_id === p[0] && r.account_id === p[1] && r.credentials === p[2]);
      if (!a) return ok([], 0);
      a.status = "reauth_required";
      return ok([], 1);
    }

    throw new Error(`FakePg: unknown statement: ${sql}`);
  }
}

interface Tx {
  id: symbol;
  snapshot: AccountRow[] | undefined;
  user: string | undefined;
  rows: unknown[];
}

// ---------------------------------------------------------------------------
// Provider network
// ---------------------------------------------------------------------------

export interface Req {
  url: string;
  method: string;
  headers: Record<string, string>;
  form: Record<string, string> | undefined;
  init: RequestInit;
}

export type Handler = (req: Req) => Response | Promise<Response>;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** One fake network. Records every request exactly as the code under test made it. */
export function network(handler: Handler) {
  const requests: Req[] = [];
  const fetchImpl = vi.fn<FetchFn>(async (url, init) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const form = typeof init.body === "string" ? Object.fromEntries(new URLSearchParams(init.body)) : undefined;
    const req: Req = { url, method: String(init.method), headers, form, init };
    requests.push(req);
    return handler(req);
  });
  return { fetchImpl, requests };
}

/** A fetch that never answers until the request is aborted. */
export function hang(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export const MASTER_KEY = randomBytes(32);
export const ORIGIN = "https://mail.example.test";
export const TENANT = "11111111-2222-3333-4444-555555555555";
export const GRAPH_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
export const CLIENTS: Record<OAuthProvider, OAuthClient> = {
  gmail: { clientId: "google-client-id", clientSecret: "google-client-secret" },
  m365: { clientId: "m365-client-id", clientSecret: "m365-client-secret" },
};

export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
export const MS_TOKEN = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;

/** Plays Google and Microsoft: tokens, identity, rotation. Override pieces per test. */
export function providerHandler(over: Partial<Record<string, (req: Req) => Response | Promise<Response>>> = {}): Handler {
  return (req) => {
    const hit = Object.entries(over).find(([prefix]) => req.url.startsWith(prefix));
    if (hit?.[1]) return hit[1](req);
    if (req.url === GOOGLE_TOKEN) {
      return req.form?.grant_type === "refresh_token"
        ? jsonResponse({ access_token: "g-access-2", expires_in: 3600, token_type: "Bearer", scope: "openid https://www.googleapis.com/auth/gmail.readonly" })
        : jsonResponse({
            access_token: "g-access-1",
            refresh_token: "g-refresh-1",
            expires_in: 3600,
            token_type: "Bearer",
            scope: "openid https://www.googleapis.com/auth/gmail.readonly",
            id_token: "UNVERIFIED.ID.TOKEN",
          });
    }
    if (req.url === MS_TOKEN) {
      return req.form?.grant_type === "refresh_token"
        ? jsonResponse({ access_token: "m-access-2", refresh_token: "m-refresh-2", expires_in: 3600, token_type: "Bearer", scope: "Mail.Read User.Read" })
        : jsonResponse({
            access_token: "m-access-1",
            refresh_token: "m-refresh-1",
            expires_in: 3600,
            token_type: "Bearer",
            scope: "Mail.Read User.Read profile openid email",
          });
    }
    if (req.url === "https://openidconnect.googleapis.com/v1/userinfo") return jsonResponse({ sub: "1234567890", email: "ignored@example.test" });
    if (req.url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") return jsonResponse({ emailAddress: "Alice@Example.test" });
    if (req.url.startsWith("https://graph.microsoft.com/v1.0/me")) {
      return jsonResponse({ id: GRAPH_ID.toUpperCase(), mail: "Bob@Corp.example.test", userPrincipalName: "bob@corp.onmicrosoft.test" });
    }
    return new Response("unexpected", { status: 500 });
  };
}

export interface Harness {
  pg: FakePg;
  store: Store;
  redis: FakeRedis;
  onboarding: OAuthOnboarding;
  sessions: OAuthSessions;
  net: ReturnType<typeof network>;
  logs: { fields: Record<string, unknown>; msg: string }[];
}

export function harness(over: { handler?: Handler; users?: string[]; deps?: Partial<ConstructorParameters<typeof OAuthOnboarding>[0]> } = {}): Harness {
  const pgFake = new FakePg();
  for (const u of over.users ?? ["user-1"]) pgFake.addUser(u);
  const store = pgFake.store();
  const redis = new FakeRedis();
  const sessions = new OAuthSessions(redis);
  const net = network(over.handler ?? providerHandler());
  const onboarding = new OAuthOnboarding({
    origin: ORIGIN,
    clients: CLIENTS,
    sessions,
    store,
    masterKey: MASTER_KEY,
    fetchImpl: net.fetchImpl,
    ...over.deps,
  });
  return { pg: pgFake, store, redis, onboarding, sessions, net, logs: [] };
}

/** Real loopback HTTP server around the real router, so cookies, headers and status codes are exercised end to end. */
export async function serve(h: Harness, users: Record<string, string> = { "bearer-user-1": "user-1" }, extra: { callbackDeadlineMs?: number; organize?: boolean } = {}) {
  const server: Server = createServer((req, res) => {
    void handleOAuthRequest(
      {
        onboarding: h.onboarding,
        authenticate: async (b) => users[b] ? { userId: users[b]!, scopes: extra.organize ? ["connect","organize"] : ["connect"] } : null,
        log: { warn: (fields, msg) => h.logs.push({ fields, msg }) },
        ...extra,
      },
      req,
      res,
    ).then((handled) => {
      if (!handled) res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    async call(path: string, init: RequestInit = {}): Promise<Response> {
      return fetch(base + path, { redirect: "manual", ...init });
    },
  };
}

export function cookieValue(res: Response, name: string): string | undefined {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair?.indexOf("=") ?? -1;
    if (pair !== undefined && pair.slice(0, i) === name) return pair.slice(i + 1);
  }
  return undefined;
}

export type Server_ = Awaited<ReturnType<typeof serve>>;

export interface Begun {
  launchUrl: string;
  location: URL;
  state: string;
  binding: string;
  cookieName: string;
  cookie: string;
}

/** start -> launch for one provider, as a browser would, returning what the callback needs. */
export async function begin(
  srv: Server_,
  provider: OAuthProvider,
  opts: { bearer?: string; tenant?: string; consent?: {account_id: string; write_access: string} } = {},
): Promise<Begun> {
  const start = await srv.call(`/oauth/${provider}/start`, {
    method: "POST",
    headers: { authorization: `Bearer ${opts.bearer ?? "bearer-user-1"}`, "content-type": "application/json" },
    body: provider === "m365" ? JSON.stringify({ tenant: opts.tenant ?? TENANT, ...opts.consent }) : JSON.stringify(opts.consent),
  });
  if (start.status !== 200) throw new Error(`start failed: ${start.status}`);
  const launchUrl = ((await start.json()) as { launch_url: string }).launch_url;
  const u = new URL(launchUrl);
  const launch = await srv.call(u.pathname + u.search);
  if (launch.status !== 302) throw new Error(`launch failed: ${launch.status}`);
  const location = new URL(launch.headers.get("location") ?? "");
  const cookieName = `__Host-mb_oauth_${provider}`;
  const binding = cookieValue(launch, cookieName) ?? "";
  return {
    launchUrl,
    location,
    state: location.searchParams.get("state") ?? "",
    binding,
    cookieName,
    cookie: `${cookieName}=${binding}`,
  };
}

export function callbackPath(provider: OAuthProvider, b: { state: string }, extra = "code=auth-code-1"): string {
  return `/oauth/${provider}/callback?${extra}&state=${b.state}`;
}
