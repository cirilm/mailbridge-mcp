/**
 * Synthetic collaborators for the Telegram approval tests: a just-enough PostgreSQL (users, binding codes, send
 * intents and Telegram deliveries, with the 002 constraints that matter) and a recording Bot API transport.
 * Nothing here touches a real service, token, chat or mailbox. Any statement the fake does not know throws, so a
 * changed query shows up as a failing test.
 */
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApprovalDecisionSink } from "../src/telegram/approval.js";
import { LEASE_FINAL_EDIT, RECORD_FINAL, RESCHEDULE_FINAL_EDIT } from "../src/telegram/finalization.js";
import {
  ABANDON_CLAIM,
  LOCK_CLAIM_FOR_RECHECK,
  LOCK_OPEN_CLAIM,
  READ_DELIVERY,
  RECHECK_DELIVERY,
} from "../src/telegram/registration.js";
import { createTelegramApproval, type TelegramApprovalDeps } from "../src/telegram/index.js";
import type { PgPool } from "../src/telegram/pg.js";
import type { TelegramTransport } from "../src/telegram/transport.js";

export const NOW = 1_800_000_000_000;
export const sha256 = (v: string): string => createHash("sha256").update(v).digest("hex");

interface UserRow {
  telegram_user_id: string | null;
  telegram_chat: string | null;
}
interface IntentRow {
  user_id: string;
  account_id: string;
  draft_id: string;
  status: string;
  expires_ms: number;
}
export interface DeliveryRow {
  user_id: string;
  telegram_user_id: string;
  chat_id: string;
  message_id: string;
  outcome: string | null;
  finalized_at: number | null;
  /** Final-edit leases taken so far (default 0) and when the next one may be taken (default: always due), in ms. */
  attempts?: number;
  next_attempt_at?: number;
}

type Undo = () => void;
const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

export class FakePg {
  now = NOW;
  users = new Map<string, UserRow>();
  codes = new Map<string, { code_hash: string; created_ms: number; expires_ms: number }>();
  intents = new Map<string, IntentRow>();
  deliveries = new Map<string, DeliveryRow>();
  /** Approvals whose Telegram prompt has been claimed (`telegram_prompt_claims`), keyed by approval id. */
  claims = new Map<string, { user_id: string; abandoned_at?: number | null }>();
  /** `audit_log` rows written for expiry: `[tool, result]` with the intent they belong to. */
  audit: { approval_id: string; user_id: string; account_id: string; tool: string; result: string }[] = [];
  readonly statements: string[] = [];
  /** The next this-many COMMITs are applied, but their reply is lost: the caller sees a connection error. */
  lostCommitReplies = 0;
  private failures: { match: RegExp; error: Error }[] = [];
  private hooks: { match: RegExp; run: () => void }[] = [];

  addUser(userId: string, telegramId: string | null = null, legacyChat: string | null = null): void {
    this.users.set(userId, { telegram_user_id: telegramId, telegram_chat: telegramId ?? legacyChat });
  }

  addIntent(approvalId: string, userId: string, draftId = "draft-1", status = "pending", ttlMs = 600_000): void {
    this.intents.set(approvalId, { user_id: userId, account_id: `acc-${userId}`, draft_id: draftId, status, expires_ms: this.now + ttlMs });
  }

  /** Makes the next statement matching `match` fail with `error`. */
  failOn(match: RegExp, code?: string): void {
    const error = Object.assign(new Error("synthetic database failure"), code === undefined ? {} : { code });
    this.failures.push({ match, error });
  }

  /** Runs `run` once before the next statement matching `match`. */
  before(match: RegExp, run: () => void): void {
    this.hooks.push({ match, run });
  }

  /** Connections handed out right now, the most at once, and the pool's size limit (default unlimited). */
  inUse = 0;
  peakInUse = 0;
  maxClients = Number.POSITIVE_INFINITY;
  /** Connections released with the destroy flag, which a real pool discards instead of reusing. */
  destroyed = 0;
  private clientWaiters: (() => void)[] = [];

