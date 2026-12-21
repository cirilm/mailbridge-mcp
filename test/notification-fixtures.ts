/** Synthetic collaborators for the notification engine tests. No real service, credential, mailbox or network is used. */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { vi } from "vitest";
import type { Account, AdapterCredentials } from "../src/adapters/types.js";
import { NotificationStore } from "../src/db/notifications.js";
import { NotificationEngine, type EngineOptions } from "../src/notifications/engine.js";
import type { CredentialProvider, EngineEvent } from "../src/notifications/types.js";

export interface Seen { method: string; url: URL; auth: string | null; body: unknown; headers: Record<string, string> }
type Reply = Response | { status: number; body?: unknown } | Promise<Response | { status: number; body?: unknown }>;
export type Route = (req: Seen) => Reply | undefined;

const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return text; } };

export const respond = (status: number, body?: unknown): Response => new Response(
  body === undefined ? null : JSON.stringify(body), { status, headers: body === undefined ? {} : { "content-type": "application/json" } });

/** A scripted provider network. The first route that answers wins. Unrouted requests fail the test. */
export class FakeNet {
  readonly seen: Seen[] = [];
  readonly routes: Route[] = [];
  unrouted = 0;
  fetchImpl = async (input: string, init: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
    const seen: Seen = {
      method: String(init.method ?? "GET"), url: new URL(input), auth: headers.Authorization ?? null,
      body: typeof init.body === "string" ? parse(init.body) : undefined, headers,
    };
    this.seen.push(seen);
    for (const route of this.routes) {
      const answer = route(seen);
      if (answer === undefined) continue;
      const value = await answer;
      return value instanceof Response ? value : respond(value.status, value.body);
    }
    this.unrouted++;
    return respond(599, { unrouted: true });
  };
  on(match: (r: Seen) => boolean, answer: (r: Seen) => Reply) { this.routes.unshift(r => match(r) ? answer(r) : undefined); }
  count(match: (r: Seen) => boolean) { return this.seen.filter(match).length; }
  reset() { this.seen.length = 0; this.routes.length = 0; this.unrouted = 0; }
}

export const TOKEN = "synthetic-access-token";
export function credentials(extra: (userId: string, account: Account) => AdapterCredentials | Promise<AdapterCredentials> = () => ({ accessToken: TOKEN })) {
  const fn = vi.fn(async (userId: string, account: Account) => extra(userId, account));
  return { credentialsFor: fn } satisfies CredentialProvider & { credentialsFor: typeof fn };
}

export const tenant = "11111111-2222-4333-8444-555555555555";

export async function seed(db: pg.Pool) {
  await db.query(`INSERT INTO users(user_id,email) VALUES('u','u@example.test'),('v','v@example.test')
    ON CONFLICT DO NOTHING`);
}

export async function addAccount(db: pg.Pool, user: string, id: string, provider: "gmail" | "m365" | "imap", address: string) {
  await db.query(`INSERT INTO accounts(user_id,account_id,address,label,credentials,provider,auth_type,granted_capabilities)
    VALUES($1,$2,$3,$3,'test',$4,$5,'{}')`, [user, id, address, provider, provider === "imap" ? "app_password" : "oauth2"]);
  if (provider === "imap") {
    await db.query(`INSERT INTO imap_provisions(user_id,account_id,address,username,host) VALUES($1,$2,$3,$3,'imap.example.test')`, [user, id, address]);
  }
}

export const grantFor = (userId: string) => ({ userId, scopes: ["read", "notify"] });
export const uuid = randomUUID;

// ---------------------------------------------------------------------------
// Engine harness over a real NotificationStore and a private PostgreSQL
// ---------------------------------------------------------------------------
export const flags = { enabled: true, google: true, microsoft: true, imap: true, pollSeconds: 30, batch: 10 };
export const topic = "projects/project-1/topics/mail-topic";
export const hookBase = "https://mail.example.test/webhooks/microsoft";

export async function reset(db: pg.Pool) {
  await db.query(`DELETE FROM accounts; TRUNCATE notification_cleanup, tool_quotas, audit_log CASCADE;
    UPDATE users SET disabled_at=NULL, telegram_user_id=NULL, telegram_chat=NULL`);
  await seed(db);
}

export function harness(db: pg.Pool, over: Partial<EngineOptions> = {}, config: Partial<typeof flags> = {}) {
  const store = new NotificationStore(db, { ...flags, ...config });
  const net = new FakeNet();
  const creds = credentials();
  const events: EngineEvent[] = [];
  const engine = new NotificationEngine({
    repository: store, credentials: creds, fetchImpl: net.fetchImpl, onEvent: e => events.push(e),
    google: { topic }, graph: { notificationBase: hookBase, tenants: async () => tenant }, ...over,
  });
  return { store, net, creds, events, engine };
}

export const optIn = (store: NotificationStore, user: string, account: string, telegram = false) =>
  store.configure(grantFor(user), account, true, telegram);
export const due = (db: pg.Pool) => db.query("UPDATE notification_jobs SET due=now()");
export const jobRow = async (db: pg.Pool, account: string) =>
  (await db.query("SELECT * FROM notification_jobs WHERE account_id=$1", [account])).rows[0];
export const eventIds = async (db: pg.Pool, account: string) =>
  (await db.query("SELECT message_id FROM notification_events WHERE account_id=$1 ORDER BY event_id", [account])).rows.map(r => r.message_id as string);
export const pushRow = async (db: pg.Pool, account: string) =>
  (await db.query("SELECT * FROM notification_push WHERE account_id=$1", [account])).rows[0];
export const iso = (ms: number) => new Date(ms).toISOString();
