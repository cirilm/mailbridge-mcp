/**
 * Short-lived, single-use Redis records for the browser flow.
 *
 * - Launch ticket (120 s): created by the authenticated `POST /oauth/{provider}/start`, tied to user
 *   and provider, consumed by `GET /oauth/{provider}/launch`.
 * - Authorization state (10 min): tied to provider, user, the browser binding cookie, and the PKCE
 *   verifier, consumed by `GET /oauth/{provider}/callback`.
 *
 * Both are looked up by the SHA-256 of the random value, so a Redis dump holds nothing that can be
 * replayed. Consumption is `GETDEL`: the first caller gets the record, every later caller gets null.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isGuid, isOAuthProvider, type OAuthProvider, type RedisLike } from "./types.js";

export const TICKET_TTL_MS = 120_000;
export const STATE_TTL_MS = 600_000;

const KEY_PREFIX = "mailbridge:oauth:";
/** 32 random bytes as base64url. */
export const RANDOM_VALUE = /^[A-Za-z0-9_-]{43}$/;

export function randomValue(): string {
  return randomBytes(32).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Constant-time comparison of two lower-case hex SHA-256 strings. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export interface WriteConsent {
  accountId: string;
  access: "draft" | "send" | "organize";
  revision?: string;
}

export function writeConsent(accountId: unknown, access: unknown): WriteConsent | undefined {
  if (typeof accountId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(accountId)) return;
  if (access === "draft" || access === "send" || access === "organize") return { accountId, access };
}

export interface TicketRecord {
  consent?: WriteConsent;
  userId: string;
  provider: OAuthProvider;
  /** Microsoft tenant GUID; absent for Gmail. */
  tenant?: string;
}

export interface StateRecord extends TicketRecord {
  /** SHA-256 hex of the browser binding cookie value. */
  bindingHash: string;
  codeVerifier: string;
}

function parseBase(value: unknown): TicketRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.userId !== "string" || v.userId === "" || v.userId.length > 256) return undefined;
  if (!isOAuthProvider(v.provider)) return undefined;
  const base: TicketRecord = { userId: v.userId, provider: v.provider };
  if (v.consent !== undefined) {
    if (!v.consent || typeof v.consent !== "object") return;
    const c = v.consent as Record<string, unknown>;
    base.consent = writeConsent(c.accountId, c.access);
    if (!base.consent) return;
    if (c.revision !== undefined) {
      if (typeof c.revision !== "string" || !isGuid(c.revision)) return;
      base.consent.revision = c.revision;
    }
  }
  if (v.provider === "m365") {
    if (!isGuid(v.tenant)) return undefined;
    base.tenant = v.tenant;
  } else if (v.tenant !== undefined) {
    return undefined;
  }
  return base;
}

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export class OAuthSessions {
  constructor(private readonly redis: RedisLike) {}

  private key(kind: "ticket" | "state", value: string): string {
    return `${KEY_PREFIX}${kind}:${sha256Hex(value)}`;
  }

  async createTicket(record: TicketRecord): Promise<string> {
    const ticket = randomValue();
    const stored = await this.redis.setPx(this.key("ticket", ticket), JSON.stringify(record), TICKET_TTL_MS, true);
    if (!stored) throw new Error("ticket collision");
    return ticket;
  }

  /** Single use. Null for anything malformed, unknown, expired or already consumed. */
  async consumeTicket(ticket: string): Promise<TicketRecord | null> {
    if (!RANDOM_VALUE.test(ticket)) return null;
    return parseBase(parseJson(await this.redis.getDel(this.key("ticket", ticket)))) ?? null;
  }

  async createState(record: StateRecord): Promise<string> {
    const state = randomValue();
    const stored = await this.redis.setPx(this.key("state", state), JSON.stringify(record), STATE_TTL_MS, true);
    if (!stored) throw new Error("state collision");
    return state;
  }

  /** Single use, also when the attempt later fails. Null for anything malformed, unknown, expired or already consumed. */
  async consumeState(state: string): Promise<StateRecord | null> {
    if (!RANDOM_VALUE.test(state)) return null;
    const value = parseJson(await this.redis.getDel(this.key("state", state)));
    const base = parseBase(value);
    if (base === undefined) return null;
    const v = value as Record<string, unknown>;
    if (typeof v.bindingHash !== "string" || !/^[0-9a-f]{64}$/.test(v.bindingHash)) return null;
    if (typeof v.codeVerifier !== "string" || !RANDOM_VALUE.test(v.codeVerifier)) return null;
    return { ...base, bindingHash: v.bindingHash, codeVerifier: v.codeVerifier };
  }
}
