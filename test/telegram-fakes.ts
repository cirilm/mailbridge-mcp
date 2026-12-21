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
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

export class FakePg {
  now = NOW;
  users = new Map<string, UserRow>();
  codes = new Map<string, { code_hash: string; created_ms: number; expires_ms: number }>();
  intents = new Map<string, IntentRow>();
  deliveries = new Map<string, DeliveryRow>();
  readonly statements: string[] = [];
  private failures: { match: RegExp; error: Error }[] = [];
  private hooks: { match: RegExp; run: () => void }[] = [];

  addUser(userId: string, telegramId: string | null = null, legacyChat: string | null = null): void {
    this.users.set(userId, { telegram_user_id: telegramId, telegram_chat: telegramId ?? legacyChat });
  }

  addIntent(approvalId: string, userId: string, draftId = "draft-1", status = "pending", ttlMs = 600_000): void {
    this.intents.set(approvalId, { user_id: userId, draft_id: draftId, status, expires_ms: this.now + ttlMs });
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

  pool(): PgPool {
    const fake = this;
    return {
      query: (text: string, params?: unknown[]) => fake.exec(text, params ?? []),
      connect: async () => fake.client(),
    } as unknown as PgPool;
  }

  private client(): unknown {
    let snapshot: { users: Map<string, UserRow>; codes: FakePg["codes"] } | undefined;
    const fake = this;
    return {
      query: async (text: string, params?: unknown[]) => {
        const sql = norm(text);
        if (sql === "BEGIN") {
          snapshot = {
            users: new Map([...fake.users].map(([k, v]) => [k, { ...v }])),
            codes: new Map([...fake.codes].map(([k, v]) => [k, { ...v }])),
          };
          return { rows: [], rowCount: 0 };
        }
        if (sql === "COMMIT") {
          snapshot = undefined;
          return { rows: [], rowCount: 0 };
        }
        if (sql === "ROLLBACK") {
          if (snapshot !== undefined) {
            fake.users = snapshot.users;
            fake.codes = snapshot.codes;
          }
          snapshot = undefined;
          return { rows: [], rowCount: 0 };
        }
        return fake.exec(text, params ?? []);
      },
      release: () => undefined,
    };
  }

  private async exec(text: string, p: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const sql = norm(text);
    this.statements.push(sql);
    const hook = this.hooks.findIndex((h) => h.match.test(sql));
    if (hook >= 0) this.hooks.splice(hook, 1)[0]?.run();
    const failure = this.failures.findIndex((f) => f.match.test(sql));
    if (failure >= 0) throw this.failures.splice(failure, 1)[0]?.error;
    await Promise.resolve();
    const ok = (rows: Record<string, unknown>[] = [], rowCount = rows.length) => ({ rows, rowCount });
    const unique = () => Object.assign(new Error("duplicate key"), { code: "23505" });

    if (sql.startsWith("INSERT INTO telegram_binding_codes")) {
      const [userId, hash] = p as [string, string];
      const user = this.users.get(userId);
      if (user === undefined || user.telegram_user_id !== null) return ok();
      this.codes.set(userId, { code_hash: hash, created_ms: this.now, expires_ms: this.now + 600_000 });
      return ok([{ expires_ms: String(this.now + 600_000) }]);
    }
    if (sql.startsWith("DELETE FROM telegram_binding_codes WHERE code_hash = $1 AND expires_at > clock_timestamp() RETURNING user_id")) {
      const [hash] = p as [string];
      for (const [userId, c] of this.codes) {
        if (c.code_hash === hash && c.expires_ms > this.now) {
          this.codes.delete(userId);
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
      user.telegram_user_id = telegramId;
      user.telegram_chat = telegramId;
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
      if (this.deliveries.has(approvalId)) throw unique();
      if ([...this.deliveries.values()].some((d) => d.chat_id === chatId && d.message_id === messageId)) throw unique();
      const intent = this.intents.get(approvalId);
      const user = this.users.get(userId);
      if (intent?.user_id !== userId || user?.telegram_user_id !== telegramId || user.telegram_chat !== chatId) {
        throw Object.assign(new Error("foreign key"), { code: "23503" });
      }
      this.deliveries.set(approvalId, { user_id: userId, telegram_user_id: telegramId, chat_id: chatId, message_id: messageId, outcome: null, finalized_at: null });
      return ok([], 1);
    }
    if (sql.startsWith("UPDATE telegram_deliveries SET outcome = $2, finalized_at = clock_timestamp() WHERE approval_id = $1 AND finalized_at IS NULL RETURNING chat_id, message_id")) {
      const [approvalId, outcome] = p as [string, string];
      const d = this.deliveries.get(approvalId);
      if (d === undefined || d.finalized_at !== null) return ok();
      d.outcome = outcome;
      d.finalized_at = this.now;
      return ok([{ chat_id: d.chat_id, message_id: d.message_id }]);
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