  pool(): PgPool {
    const fake = this;
    return {
      query: async (text: string, params?: unknown[]) => {
        await fake.lease();
        try {
          return await fake.exec(text, params ?? []);
        } finally {
          fake.giveBack();
        }
      },
      connect: async () => {
        await fake.lease();
        return fake.client();
      },
    } as unknown as PgPool;
  }

  private async lease(): Promise<object> {
    while (this.inUse >= this.maxClients) await new Promise<void>((resolve) => this.clientWaiters.push(resolve));
    this.inUse += 1;
    this.peakInUse = Math.max(this.peakInUse, this.inUse);
    return {};
  }

  private giveBack(): void {
    this.inUse -= 1;
    this.clientWaiters.shift()?.();
  }

  /** Writes made inside a transaction record how to undo themselves, so concurrent transactions do not clobber each other. */
  private set<T>(map: Map<string, T>, key: string, value: T, journal?: Undo[]): void {
    const had = map.has(key);
    const prev = map.get(key);
    map.set(key, value);
    journal?.push(() => void (had ? map.set(key, prev as T) : map.delete(key)));
  }

  private del<T>(map: Map<string, T>, key: string, journal?: Undo[]): void {
    const prev = map.get(key);
    if (map.delete(key)) journal?.push(() => void map.set(key, prev as T));
  }

  private patch<T extends object>(row: T, change: Partial<T>, journal?: Undo[]): void {
    const prev = { ...row };
    Object.assign(row, change);
    journal?.push(() => void Object.assign(row, prev));
  }

