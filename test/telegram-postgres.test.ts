/**
 * Real-PostgreSQL concurrency tests for the Telegram module. They are opt-in: without MAILBRIDGE_TEST_PG_SOCKET
 * the whole file is skipped. Run them with `test/with-private-postgres.sh`, which creates a private cluster on a
 * Unix socket, holds only synthetic data and removes everything afterwards.
 *
 * Safety: the host must be a Unix socket directory and the database name must start with `mailbridge_test`. All
 * tables live in a random schema that is dropped at the end, so nothing else in the database is touched.
 */
import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBindingService } from "../src/telegram/binding.js";
import { createTelegramApproval } from "../src/telegram/index.js";
import { finalText, staleText } from "../src/telegram/format.js";
import { FakeTransport, SECRET, callbackUpdate, makeLog, requestFor } from "./telegram-fakes.js";

const socket = process.env.MAILBRIDGE_TEST_PG_SOCKET;
const database = process.env.MAILBRIDGE_TEST_PG_DATABASE ?? "";
const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "db", "migrations");
const schema = `mbtg_${randomBytes(6).toString("hex")}`;

function open(max: number): pg.Pool {
  return new pg.Pool({
    host: socket,
    port: Number(process.env.MAILBRIDGE_TEST_PG_PORT ?? 5432),
    user: process.env.MAILBRIDGE_TEST_PG_USER ?? "mbtest",
    database,
    max,
    options: `-c search_path=${schema}`,
  });
}

/** The query the core's recovery sweep runs, as documented in docs/telegram.md. */
const RECOVERY_SELECT = `SELECT approval_id, CASE WHEN status = 'unknown' THEN 'failed' ELSE status END AS outcome
  FROM send_intents JOIN telegram_deliveries USING (user_id, approval_id)
  WHERE finalized_at IS NULL AND next_attempt_at <= clock_timestamp()
    AND status IN ('sent', 'rejected', 'expired', 'failed', 'unknown')
  ORDER BY next_attempt_at, updated_at LIMIT 100`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noSink = { onDecision: async (): Promise<void> => void Promise.reject(new Error("unused")) };

