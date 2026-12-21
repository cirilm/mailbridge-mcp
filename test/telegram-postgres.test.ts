/**
 * Real-PostgreSQL concurrency tests for the Telegram module. They are opt-in: without MAILBRIDGE_TEST_PG_SOCKET
 * the whole file is skipped. Run them with `test/with-private-postgres.sh`, which creates a private cluster on a
 * Unix socket, holds only synthetic data and removes everything afterwards.
 *
 * Safety: the host must be a Unix socket directory and the database name must start with `mailbridge_test`. All
 * tables live in a random schema that is dropped at the end, so nothing else in the database is touched.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBindingService } from "../src/telegram/binding.js";
import { createTelegramApproval } from "../src/telegram/index.js";
import { finalText } from "../src/telegram/format.js";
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

  const advisoryLocks = async (): Promise<number> =>
    ((await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).rows[0] as { n: number }).n;

  beforeAll(async () => {
    if (socket === undefined || !socket.startsWith("/")) throw new Error("MAILBRIDGE_TEST_PG_SOCKET must be a Unix socket directory");
    if (!/^mailbridge_test/.test(database)) throw new Error("MAILBRIDGE_TEST_PG_DATABASE must start with mailbridge_test");
    const setup = new pg.Pool({ host: socket, port: Number(process.env.MAILBRIDGE_TEST_PG_PORT ?? 5432), user: process.env.MAILBRIDGE_TEST_PG_USER ?? "mbtest", database, max: 1 });
    try {
      await setup.query(`CREATE SCHEMA ${schema}`);
      const client = await setup.connect();
      try {
        await client.query(`SET search_path TO ${schema}`);
        for (const file of ["001_init.sql", "002_approvals.sql"]) await client.query(await readFile(join(migrations, file), "utf8"));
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

    it("sends one prompt for three concurrent identical requests", async () => {
      const userId = await owner("pg-one", "7001");
      const { transport, tg } = wire(pool(10), undefined, 150);
      await Promise.all([1, 2, 3].map(() => tg.channel.requestApproval(requestFor("pg-one", userId))));
      expect(transport.sent).toHaveLength(1);
      expect(await deliveries("pg-one")).toBe(1);
      expect(transport.edits).toHaveLength(0);
      expect(await advisoryLocks()).toBe(0);
    });

    it("does not deadlock a pool with fewer connections than callers", async () => {
      const userId = await owner("pg-small", "7002");
      const small = pool(2);
      const { transport, tg } = wire(small, undefined, 150);
      await Promise.all(Array.from({ length: 6 }, () => tg.channel.requestApproval(requestFor("pg-small", userId))));
      expect(transport.sent).toHaveLength(1);
      expect(await deliveries("pg-small")).toBe(1);
      expect(small.totalCount).toBe(small.idleCount);
      expect(await advisoryLocks()).toBe(0);
    }, 15_000);

    it("serializes across replicas that share only the database", async () => {
      const userId = await owner("pg-replicas", "7003");
      const shared = new FakeTransport();
      const replicas = [wire(pool(3), shared, 100), wire(pool(3), shared, 100)];
      await Promise.all([0, 1, 2, 3].map((i) => replicas[i % 2]!.tg.channel.requestApproval(requestFor("pg-replicas", userId))));
      expect(shared.sent).toHaveLength(1);
      expect(await deliveries("pg-replicas")).toBe(1);
    });

    it("frees the lock after a failed send, so the queued request sends", async () => {
      const userId = await owner("pg-retry", "7004");
      const { transport, tg } = wire(pool(4), undefined, 50);
      const send = transport.sendMessage.bind(transport);
      let calls = 0;
      transport.sendMessage = async (input) => {
        calls += 1;
        if (calls === 1) throw new Error("synthetic telegram failure");
        return send(input);
      };
      const results = await Promise.all([1, 2].map(() => tg.channel.requestApproval(requestFor("pg-retry", userId)).catch((e: unknown) => e)));
      expect(results.filter((r) => r instanceof Error)).toHaveLength(1);
      expect(transport.sent).toHaveLength(1);
      expect(await deliveries("pg-retry")).toBe(1);
      expect(await advisoryLocks()).toBe(0);
    });

    it("answers a lock wait that exceeds its bound with the fixed timeout error", async () => {
      const userId = await owner("pg-timeout", "7005");
      const { transport } = wire(pool(4));
      // Another session holds the approval's lock; the waiter's own lock_timeout ends the wait.
      const holder = await admin.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["mailbridge:telegram-approval:pg-timeout"]);
        const short = createTelegramApproval({ pool: pool(4), transport, sink: noSink, webhookSecret: SECRET, log: makeLog(), limits: { transportTimeoutMs: 100 } });
        const error = await short.channel.requestApproval(requestFor("pg-timeout", userId)).catch((e: Error) => e);
        expect(error).toMatchObject({ code: "timeout" });
        expect(transport.sent).toHaveLength(0);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      expect(await deliveries("pg-timeout")).toBe(0);
    });

    it("closes an expired pending approval through the conditional update, once, under concurrent presses", async () => {
      const userId = await owner("pg-expiry", "7006", 1);
      const { transport, tg } = wire(pool(10));
      await tg.channel.requestApproval(requestFor("pg-expiry", userId));
      transport.edits.length = 0;
      await sleep(1300);
      const press = () => callbackUpdate({ data: "a:pg-expiry", from: { id: 7006, is_bot: false }, message: { message_id: Number(transport.sent[0]!.messageId), chat: { id: 7006, type: "private" } } });
      await Promise.all([tg.handleUpdate(press()), tg.handleUpdate(press()), tg.handleUpdate(press())]);
      const status = (await admin.query("SELECT status FROM send_intents WHERE approval_id = 'pg-expiry'")).rows[0] as { status: string };
      expect(status.status).toBe("expired");
      const row = (await admin.query("SELECT outcome FROM telegram_deliveries WHERE approval_id = 'pg-expiry'")).rows[0] as { outcome: string };
      expect(row.outcome).toBe("expired");
      // Only the closing text is ever written, however many presses race: no interim or conflicting edit.
      expect(transport.edits.length).toBeGreaterThan(0);
      for (const edit of transport.edits) expect(edit.text).toBe(finalText("expired", "pg-expiry"));
      expect(transport.answers.map((a) => a.text)).toEqual(Array(3).fill("This request has expired."));
    });

    it("never finalizes as expired an intent that another writer moved on", async () => {
      const userId = await owner("pg-moved", "7007", 1);
      const { transport, tg } = wire(pool(10));
      await tg.channel.requestApproval(requestFor("pg-moved", userId));
      transport.edits.length = 0;
      await sleep(1300);
      // A concurrent writer fails the still-pending intent while the press is being handled.
      const other = await admin.connect();
      try {
        await other.query("BEGIN");
        await other.query("UPDATE send_intents SET status = 'failed' WHERE approval_id = 'pg-moved'");
        const handling = tg.handleUpdate(callbackUpdate({ data: "a:pg-moved", from: { id: 7007, is_bot: false }, message: { message_id: Number(transport.sent[0]!.messageId), chat: { id: 7007, type: "private" } } }));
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
      expect(transport.edits.at(-1)?.text).toMatch(/did not complete/);
    });
  });
});