  private client(): unknown {
    let journal: Undo[] | undefined;
    let savepoint = 0;
    let released = false;
    const fake = this;
    const undoTo = (mark: number) => {
      while (journal !== undefined && journal.length > mark) journal.pop()?.();
    };
    const end = () => {
      journal = undefined;
    };
    return {
      query: async (text: string, params?: unknown[]) => {
        const sql = norm(text);
        fake.statements.push(sql);
        const none = { rows: [], rowCount: 0 };
        if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|ROLLBACK TO SAVEPOINT)\b/.test(sql)) await fake.runFaults(sql);
        if (sql === "BEGIN") {
          journal = [];
          return none;
        }
        if (sql === "COMMIT") {
          end();
          if (fake.lostCommitReplies > 0) {
            fake.lostCommitReplies -= 1;
            throw new Error("synthetic connection lost after COMMIT");
          }
          return none;
        }
        if (sql === "ROLLBACK") {
          undoTo(0);
          end();
          return none;
        }
        if (sql === "SAVEPOINT bind") {
          savepoint = journal?.length ?? 0;
          return none;
        }
        if (sql === "ROLLBACK TO SAVEPOINT bind") {
          undoTo(savepoint);
          return none;
        }
        if (sql.startsWith("SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)")) {
          return { rows: [{}], rowCount: 1 };
        }
        return fake.exec(text, params ?? [], journal, false);
      },
      release: (destroy?: unknown) => {
        if (released) throw new Error("client released twice");
        released = true;
        if (destroy !== undefined && destroy !== false) fake.destroyed += 1;
        // A released connection ends its open transaction, as the real server does.
        undoTo(0);
        end();
        fake.giveBack();
      },
    };
  }

  private async runFaults(sql: string): Promise<void> {
    const hook = this.hooks.findIndex((h) => h.match.test(sql));
    if (hook >= 0) this.hooks.splice(hook, 1)[0]?.run();
    const failure = this.failures.findIndex((f) => f.match.test(sql));
    if (failure >= 0) throw this.failures.splice(failure, 1)[0]?.error;
  }

  private async exec(
    text: string,
    p: unknown[],
    journal?: Undo[],
    record = true,
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const sql = norm(text);
    if (record) this.statements.push(sql);
    await this.runFaults(sql);
    await Promise.resolve();
    const ok = (rows: Record<string, unknown>[] = [], rowCount = rows.length) => ({ rows, rowCount });
    const unique = () => Object.assign(new Error("duplicate key"), { code: "23505" });

    if (sql.startsWith("INSERT INTO telegram_binding_codes")) {
      const [userId, hash] = p as [string, string];
      const user = this.users.get(userId);
      if (user === undefined || user.telegram_user_id !== null) return ok();
      this.set(this.codes, userId, { code_hash: hash, created_ms: this.now, expires_ms: this.now + 600_000 }, journal);
      return ok([{ expires_ms: String(this.now + 600_000) }]);
    }
    if (sql.startsWith("DELETE FROM telegram_binding_codes WHERE code_hash = $1 AND expires_at > clock_timestamp() RETURNING user_id")) {
      const [hash] = p as [string];
      for (const [userId, c] of this.codes) {
        if (c.code_hash === hash && c.expires_ms > this.now) {
          this.del(this.codes, userId, journal);
          return ok([{ user_id: userId }]);
        }
      }
      return ok();
    }
    if (sql.startsWith("UPDATE users SET telegram_user_id = $2, telegram_chat = $2 WHERE user_id = $1 AND telegram_user_id IS NULL AND NOT EXISTS")) {
      const [userId, telegramId] = p as [string, string];
      const user = this.users.get(userId);
      const taken = [...this.users.values()].some((u) => u.telegram_user_id === telegramId);
      if (user === undefined || user.telegram_user_id !== null || taken) return ok([], 0);
      this.patch(user, { telegram_user_id: telegramId, telegram_chat: telegramId }, journal);
      return ok([], 1);
    }
    if (sql.startsWith("SELECT s.status, s.draft_id,")) {
      const [approvalId, userId] = p as [string, string];
      const intent = this.intents.get(approvalId);
      const user = this.users.get(userId);
      if (intent === undefined || intent.user_id !== userId || user === undefined) return ok();
      return ok([
        {
          status: intent.status,
          draft_id: intent.draft_id,
          live: intent.expires_ms > this.now,
          expires_ms: String(intent.expires_ms),
          telegram_user_id: user.telegram_user_id,
          telegram_chat: user.telegram_chat,
        },
      ]);
    }
    if (sql === "SELECT 1 FROM telegram_deliveries WHERE approval_id = $1") {
      return ok(this.deliveries.has(p[0] as string) ? [{ "?column?": 1 }] : []);
    }
    if (sql.startsWith("INSERT INTO telegram_deliveries")) {
      const [approvalId, userId, telegramId, chatId, messageId] = p as string[] as [string, string, string, string, string];
      if (this.deliveries.has(approvalId)) {
        if (sql.includes("ON CONFLICT (approval_id) DO NOTHING RETURNING approval_id")) return ok();
        throw unique();
      }
      if ([...this.deliveries.values()].some((d) => d.chat_id === chatId && d.message_id === messageId)) throw unique();
      const intent = this.intents.get(approvalId);
      const user = this.users.get(userId);
      if (intent?.user_id !== userId || user?.telegram_user_id !== telegramId || user.telegram_chat !== chatId) {
        throw Object.assign(new Error("foreign key"), { code: "23503" });
      }
      this.set(this.deliveries, approvalId, { user_id: userId, telegram_user_id: telegramId, chat_id: chatId, message_id: messageId, outcome: null, finalized_at: null, attempts: 0, next_attempt_at: this.now }, journal);
      return ok([{ approval_id: approvalId }], 1);
    }
    if (sql.startsWith("INSERT INTO telegram_prompt_claims")) {
      const [approvalId, userId] = p as [string, string];
      if (!sql.includes("ON CONFLICT (approval_id) DO NOTHING RETURNING approval_id")) throw new Error(`Unexpected claim statement: ${sql}`);
      if (this.claims.has(approvalId)) return ok();
      if (this.intents.get(approvalId)?.user_id !== userId) throw Object.assign(new Error("foreign key"), { code: "23503" });
      this.set(this.claims, approvalId, { user_id: userId }, journal);
      return ok([{ approval_id: approvalId }], 1);
    }
    if (sql.startsWith("WITH moved AS ( UPDATE send_intents SET status = 'expired' WHERE approval_id = $1 AND user_id = $2 AND status = 'pending' AND expires_at <= clock_timestamp() RETURNING user_id, account_id, status ), audit AS ( INSERT INTO audit_log (user_id, account_id, tool, result) SELECT user_id, account_id, 'send_draft', 'expired' FROM moved ) SELECT status FROM moved")) {
      const [approvalId, userId] = p as [string, string];
      const intent = this.intents.get(approvalId);
      if (intent === undefined || intent.user_id !== userId || intent.status !== "pending" || intent.expires_ms > this.now) return ok();
      // The update and the audit row are one statement: both happen or neither does.
      this.patch(intent, { status: "expired" }, journal);
      this.audit.push({ approval_id: approvalId, user_id: intent.user_id, account_id: intent.account_id, tool: "send_draft", result: "expired" });
      return ok([{ status: "expired" }]);
    }
    if (sql === "SELECT status FROM send_intents WHERE approval_id = $1 AND user_id = $2") {
      const [approvalId, userId] = p as [string, string];
      const intent = this.intents.get(approvalId);
      return intent === undefined || intent.user_id !== userId ? ok() : ok([{ status: intent.status }]);
    }
    if (sql === norm(LOCK_OPEN_CLAIM)) {
      const [approvalId, userId] = p as [string, string];
      const claim = this.claims.get(approvalId);
      const intent = this.intents.get(approvalId);
      if (claim === undefined || claim.user_id !== userId || (claim.abandoned_at ?? null) !== null || intent === undefined) return ok();
      return ok([{ live: intent.status === "pending" && intent.expires_ms > this.now }]);
    }
    if (sql === READ_DELIVERY) {
      const d = this.deliveries.get(p[0] as string);
      return ok(d === undefined ? [] : [{ chat_id: d.chat_id, message_id: d.message_id }]);
    }
    if (sql === norm(LOCK_CLAIM_FOR_RECHECK)) {
      const [approvalId, userId] = p as [string, string];
      const claim = this.claims.get(approvalId);
      if (claim === undefined || claim.user_id !== userId) return ok();
      return ok([{ abandoned: (claim.abandoned_at ?? null) !== null }]);
    }
    if (sql === norm(RECHECK_DELIVERY)) {
      const d = this.deliveries.get(p[0] as string);
      const intent = this.intents.get(p[0] as string);
      if (d === undefined || intent === undefined) return ok();
      return ok([{ chat_id: d.chat_id, message_id: d.message_id, live: intent.status === "pending" && intent.expires_ms > this.now }]);
    }
    if (sql === ABANDON_CLAIM) {
      const claim = this.claims.get(p[0] as string);
      if (claim === undefined || (claim.abandoned_at ?? null) !== null) return ok([], 0);
      this.patch(claim, { abandoned_at: this.now }, journal);
      return ok([], 1);
    }
    if (sql === norm(LEASE_FINAL_EDIT)) {
      const [approvalId, leaseMs] = p as [string, number];
      const d = this.deliveries.get(approvalId);
      const intent = this.intents.get(approvalId);
      if (d === undefined || intent === undefined || intent.user_id !== d.user_id || d.finalized_at !== null) return ok();
      if (!["sent", "rejected", "expired", "failed", "unknown"].includes(intent.status) || (d.next_attempt_at ?? 0) > this.now) return ok();
      this.patch(d, { attempts: (d.attempts ?? 0) + 1, next_attempt_at: this.now + Number(leaseMs) }, journal);
      return ok([{ chat_id: d.chat_id, message_id: d.message_id, attempts: d.attempts, outcome: intent.status === "unknown" ? "failed" : intent.status }]);
    }
    if (sql === norm(RECORD_FINAL)) {
      const [approvalId, outcome] = p as [string, string];
      const d = this.deliveries.get(approvalId);
      if (d === undefined || d.finalized_at !== null) return ok([], 0);
      this.patch(d, { outcome, finalized_at: this.now }, journal);
      return ok([], 1);
    }
    if (sql === norm(RESCHEDULE_FINAL_EDIT)) {
      const [approvalId, attempts, ms] = p as [string, number, number];
      const d = this.deliveries.get(approvalId);
      if (d === undefined || d.finalized_at !== null || (d.attempts ?? 0) !== attempts) return ok([], 0);
      this.patch(d, { next_attempt_at: this.now + Number(ms) }, journal);
      return ok([], 1);
    }
    if (sql.startsWith("SELECT d.user_id, d.telegram_user_id, d.chat_id, d.message_id, d.outcome,")) {
      const [approvalId, chatId, messageId] = p as [string, string, string];
      const d = this.deliveries.get(approvalId);
      if (d === undefined || d.chat_id !== chatId || d.message_id !== messageId) return ok();
      const user = this.users.get(d.user_id);
      const intent = this.intents.get(approvalId);
      if (user === undefined || intent === undefined || intent.user_id !== d.user_id) return ok();
      return ok([
        {
          ...d,
          bound_user_id: user.telegram_user_id,
          bound_chat_id: user.telegram_chat,
          status: intent.status,
          expired: intent.expires_ms <= this.now,
        },
      ]);
    }
    throw new Error(`Unknown statement: ${sql}`);
  }
}