describe.skipIf(socket === undefined)("Telegram module on a real PostgreSQL", () => {
  let admin: pg.Pool;
  const pools: pg.Pool[] = [];
  const pool = (max = 10): pg.Pool => {
    const p = open(max);
    pools.push(p);
    return p;
  };
  let seq = 0;
  const uid = (): string => `${++seq}`;

  async function user(id: string, telegramId: string | null = null): Promise<void> {
    await admin.query("INSERT INTO users(user_id, email, telegram_user_id, telegram_chat) VALUES ($1, $2, $3, $3)", [id, `${id}@example.test`, telegramId]);
  }

  /** A user with an account and a pending intent that expires `ttlSeconds` from now (default ten minutes). */
  async function intent(approvalId: string, userId: string, ttlSeconds = 600): Promise<void> {
    await admin.query(
      `INSERT INTO accounts(account_id, user_id, provider, address, label, auth_type, credentials)
       VALUES ($1, $2, 'gmail', $3, 'Work', 'oauth2', 'synthetic') ON CONFLICT DO NOTHING`,
      [`acc-${userId}`, userId, `${userId}@example.test`],
    );
    await admin.query(
      `INSERT INTO send_intents(approval_id, user_id, account_id, draft_id, content_hash, idempotency_key, pending_slot, created_at, expires_at)
       SELECT $1, $2, $3, 'draft-1', repeat('a', 64), repeat('b', 64), 1, t.n - (600 - $4::int) * interval '1 second', t.n + $4::int * interval '1 second'
       FROM (SELECT clock_timestamp() AS n) t`,
      [approvalId, userId, `acc-${userId}`, ttlSeconds],
    );
  }

  async function waitForLockWait(): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      const r = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if ((r.rows[0] as { n: number }).n > 0) return;
      await sleep(20);
    }
    throw new Error("no statement started waiting on a lock");
  }

  /** Sessions of this database that sit inside an open transaction (nothing may wait on the network in one). */
  const idleInTransaction = async (): Promise<number> =>
    ((await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")).rows[0] as { n: number }).n;

  const auditRows = async (userId: string): Promise<number> =>
    ((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE user_id = $1 AND tool = 'send_draft' AND result = 'expired'", [userId])).rows[0] as { n: number }).n;

  beforeAll(async () => {
    if (socket === undefined || !socket.startsWith("/")) throw new Error("MAILBRIDGE_TEST_PG_SOCKET must be a Unix socket directory");
    if (!/^mailbridge_test/.test(database)) throw new Error("MAILBRIDGE_TEST_PG_DATABASE must start with mailbridge_test");
    const setup = new pg.Pool({ host: socket, port: Number(process.env.MAILBRIDGE_TEST_PG_PORT ?? 5432), user: process.env.MAILBRIDGE_TEST_PG_USER ?? "mbtest", database, max: 1 });
    try {
      await setup.query(`CREATE SCHEMA ${schema}`);
      const client = await setup.connect();
      try {
        await client.query(`SET search_path TO ${schema}`);
        // Every migration in order, as `npm run migrate` applies them.
        const files = (await readdir(migrations)).filter((f) => f.endsWith(".sql")).sort();
        expect(files).toContain("003_telegram_prompt_claims.sql");
        expect(files).toContain("004_telegram_recovery.sql");
        for (const file of files) await client.query(await readFile(join(migrations, file), "utf8"));
      } finally {
        client.release();
      }
    } finally {
      await setup.end();
    }
    admin = pool(4);
  });

  afterAll(async () => {
    if (socket === undefined) return;
    const cleanup = new pg.Pool({ host: socket, port: Number(process.env.MAILBRIDGE_TEST_PG_PORT ?? 5432), user: process.env.MAILBRIDGE_TEST_PG_USER ?? "mbtest", database, max: 1 });
    await Promise.all(pools.map((p) => p.end()));
    await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await cleanup.end();
  });

  describe("binding", () => {
    const code = async (userId: string): Promise<string> => (await createBindingService(admin).issueCode(userId)).code;
    const sender = (id: string) => ({ userId: id, chatId: id, chatType: "private" });
    const codeRows = async (userId: string): Promise<number> =>
      ((await admin.query("SELECT count(*)::int AS n FROM telegram_binding_codes WHERE user_id = $1", [userId])).rows[0] as { n: number }).n;
    const bound = async (userId: string): Promise<string | null> =>
      ((await admin.query("SELECT telegram_user_id FROM users WHERE user_id = $1", [userId])).rows[0] as { telegram_user_id: string | null }).telegram_user_id;

    it("spends the code of the loser of a race for one Telegram account, which stays unusable", async () => {
      const [winner, loser] = [`w${uid()}`, `l${uid()}`];
      await user(winner);
      await user(loser);
      const loserCode = await code(loser);
      const service = createBindingService(pool());

      // The winner's bind is in flight (uncommitted) when the loser's code is used.
      const other = await admin.connect();
      try {
        await other.query("BEGIN");
        await other.query("UPDATE users SET telegram_user_id = '5001', telegram_chat = '5001' WHERE user_id = $1", [winner]);
        const racing = service.consume(loserCode, sender("5001"));
        await waitForLockWait();
        await other.query("COMMIT");
        expect(await racing).toBe("invalid");
      } finally {
        other.release();
      }
      expect(await bound(winner)).toBe("5001");
      expect(await bound(loser)).toBeNull();
      expect(await codeRows(loser)).toBe(0);
      expect(await service.consume(loserCode, sender("5001"))).toBe("invalid");
      expect(await service.consume(loserCode, sender("5002"))).toBe("invalid");
      expect(await bound(loser)).toBeNull();
    });

    it("still binds when the competing bind rolls back", async () => {
      const [a, b] = [`a${uid()}`, `b${uid()}`];
      await user(a);
      await user(b);
      const bCode = await code(b);
      const other = await admin.connect();
      try {
        await other.query("BEGIN");
        await other.query("UPDATE users SET telegram_user_id = '5003', telegram_chat = '5003' WHERE user_id = $1", [a]);
        const racing = createBindingService(pool()).consume(bCode, sender("5003"));
        await waitForLockWait();
        await other.query("ROLLBACK");
        expect(await racing).toBe("bound");
      } finally {
        other.release();
      }
      expect(await bound(b)).toBe("5003");
      expect(await codeRows(b)).toBe(0);
    });

    it("lets exactly one of many simultaneous binds win and spends every code", async () => {
      const service = createBindingService(pool(20));
      for (let round = 0; round < 12; round += 1) {
        const ids = [uid(), uid(), uid()].map((n) => `r${n}`);
        const telegramId = String(6000 + round);
        await Promise.all(ids.map((id) => user(id)));
        const codes = await Promise.all(ids.map(code));
        const results = await Promise.all(codes.map((c) => service.consume(c, sender(telegramId))));
        expect(results.filter((r) => r === "bound")).toHaveLength(1);
        expect(results.filter((r) => r === "invalid")).toHaveLength(2);
        const owners = (await admin.query("SELECT user_id FROM users WHERE telegram_user_id = $1", [telegramId])).rows;
        expect(owners).toHaveLength(1);
        for (const id of ids) expect(await codeRows(id)).toBe(0);
      }
    });
  });

  describe("approval prompt", () => {
    function wire(p: pg.Pool, transport = new FakeTransport(), delayMs = 0) {
      const send = transport.sendMessage.bind(transport);
      transport.sendMessage = async (input) => {
        await sleep(delayMs);
        return send(input);
      };
      return { transport, tg: createTelegramApproval({ pool: p, transport, sink: noSink, webhookSecret: SECRET, log: makeLog(), limits: { transportTimeoutMs: 2000, handlingTimeoutMs: 2000 } }) };
    }

    const deliveries = async (approvalId: string): Promise<number> =>
      ((await admin.query("SELECT count(*)::int AS n FROM telegram_deliveries WHERE approval_id = $1", [approvalId])).rows[0] as { n: number }).n;

    async function owner(approvalId: string, telegramId: string, ttlSeconds = 600): Promise<string> {
      const id = `o${uid()}`;
      await user(id, telegramId);
      await intent(approvalId, id, ttlSeconds);
      return id;
    }

    const claims = async (approvalId: string): Promise<number> =>
      ((await admin.query("SELECT count(*)::int AS n FROM telegram_prompt_claims WHERE approval_id = $1", [approvalId])).rows[0] as { n: number }).n;

    const outcomes = (results: unknown[]) => results.map((r) => (r instanceof Error ? (r as { code?: string }).code : "ok")).sort();

    it("sends one prompt for three concurrent identical requests: one delivers, the others are not_pending", async () => {
      const userId = await owner("pg-one", "7001");
      const { transport, tg } = wire(pool(10), undefined, 150);
      const results = await Promise.all([1, 2, 3].map(() => tg.channel.requestApproval(requestFor("pg-one", userId)).catch((e: unknown) => e)));
      expect(outcomes(results)).toEqual(["not_pending", "not_pending", "ok"]);
      expect(transport.sent).toHaveLength(1);
      expect(await deliveries("pg-one")).toBe(1);
      expect(await claims("pg-one")).toBe(1);
      expect(transport.edits).toHaveLength(0);
      // Once recorded, a duplicate is idempotent.
      await tg.channel.requestApproval(requestFor("pg-one", userId));
      expect(transport.sent).toHaveLength(1);
      expect(await idleInTransaction()).toBe(0);
    });

    it("holds no pooled connection and no open transaction while Telegram is in flight", async () => {
      const userId = await owner("pg-network", "7002");
      const single = pool(1);
      const { transport, tg } = wire(single, undefined, 400);
      const request = tg.channel.requestApproval(requestFor("pg-network", userId));
      await sleep(150);
      // The send is under way: the claim is committed, the only connection is idle and the pool still serves queries.
      expect(transport.sent).toHaveLength(0);
      expect(await claims("pg-network")).toBe(1);
      expect(single.totalCount).toBe(single.idleCount);
      expect(await idleInTransaction()).toBe(0);
      expect((await single.query("SELECT 1 AS n")).rows).toHaveLength(1);
      await request;
      expect(await deliveries("pg-network")).toBe(1);
      expect(single.totalCount).toBe(single.idleCount);
    });

    it("does not stall a pool with fewer connections than callers", async () => {
      const userId = await owner("pg-small", "7003");
      const small = pool(1);
      const { transport, tg } = wire(small, undefined, 150);
      const results = await Promise.all(Array.from({ length: 6 }, () => tg.channel.requestApproval(requestFor("pg-small", userId)).catch((e: unknown) => e)));
      expect(outcomes(results).filter((r) => r === "ok")).toHaveLength(1);
      expect(transport.sent).toHaveLength(1);
      expect(await deliveries("pg-small")).toBe(1);
      expect(small.totalCount).toBe(small.idleCount);
    }, 15_000);

    it("sends once across replicas that share only the database", async () => {
      const userId = await owner("pg-replicas", "7004");
      const shared = new FakeTransport();
      const replicas = [wire(pool(3), shared, 100), wire(pool(3), shared, 100)];
      const results = await Promise.all([0, 1, 2, 3].map((i) => replicas[i % 2]!.tg.channel.requestApproval(requestFor("pg-replicas", userId)).catch((e: unknown) => e)));
      expect(outcomes(results).filter((r) => r === "ok")).toHaveLength(1);
      expect(shared.sent).toHaveLength(1);
      expect(await deliveries("pg-replicas")).toBe(1);
    });

    it("keeps the claim after a failed send, so a retry sends nothing", async () => {
      const userId = await owner("pg-retry", "7005");
      const { transport, tg } = wire(pool(4), undefined, 20);
      const send = transport.sendMessage.bind(transport);
      let calls = 0;
      transport.sendMessage = async (input) => {
        calls += 1;
        if (calls === 1) throw new Error("synthetic telegram failure");
        return send(input);
      };
      await expect(tg.channel.requestApproval(requestFor("pg-retry", userId))).rejects.toMatchObject({ code: "transport_failed" });
      await expect(tg.channel.requestApproval(requestFor("pg-retry", userId))).rejects.toMatchObject({ code: "not_pending" });
      expect(calls).toBe(1);
      expect(await claims("pg-retry")).toBe(1);
      expect(await deliveries("pg-retry")).toBe(0);
    });

    it("sends once when the send times out with a caller queued behind it, and neutralizes the late message", async () => {
      const userId = await owner("pg-timeout-send", "7006");
      const transport = new FakeTransport();
      let calls = 0;
      let late: (value: { chatId: string; messageId: string }) => void = () => undefined;
      transport.sendMessage = () => {
        calls += 1;
        return new Promise((resolve) => void (late = resolve));
      };
      const tg = createTelegramApproval({ pool: pool(4), transport, sink: noSink, webhookSecret: SECRET, log: makeLog(), limits: { transportTimeoutMs: 100 } });
      const results = await Promise.all([1, 2].map(() => tg.channel.requestApproval(requestFor("pg-timeout-send", userId)).catch((e: unknown) => e)));
      expect(outcomes(results)).toEqual(["not_pending", "transport_failed"]);
      expect(calls).toBe(1);
      expect(await claims("pg-timeout-send")).toBe(1);
      late({ chatId: "7006", messageId: "9001" });
      await sleep(50);
      expect(transport.edits).toEqual([{ chatId: "7006", messageId: "9001", text: staleText() }]);
      // The late message has no delivery row and the claim stays, so the buttons can never be honoured or re-sent.
      expect(await deliveries("pg-timeout-send")).toBe(0);
      await expect(tg.channel.requestApproval(requestFor("pg-timeout-send", userId))).rejects.toMatchObject({ code: "not_pending" });
      expect(calls).toBe(1);
      expect(await idleInTransaction()).toBe(0);
    });

    it("answers a lock wait in the claim transaction with the fixed timeout error and sends nothing", async () => {
      const userId = await owner("pg-timeout", "7007");
      const { transport } = wire(pool(4));
      // Another session holds the intent row exclusively; the claim's own lock_timeout ends the wait.
      const holder = await admin.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM send_intents WHERE approval_id = 'pg-timeout' FOR UPDATE");
        const short = createTelegramApproval({ pool: pool(4), transport, sink: noSink, webhookSecret: SECRET, log: makeLog(), limits: { transportTimeoutMs: 100 } });
        const error = await short.channel.requestApproval(requestFor("pg-timeout", userId)).catch((e: Error) => e);
        expect(error).toMatchObject({ code: "timeout" });
        expect(transport.sent).toHaveLength(0);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      expect(await deliveries("pg-timeout")).toBe(0);
      expect(await claims("pg-timeout")).toBe(0);
      // Nothing was left behind, so the approval can still be prompted.
      const { transport: next, tg } = wire(pool(4));
      await tg.channel.requestApproval(requestFor("pg-timeout", userId));
      expect(next.sent).toHaveLength(1);
    });

    describe("telegram_prompt_claims", () => {
      const insert = (approvalId: string, userId: string) => admin.query("INSERT INTO telegram_prompt_claims(approval_id, user_id) VALUES ($1, $2)", [approvalId, userId]);

      it("allows one claim per approval, only for the intent's owner, and disappears with the intent", async () => {
        const userId = await owner("pg-claim", "7008");
        const other = `o${uid()}`;
        await user(other, "7009");
        await expect(insert("pg-claim", other)).rejects.toMatchObject({ code: "23503" });
        await expect(insert("no-such-approval", userId)).rejects.toMatchObject({ code: "23503" });
        await insert("pg-claim", userId);
        await expect(insert("pg-claim", userId)).rejects.toMatchObject({ code: "23505" });
        const row = (await admin.query("SELECT claimed_at IS NOT NULL AS stamped FROM telegram_prompt_claims WHERE approval_id = 'pg-claim'")).rows[0] as { stamped: boolean };
        expect(row.stamped).toBe(true);
        // A pending intent may be deleted; its claim goes with it.
        await admin.query("DELETE FROM send_intents WHERE approval_id = 'pg-claim'");
        expect(await claims("pg-claim")).toBe(0);
      });
    });

    it("closes an expired pending approval through the conditional update, once, under concurrent presses", async () => {
      const userId = await owner("pg-expiry", "7106", 1);
      const { transport, tg } = wire(pool(10));
      await tg.channel.requestApproval(requestFor("pg-expiry", userId));
      transport.edits.length = 0;
      await sleep(1300);
      const press = () => callbackUpdate({ data: "a:pg-expiry", from: { id: 7106, is_bot: false }, message: { message_id: Number(transport.sent[0]!.messageId), chat: { id: 7106, type: "private" } } });
      await Promise.all([tg.handleUpdate(press()), tg.handleUpdate(press()), tg.handleUpdate(press())]);
      const status = (await admin.query("SELECT status FROM send_intents WHERE approval_id = 'pg-expiry'")).rows[0] as { status: string };
      expect(status.status).toBe("expired");
      const row = (await admin.query("SELECT outcome FROM telegram_deliveries WHERE approval_id = 'pg-expiry'")).rows[0] as { outcome: string };
      expect(row.outcome).toBe("expired");
      // Only the closing text is ever written, however many presses race: no interim or conflicting edit.
      expect(transport.edits.length).toBeGreaterThan(0);
      for (const edit of transport.edits) expect(edit.text).toBe(finalText("expired", "pg-expiry"));
      expect(transport.answers.map((a) => a.text)).toEqual(Array(3).fill("This request has expired."));
      // The expiry and its audit row are one statement: three racing presses leave exactly one row.
      expect(await auditRows(userId)).toBe(1);
    });

    /** The core's own expiry: the status update and its send_draft/expired audit row in one statement. */
    const coreExpiry = (approvalId: string) =>
      admin.query(
        `WITH expired AS (
           UPDATE send_intents SET status = 'expired'
           WHERE approval_id = $1 AND status IN ('pending', 'approved') AND expires_at <= clock_timestamp()
           RETURNING user_id, account_id)
         INSERT INTO audit_log(user_id, account_id, tool, result) SELECT user_id, account_id, 'send_draft', 'expired' FROM expired`,
        [approvalId],
      );

    it("writes no second audit row when the core's expiry commits while the press waits for the intent", async () => {
      const userId = await owner("pg-core", "7108", 1);
      const { transport, tg } = wire(pool(10));
      await tg.channel.requestApproval(requestFor("pg-core", userId));
      transport.edits.length = 0;
      await sleep(1300);
      const other = await admin.connect();
      try {
        await other.query("BEGIN");
        await other.query(
          `WITH expired AS (
             UPDATE send_intents SET status = 'expired' WHERE approval_id = 'pg-core' AND status = 'pending' RETURNING user_id, account_id)
           INSERT INTO audit_log(user_id, account_id, tool, result) SELECT user_id, account_id, 'send_draft', 'expired' FROM expired`,
        );
        const handling = tg.handleUpdate(callbackUpdate({ data: "a:pg-core", from: { id: 7108, is_bot: false }, message: { message_id: Number(transport.sent[0]!.messageId), chat: { id: 7108, type: "private" } } }));
        await waitForLockWait();
        await other.query("COMMIT");
        await handling;
      } finally {
        other.release();
      }
      expect(await auditRows(userId)).toBe(1);
      const row = (await admin.query("SELECT outcome FROM telegram_deliveries WHERE approval_id = 'pg-core'")).rows[0] as { outcome: string };
      expect(row.outcome).toBe("expired");
      expect(transport.answers.at(-1)?.text).toBe("This request has expired.");
    });

    it("leaves exactly one audit row per intent when core expiry and presses race", async () => {
      const setups = [];
      for (let i = 0; i < 6; i += 1) {
        const id = `pg-race-${i}`;
        const userId = await owner(id, String(7200 + i), 1);
        const wired = wire(pool(10));
        await wired.tg.channel.requestApproval(requestFor(id, userId));
        setups.push({ id, userId, telegramId: 7200 + i, ...wired });
      }
      await sleep(1300);
      await Promise.all(
        setups.map((x) => {
          const press = () => callbackUpdate({ data: `a:${x.id}`, from: { id: x.telegramId, is_bot: false }, message: { message_id: Number(x.transport.sent[0]!.messageId), chat: { id: x.telegramId, type: "private" } } });
          return Promise.all([coreExpiry(x.id), x.tg.handleUpdate(press()), x.tg.handleUpdate(press())]);
        }),
      );
      for (const x of setups) {
        expect(await auditRows(x.userId)).toBe(1);
        const status = (await admin.query("SELECT status FROM send_intents WHERE approval_id = $1", [x.id])).rows[0] as { status: string };
        expect(status.status).toBe("expired");
      }
    });

    it("never finalizes as expired an intent that another writer moved on", async () => {
      const userId = await owner("pg-moved", "7107", 1);
      const { transport, tg } = wire(pool(10));
      await tg.channel.requestApproval(requestFor("pg-moved", userId));
      transport.edits.length = 0;
      await sleep(1300);
      // A concurrent writer fails the still-pending intent while the press is being handled.
      const other = await admin.connect();
      try {
        await other.query("BEGIN");
        await other.query("UPDATE send_intents SET status = 'failed' WHERE approval_id = 'pg-moved'");
        const handling = tg.handleUpdate(callbackUpdate({ data: "a:pg-moved", from: { id: 7107, is_bot: false }, message: { message_id: Number(transport.sent[0]!.messageId), chat: { id: 7107, type: "private" } } }));
        await waitForLockWait();
        await other.query("COMMIT");
        await handling;
      } finally {
        other.release();
      }
      const status = (await admin.query("SELECT status FROM send_intents WHERE approval_id = 'pg-moved'")).rows[0] as { status: string };
      const row = (await admin.query("SELECT outcome FROM telegram_deliveries WHERE approval_id = 'pg-moved'")).rows[0] as { outcome: string };
      expect(status.status).toBe("failed");
      expect(row.outcome).toBe("failed");
      // Nothing was expired by this press, so nothing was audited as expired.
      expect(await auditRows(userId)).toBe(0);
      expect(transport.edits.at(-1)?.text).toMatch(/did not complete/);
    });
  });
  describe("registration and final edit recovery", () => {
    // One shared pool keeps the cluster under its connection limit; tests that need an isolated pool make their own.
    const common = pool(8);
    const owner = async (approvalId: string, telegramId: string, ttlSeconds = 600): Promise<string> => {
      const id = `o${uid()}`;
      await user(id, telegramId);
      await intent(approvalId, id, ttlSeconds);
      return id;
    };

    function wire(p: pg.Pool, transport = new FakeTransport(), timeoutMs = 2000) {
      const tg = createTelegramApproval({ pool: p, transport, sink: noSink, webhookSecret: SECRET, log: makeLog(), limits: { transportTimeoutMs: timeoutMs, handlingTimeoutMs: 2000 } });
      return { transport, tg };
    }

    const delivery = async (approvalId: string) =>
      (await admin.query("SELECT outcome, finalized_at IS NOT NULL AS finalized, attempts, next_attempt_at > clock_timestamp() AS waiting, message_id FROM telegram_deliveries WHERE approval_id = $1", [approvalId])).rows[0] as
        | { outcome: string | null; finalized: boolean; attempts: number; waiting: boolean; message_id: string }
        | undefined;
    const claim = async (approvalId: string) =>
      (await admin.query("SELECT abandoned_at IS NOT NULL AS abandoned FROM telegram_prompt_claims WHERE approval_id = $1", [approvalId])).rows[0] as { abandoned: boolean } | undefined;
    const setStatus = (approvalId: string, status: string) => admin.query("UPDATE send_intents SET status = $2 WHERE approval_id = $1", [approvalId, status]);
    const makeDue = (approvalId: string) => admin.query("UPDATE telegram_deliveries SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE approval_id = $1", [approvalId]);

    /**
     * A pool whose registration transactions end in a COMMIT with an unknown result. `applied`: the server commits
     * and the reply is lost. `stalled`: the server commits only `lateMs` after the caller was told it failed, as a
     * backend that is still working when its connection is abandoned. `lost`: the commit never happens.
     */
    function lossy(base: pg.Pool, mode: "applied" | "stalled" | "lost", lateMs = 300): pg.Pool {
      return {
        query: base.query.bind(base),
        connect: async () => {
          const real = await base.connect();
          let registering = false;
          let stalled = false;
          return new Proxy(real, {
            get(target, prop) {
              if (prop === "query") {
                return async (text: unknown, ...rest: unknown[]) => {
                  if (typeof text === "string" && text.startsWith("INSERT INTO telegram_deliveries")) registering = true;
                  if (text === "COMMIT" && registering) {
                    registering = false;
                    if (mode === "applied") {
                      await target.query("COMMIT");
                    } else if (mode === "stalled") {
                      stalled = true;
                    }
                    throw new Error("synthetic connection lost");
                  }
                  return (target.query as (...a: unknown[]) => unknown)(text, ...rest);
                };
              }
              if (prop === "release") {
                return (destroy?: unknown) => {
                  if (!stalled) return target.release(destroy as boolean | undefined);
                  setTimeout(() => void target.query("COMMIT").then(() => target.release(), () => target.release(true)), lateMs);
                  return undefined;
                };
              }
              const value = Reflect.get(target, prop, target) as unknown;
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
            },
          }) as unknown as pg.PoolClient;
        },
      } as unknown as pg.Pool;
    }

    it("recovers a lost COMMIT reply that was applied: the delivery stays, the message is untouched", async () => {
      const userId = await owner("pgr-applied", "8001");
      const { transport, tg } = wire(lossy(common, "applied"));
      await tg.channel.requestApproval(requestFor("pgr-applied", userId));
      expect((await delivery("pgr-applied"))?.message_id).toBe(transport.sent[0]?.messageId);
      expect(transport.edits).toHaveLength(0);
      expect((await claim("pgr-applied"))?.abandoned).toBe(false);
      expect(await idleInTransaction()).toBe(0);
    });

    it("abandons the claim, then closes the message, when the commit never happened", async () => {
      const userId = await owner("pgr-lost", "8002");
      const { transport, tg } = wire(lossy(common, "lost"));
      await expect(tg.channel.requestApproval(requestFor("pgr-lost", userId))).rejects.toMatchObject({ code: "delivery_not_recorded" });
      expect(await delivery("pgr-lost")).toBeUndefined();
      expect((await claim("pgr-lost"))?.abandoned).toBe(true);
      expect(transport.edits.map((e) => e.text)).toEqual([staleText()]);
      // The abandoned claim cannot take a delivery any more, and no second prompt is sent.
      await expect(tg.channel.requestApproval(requestFor("pgr-lost", userId))).rejects.toMatchObject({ code: "not_pending" });
      expect(transport.sent).toHaveLength(1);
      expect(await idleInTransaction()).toBe(0);
    });

    it("sees a delivery committed while the recheck waits for the claim lock (it reads with a statement started afterwards)", async () => {
      const userId = await owner("pgr-stalled", "8003");
      const { transport, tg } = wire(lossy(common, "stalled", 300));
      await tg.channel.requestApproval(requestFor("pgr-stalled", userId));
      expect((await delivery("pgr-stalled"))?.message_id).toBe(transport.sent[0]?.messageId);
      expect((await claim("pgr-stalled"))?.abandoned).toBe(false);
      expect(transport.edits).toHaveLength(0);
    });

    it("leaves the message alone when the recheck cannot settle, because a delivery may exist", async () => {
      const userId = await owner("pgr-unresolved", "8004");
      // The commit lands 800 ms late but the recheck's lock timeout (the transport timeout) is 200 ms.
      const { transport, tg } = wire(lossy(common, "stalled", 800), undefined, 200);
      await expect(tg.channel.requestApproval(requestFor("pgr-unresolved", userId))).rejects.toMatchObject({ code: "delivery_not_recorded" });
      expect(transport.edits).toHaveLength(0);
      await sleep(1000);
      // The late commit did record the delivery, so its buttons must still work: nothing took them away.
      expect((await delivery("pgr-unresolved"))?.message_id).toBe(transport.sent[0]?.messageId);
      expect((await claim("pgr-unresolved"))?.abandoned).toBe(false);
      expect(transport.edits).toHaveLength(0);
    });

    /** Holds the claim row's lock from the moment the prompt is sent, until `release()`. */
    function holdClaim(transport: FakeTransport, approvalId: string, then?: (holder: pg.PoolClient) => Promise<void>) {
      const send = transport.sendMessage.bind(transport);
      const state: { holder?: pg.PoolClient; release: () => Promise<void> } = {
        release: async () => {
          if (state.holder === undefined) return;
          await state.holder.query("ROLLBACK").catch(() => undefined);
          state.holder.release();
          state.holder = undefined;
        },
      };
      transport.sendMessage = async (input) => {
        const result = await send(input);
        state.holder = await admin.connect();
        await state.holder.query("BEGIN");
        await state.holder.query("SELECT 1 FROM telegram_prompt_claims WHERE approval_id = $1 FOR UPDATE", [approvalId]);
        if (then !== undefined) await then(state.holder);
        return result;
      };
      return state;
    }

    it("ends a lock wait on the claim row with the server's lock timeout: definite, nothing recorded, message closed", async () => {
      const userId = await owner("pgr-locktimeout", "8005");
      const transport = new FakeTransport();
      const held = holdClaim(transport, "pgr-locktimeout");
      const { tg } = wire(common, transport, 300);
      try {
        const started = Date.now();
        await expect(tg.channel.requestApproval(requestFor("pgr-locktimeout", userId))).rejects.toMatchObject({ code: "delivery_not_recorded" });
        expect(Date.now() - started).toBeLessThan(2000);
      } finally {
        await held.release();
      }
      expect(await delivery("pgr-locktimeout")).toBeUndefined();
      expect((await claim("pgr-locktimeout"))?.abandoned).toBe(false);
      expect(transport.edits.map((e) => e.text)).toEqual([staleText()]);
      expect(await idleInTransaction()).toBe(0);
    });

    it("refuses a registration that waited for a lock while the claim was abandoned (delayed insert after abandonment)", async () => {
      const userId = await owner("pgr-delayed", "8006");
      const transport = new FakeTransport();
      const held = holdClaim(transport, "pgr-delayed", async (holder) => {
        await holder.query("UPDATE telegram_prompt_claims SET abandoned_at = clock_timestamp() WHERE approval_id = 'pgr-delayed'");
      });
      const { tg } = wire(common, transport, 3000);
      const request = tg.channel.requestApproval(requestFor("pgr-delayed", userId)).catch((e: unknown) => e);
      await waitForLockWait();
      // Abandonment commits while the registration is queued behind it; the lock is granted afterwards.
      await held.holder!.query("COMMIT");
      held.holder!.release();
      held.holder = undefined;
      expect(await request).toMatchObject({ code: "delivery_not_recorded" });
      expect(await delivery("pgr-delayed")).toBeUndefined();
      expect(transport.edits.map((e) => e.text)).toEqual([staleText()]);
    });

    it("records the delivery of an intent that stopped being live before the insert, and closes it", async () => {
      const userId = await owner("pgr-notlive", "8007");
      const transport = new FakeTransport();
      const send = transport.sendMessage.bind(transport);
      transport.sendMessage = async (input) => {
        const sent = await send(input);
        await setStatus("pgr-notlive", "rejected");
        return sent;
      };
      const { tg } = wire(common, transport);
      await expect(tg.channel.requestApproval(requestFor("pgr-notlive", userId))).rejects.toMatchObject({ code: "not_pending" });
      expect(await delivery("pgr-notlive")).toMatchObject({ outcome: "rejected", finalized: true });
      expect(transport.edits.map((e) => e.text)).toEqual([finalText("rejected", "pgr-notlive")]);
    });

    it("records a delivery for an intent that is pending but past its deadline and keeps its message until the core settles it", async () => {
      const userId = await owner("pgr-expiring", "8008", 1);
      const transport = new FakeTransport();
      const send = transport.sendMessage.bind(transport);
      transport.sendMessage = async (input) => {
        const sent = await send(input);
        await sleep(1300);
        return sent;
      };
      const { tg } = wire(common, transport);
      await expect(tg.channel.requestApproval(requestFor("pgr-expiring", userId))).rejects.toMatchObject({ code: "not_pending" });
      expect(await delivery("pgr-expiring")).toMatchObject({ outcome: null, finalized: false });
      expect(transport.edits).toHaveLength(0);
      await tg.channel.finalize("pgr-expiring", "expired");
      expect(transport.edits).toHaveLength(0);
      await setStatus("pgr-expiring", "expired");
      await tg.channel.finalize("pgr-expiring", "expired");
      expect(transport.edits.map((e) => e.text)).toEqual([finalText("expired", "pgr-expiring")]);
    });

    async function ready(approvalId: string, telegramId: string, status = "rejected") {
      const userId = await owner(approvalId, telegramId);
      const first = wire(common);
      await first.tg.channel.requestApproval(requestFor(approvalId, userId));
      first.transport.edits.length = 0;
      await setStatus(approvalId, status);
      return { userId, ...first };
    }

    it("lets exactly one of many finalizers across replicas edit, and holds no connection over the edit", async () => {
      await ready("pgr-concurrent", "8101");
      const shared = new FakeTransport();
      let calls = 0;
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => void (open = resolve));
      shared.editMessage = async () => {
        calls += 1;
        await gate;
      };
      const small = pool(2);
      const replicas = [wire(small, shared), wire(pool(2), shared), wire(pool(2), shared)];
      const all = Promise.all(Array.from({ length: 9 }, (_, i) => replicas[i % 3]!.tg.channel.finalize("pgr-concurrent", "sent").catch((e: unknown) => e)));
      await sleep(200);
      expect(calls).toBe(1);
      expect(await idleInTransaction()).toBe(0);
      expect(small.totalCount).toBe(small.idleCount);
      open();
      await all;
      expect(calls).toBe(1);
      expect(await delivery("pgr-concurrent")).toMatchObject({ outcome: "rejected", finalized: true, attempts: 1 });
    });

    it("retries a failed edit without a tap once its backoff has passed, and not before", async () => {
      await ready("pgr-backoff", "8102", "failed");
      const transport = new FakeTransport();
      const { tg } = wire(common, transport);
      transport.failEdit = true;
      await expect(tg.channel.finalize("pgr-backoff", "failed")).rejects.toMatchObject({ code: "transport_failed" });
      expect(await delivery("pgr-backoff")).toMatchObject({ outcome: null, finalized: false, attempts: 1, waiting: true });
      transport.failEdit = false;
      await tg.channel.finalize("pgr-backoff", "failed");
      expect(transport.edits).toHaveLength(0);
      await makeDue("pgr-backoff");
      await tg.channel.finalize("pgr-backoff", "sent");
      expect(transport.edits.map((e) => e.text)).toEqual([finalText("failed", "pgr-backoff")]);
      expect(await delivery("pgr-backoff")).toMatchObject({ outcome: "failed", finalized: true, attempts: 2 });
    });

    it("recovers after a crash mid-edit once the lease has run out", async () => {
      await ready("pgr-crash", "8103", "rejected");
      const dying = new FakeTransport();
      dying.editMessage = () => new Promise(() => undefined);
      void wire(common, dying, 60_000).tg.channel.finalize("pgr-crash", "rejected").catch(() => undefined);
      await sleep(150);
      expect(await delivery("pgr-crash")).toMatchObject({ outcome: null, attempts: 1, waiting: true });
      const survivor = wire(common);
      await survivor.tg.channel.finalize("pgr-crash", "rejected");
      expect(survivor.transport.edits).toHaveLength(0);
      await makeDue("pgr-crash");
      await survivor.tg.channel.finalize("pgr-crash", "rejected");
      expect(survivor.transport.edits).toHaveLength(1);
      expect(await delivery("pgr-crash")).toMatchObject({ outcome: "rejected", finalized: true, attempts: 2 });
    });

    it("finalizes from the stored terminal status whatever the hint, and never from a pending one", async () => {
      await ready("pgr-hint", "8104", "failed");
      const { transport, tg } = wire(common);
      await tg.channel.finalize("pgr-hint", "sent");
      expect(transport.edits.map((e) => e.text)).toEqual([finalText("failed", "pgr-hint")]);
      await owner("pgr-pending", "8105");
      const other = wire(common);
      await other.tg.channel.requestApproval(requestFor("pgr-pending", (await admin.query("SELECT user_id FROM send_intents WHERE approval_id = 'pgr-pending'")).rows[0].user_id as string));
      other.transport.edits.length = 0;
      await other.tg.channel.finalize("pgr-pending", "sent");
      expect(other.transport.edits).toHaveLength(0);
      expect(await delivery("pgr-pending")).toMatchObject({ outcome: null, attempts: 0 });
    });

    it("closes the record on a permanent edit failure", async () => {
      await ready("pgr-permanent", "8106", "rejected");
      const transport = new FakeTransport();
      transport.editError = { error_code: 400, description: "Bad Request: message to edit not found" };
      await wire(common, transport).tg.channel.finalize("pgr-permanent", "rejected");
      expect(await delivery("pgr-permanent")).toMatchObject({ outcome: "rejected", finalized: true });
    });

    it("serves the documented recovery query: only due, terminal, unfinalized deliveries, oldest due first, at most 100", async () => {
      for (const [i, status] of (["rejected", "failed", "rejected", "rejected", "pending"] as const).entries()) {
        const id = `pgr-sweep-${i}`;
        await ready(id, String(8200 + i), status === "pending" ? "rejected" : status);
        if (status === "pending") await admin.query("ALTER TABLE send_intents DISABLE TRIGGER send_transition").then(() => admin.query("UPDATE send_intents SET status = 'pending' WHERE approval_id = $1", [id])).finally(() => admin.query("ALTER TABLE send_intents ENABLE TRIGGER send_transition"));
      }
      // 0 is due long ago, 1 is due recently, 2 is under a lease, 3 is already finalized, 4 is not terminal.
      await admin.query("UPDATE telegram_deliveries SET next_attempt_at = clock_timestamp() - interval '2 hours' WHERE approval_id = 'pgr-sweep-0'");
      await admin.query("UPDATE telegram_deliveries SET next_attempt_at = clock_timestamp() - interval '1 minute' WHERE approval_id = 'pgr-sweep-1'");
      await admin.query("UPDATE telegram_deliveries SET next_attempt_at = clock_timestamp() + interval '1 hour' WHERE approval_id = 'pgr-sweep-2'");
      await admin.query("UPDATE telegram_deliveries SET outcome = 'rejected', finalized_at = clock_timestamp() WHERE approval_id = 'pgr-sweep-3'");
      const due = await admin.query<{ approval_id: string; outcome: string }>(RECOVERY_SELECT);
      expect(due.rows.filter((r) => r.approval_id.startsWith("pgr-sweep-")).map((r) => [r.approval_id, r.outcome])).toEqual([
        ["pgr-sweep-0", "rejected"],
        ["pgr-sweep-1", "failed"],
      ]);
      expect(due.rows.length).toBeLessThanOrEqual(100);
    });

    it("keeps the new columns constrained", async () => {
      await ready("pgr-constraint", "8300", "rejected");
      await expect(admin.query("UPDATE telegram_deliveries SET attempts = -1 WHERE approval_id = 'pgr-constraint'")).rejects.toMatchObject({ code: "23514" });
      const columns = (await admin.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name IN ('telegram_deliveries', 'telegram_prompt_claims') AND column_name IN ('attempts', 'next_attempt_at', 'abandoned_at') ORDER BY 1", [schema])).rows.map((r) => (r as { column_name: string }).column_name);
      expect(columns).toEqual(["abandoned_at", "attempts", "next_attempt_at"]);
    });
  });
});