export class FakeTransport implements TelegramTransport {
  readonly sent: { chatId: string; text: string; messageId: string; buttons?: readonly (readonly { text: string; callbackData: string }[])[] }[] = [];
  readonly edits: { chatId: string; messageId: string; text: string }[] = [];
  readonly answers: { callbackQueryId: string; text?: string }[] = [];
  private nextId = 100;
  failSend = false;
  failEdit = false;
  /** When set, `editMessage` rejects with exactly this (a Bot API error shape), instead of the generic failure. */
  editError: unknown;
  failAnswer = false;
  /** Report this chat from `sendMessage` instead of the requested one. */
  landInChat: string | undefined;

  async sendMessage(input: { chatId: string; text: string; buttons?: readonly (readonly { text: string; callbackData: string }[])[] }) {
    if (this.failSend) throw new Error("synthetic telegram failure with details");
    const messageId = String(this.nextId++);
    this.sent.push({ ...input, messageId });
    return { chatId: this.landInChat ?? input.chatId, messageId };
  }
  async editMessage(input: { chatId: string; messageId: string; text: string }) {
    if (this.editError !== undefined) throw this.editError;
    if (this.failEdit) throw new Error("synthetic edit failure");
    this.edits.push(input);
  }
  async answerCallback(input: { callbackQueryId: string; text?: string }) {
    if (this.failAnswer) throw new Error("synthetic answer failure");
    this.answers.push(input);
  }
}

export interface Decision {
  approvalId: string;
  decision: "approve" | "reject";
  telegramUserId: string;
  chatId: string;
  messageId: string;
}

/** Like the real sink: rechecks owner, binding and delivery, then moves a live pending intent. */
export function recordingSink(db: FakePg): ApprovalDecisionSink & { calls: Decision[]; fail: boolean } {
  const calls: Decision[] = [];
  const sink = {
    calls,
    fail: false,
    async onDecision(input: Decision): Promise<void> {
      calls.push(input);
      const d = db.deliveries.get(input.approvalId);
      const intent = db.intents.get(input.approvalId);
      const user = d === undefined ? undefined : db.users.get(d.user_id);
      if (
        sink.fail ||
        d === undefined ||
        intent === undefined ||
        user === undefined ||
        d.telegram_user_id !== input.telegramUserId ||
        d.chat_id !== input.chatId ||
        d.message_id !== input.messageId ||
        user.telegram_user_id !== input.telegramUserId ||
        user.telegram_chat !== input.chatId ||
        intent.status !== "pending" ||
        intent.expires_ms <= db.now
      ) {
        throw new Error("synthetic sink rejection with private detail");
      }
      intent.status = input.decision === "approve" ? "approved" : "rejected";
    },
  };
  return sink;
}

export function makeLog(): { warn(fields: Record<string, unknown>, msg: string): void; lines: string[]; fields: Record<string, unknown>[] } {
  const lines: string[] = [];
  const fields: Record<string, unknown>[] = [];
  return {
    lines,
    fields,
    warn(f, m) {
      fields.push(f);
      lines.push(m);
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export function fakeRequest(
  opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer | (string | Buffer)[]; stall?: boolean },
): IncomingMessage & { destroyed: boolean } {
  const chunks = opts.body === undefined ? [] : Array.isArray(opts.body) ? opts.body : [opts.body];
  const stream = opts.stall === true ? new Readable({ read() {} }) : Readable.from(chunks, { objectMode: false });
  return Object.assign(stream, {
    method: opts.method ?? "POST",
    headers: Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
  }) as unknown as IncomingMessage & { destroyed: boolean };
}

export function fakeResponse(): ServerResponse & { status: number; body: string; headers: Record<string, string> } {
  const res = {
    status: 0,
    body: "",
    headers: {} as Record<string, string>,
    writeHead(status: number, headers: Record<string, string>) {
      res.status = status;
      res.headers = headers;
      return res;
    },
    end(body: string, cb?: () => void) {
      res.body = body;
      cb?.();
      return res;
    },
  };
  return res as unknown as ServerResponse & { status: number; body: string; headers: Record<string, string> };
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

export const SECRET = "synthetic_webhook_secret_0123456789_ABCDEF";
export const OWNER = { user: "user-a", tg: "1001" };
export const OTHER = { user: "user-b", tg: "2002" };

export const requestFor = (approvalId: string, userId = OWNER.user) => ({
  approvalId,
  userId,
  accountLabel: "Work",
  accountAddress: "me@example.test",
  draftId: "draft-1",
  recipients: ["a@example.test", "b@example.test"],
  bccCount: 0,
  subject: "Quarterly plan",
  attachmentNames: ["plan.pdf"],
  expiresAt: NOW + 600_000,
});

/** Two bound users, one pending intent `ap-1` owned by user-a, everything wired with synthetic fakes. */
export function harness(limits: NonNullable<TelegramApprovalDeps["limits"]> = {}, withIntent = true) {
  const db = new FakePg();
  db.addUser(OWNER.user, OWNER.tg);
  db.addUser(OTHER.user, OTHER.tg);
  if (withIntent) db.addIntent("ap-1", OWNER.user);
  const transport = new FakeTransport();
  const sink = recordingSink(db);
  const log = makeLog();
  const tg = createTelegramApproval({ pool: db.pool(), transport, sink, webhookSecret: SECRET, botUsername: "MailBridgeBot", log, limits });
  return { db, transport, sink, log, tg };
}

let updateId = 1;
export function callbackUpdate(over: {
  data?: unknown;
  from?: Record<string, unknown>;
  message?: Record<string, unknown> | null;
  id?: unknown;
}): Record<string, unknown> {
  return {
    update_id: updateId++,
    callback_query: {
      id: over.id ?? `cq-${updateId}`,
      from: over.from ?? { id: Number(OWNER.tg), is_bot: false },
      ...(over.message === null ? {} : { message: over.message ?? { message_id: 100, chat: { id: Number(OWNER.tg), type: "private" } } }),
      data: over.data ?? "a:ap-1",
    },
  };
}

export function startUpdate(text: string, over: { from?: Record<string, unknown>; chat?: Record<string, unknown> } = {}): Record<string, unknown> {
  return {
    update_id: updateId++,
    message: {
      message_id: 7,
      from: over.from ?? { id: 3003, is_bot: false },
      chat: over.chat ?? { id: 3003, type: "private" },
      text,
    },
  };
}
