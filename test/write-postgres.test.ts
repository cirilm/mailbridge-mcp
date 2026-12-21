/** Set MAILBRIDGE_TEST_PG_BIN to a local PostgreSQL bin directory. Never connects to an existing cluster. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GmailAdapter } from "../src/adapters/gmail.js";
import type { Account, DraftSnapshot } from "../src/adapters/types.js";
import { Store } from "../src/db/store.js";
import { ApprovalService } from "../src/tools/write.js";

const bin = process.env.MAILBRIDGE_TEST_PG_BIN;
describe.skipIf(!bin)("isolated PostgreSQL approval transactions", () => {
  let dir: string;
  let pool: pg.Pool;
  let store: Store;
  let account: Account;
  let running = false;
  function run(exe: string, ...args: string[]) {
    execFileSync(join(bin!, exe), args, { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: "pipe" });
  }
  beforeAll(async () => {
    dir = mkdtempSync("/tmp/mailbridge-pg-");
    run("initdb", "-D", dir, "-U", "test", "--auth-local=trust", "--auth-host=reject", "--encoding=UTF8", "--no-sync");
    run("pg_ctl", "-D", dir, "-l", join(dir, "server.log"), "-o", `-k ${dir} -c listen_addresses=''`, "-w", "start");
    running = true;
    run("psql", "-X", "-h", dir, "-d", "postgres", "-U", "test", "-f", "test/approval-migration.sql");
    pool = new pg.Pool({ host: dir, database: "postgres", user: "test", port: 5432, ssl: false });
    store = new Store(pool);
    for (const migration of ["001_init", "002_approvals"]) {
      await pool.query(readFileSync("src/db/migrations/" + migration + ".sql", "utf8"));
    }
  }, 30000);
  afterAll(async () => {
    await pool?.end();
    if (running) run("pg_ctl", "-D", dir, "-m", "fast", "-w", "stop");
    if (dir) rmSync(dir, { recursive: true });
  });
  beforeEach(async () => {
    await pool.query(`TRUNCATE users,audit_log CASCADE;
      INSERT INTO users(user_id,email,telegram_user_id,telegram_chat) VALUES ('u','u@example.test','1','1'),('v','v@example.test','2','2');
      INSERT INTO accounts(user_id,account_id,address,label,credentials,provider,auth_type,send_policy,granted_capabilities)
      VALUES ('u','a','owner@example.test','label','fake','gmail','oauth2','confirm','{draft,send}')`);
    account = (await store.getAccount("u", "a"))!;
  });
  function draft(id = "d"): DraftSnapshot {
    return {
      draftId: id, accountId: "a", from: { email: account.address }, to: [{ email: "to@example.test" }],
      cc: [], bcc: [{ email: "hidden@example.test" }], provider: "gmail", rawMime: Buffer.from("body"),
      attachments: [], subject: "private", bodyText: "body", contentHash: "untrusted",
    };
  }
  async function deliver(id = "d") {
    const { approvalId } = await store.writes.enqueue(account, draft(id));
    await pool.query(`INSERT INTO telegram_deliveries(approval_id,user_id,telegram_user_id,chat_id,message_id)
      VALUES ($1,'u','1','1','3')`, [approvalId]);
    return { approvalId, telegramUserId: "1", chatId: "1", messageId: "3", decision: "approve" } as const;
  }
  async function status() {
    return (await pool.query("SELECT status FROM send_intents")).rows[0].status;
  }
  it.each(["approve-only", "mixed"])("binds the delivery and commits one winner before I/O for %s callbacks", async (mode) => {
    await store.writes.begin(account);
    const input = await deliver();
    expect(input.approvalId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const prefix of ["a:", "r:"]) expect(Buffer.byteLength(prefix + input.approvalId)).toBe(45);
    for (const diff of [{ messageId: "4" }, { telegramUserId: "2" }, { chatId: "2" }, { telegramUserId: "2", chatId: "2" },
      { approvalId: "b".repeat(43) }]) {
      expect(await store.writes.decide({ ...input, ...diff })).toBeUndefined();
    }
    const adapter = new GmailAdapter();
    vi.spyOn(adapter, "getDraft").mockResolvedValue(draft());
    const send = vi.spyOn(adapter, "sendDraft").mockImplementation(async () => {
      expect(await status()).toBe("sending");
      return { messageId: "sent-id" };
    });
    const channel = { requestApproval: vi.fn(), finalize: vi.fn(async () => undefined) };
    const service = new ApprovalService(store.writes, channel, () => adapter, (userId) => ({
      userId, getAccount: (id) => store.getAccount(userId, id), listAccounts: async () => [],
      credentialsFor: async () => ({}), audit: async () => undefined,
    }));
    const callbacks = Array.from({ length: 16 }, (_, i) =>
      mode === "mixed" && i % 2 === 0 ? { ...input, decision: "reject" as const } : input);
    const results = await Promise.allSettled(callbacks.map((callback) => service.onDecision(callback)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toEqual(new Error("Approval decision not recorded"));
    }
    const winner = callbacks[results.findIndex((r) => r.status === "fulfilled")]!;
    if (winner.decision === "reject") {
      expect(send).not.toHaveBeenCalled();
      expect(await status()).toBe("rejected");
      expect(channel.finalize).toHaveBeenCalledExactlyOnceWith(input.approvalId, "rejected");
      return;
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(await status()).toBe("sent");
    expect(channel.finalize).toHaveBeenCalledExactlyOnceWith(input.approvalId, "sent");
    const audit = (await pool.query("SELECT * FROM audit_log")).rows;
    expect(JSON.stringify(audit)).not.toMatch(/example.test|private|body/);
    expect(audit.find((r) => r.result === "sending").recipient_hashes).toHaveLength(2);
  });
  it("rechecks policy and rules under lock even after approval", async () => {
    const input = await deliver();
    const intent = (await store.writes.decide(input))!;
    await pool.query("INSERT INTO recipient_rules VALUES ('a','deny','hidden@example.test')");
    await expect(store.writes.claim(intent, account, draft(), input)).rejects.toMatchObject({ code: "policy_blocked" });
    await pool.query("DELETE FROM recipient_rules; UPDATE accounts SET send_policy='draft_only'");
    await expect(store.writes.claim(intent, account, draft(), input)).rejects.toMatchObject({ code: "policy_blocked" });
    expect(await status()).toBe("approved");
  });
  it("deduplicates concurrent retries by exact mailbox, draft and content, then blocks unknown forever", async () => {
    const attempts = await Promise.all(Array.from({ length: 8 }, () => store.writes.enqueue(account, draft(), "key")));
    expect(attempts.filter((a) => a.created)).toHaveLength(1);
    expect(new Set(attempts.map((a) => a.approvalId)).size).toBe(1);
    expect(attempts[0]!.expiresAt).toBeGreaterThan(Date.now() + 590_000);
    await expect(store.writes.enqueue(account, draft("other"), "key")).rejects.toThrow();
    await expect(store.writes.enqueue(account, { ...draft(), bodyText: "edit" }, "key")).rejects.toThrow();
    const input = await deliver();
    const intent = (await store.writes.decide(input))!;
    await store.writes.claim(intent, account, draft(), input);
    await store.writes.finish("u", input.approvalId, "sending", "unknown");
    expect(await store.writes.recover()).toEqual([{ approval_id: input.approvalId, outcome: "failed" }]);
    await expect(store.writes.enqueue(account, draft(), "another")).rejects.toMatchObject({ code: "send_unknown" });
    expect(await status()).toBe("unknown");
  });
  it("charges both scopes atomically and allocates at most five slots", async () => {
    const drafts = await Promise.allSettled(Array.from({ length: 20 }, () =>
      store.writes.begin(account, { to: [{ email: "to@example.test" }], subject: "private" })));
    expect(drafts.filter((d) => d.status === "fulfilled")).toHaveLength(15);
    expect((await pool.query("SELECT used FROM write_rate_limits")).rows).toEqual([{ used: 15 }, { used: 15 }]);
    const approvals = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => store.writes.enqueue(account, draft("d" + i))));
    expect(approvals.filter((a) => a.status === "fulfilled")).toHaveLength(5);
    await pool.query("DELETE FROM write_rate_limits");
    await expect(store.writes.enqueue(account, draft("another"))).rejects.toMatchObject({ code: "rate_limited" });
  });
  it("rejects expired decisions and returns expired deliveries for finalization", async () => {
    const approvalId = "c".repeat(43);
    await pool.query(`INSERT INTO send_intents(approval_id,user_id,account_id,draft_id,content_hash,idempotency_key,pending_slot,created_at,expires_at)
      VALUES ($1,'u','a','d',repeat('a',64),repeat('b',64),1,now()-interval '599.8 seconds',now()+interval '0.2 seconds')`, [approvalId]);
    await pool.query(`INSERT INTO telegram_deliveries(approval_id,user_id,telegram_user_id,chat_id,message_id)
      VALUES ($1,'u','1','1','3')`, [approvalId]);
    await wait(220);
    expect(await store.writes.decide({ approvalId, telegramUserId: "1", chatId: "1", messageId: "3", decision: "approve" })).toBeUndefined();
    expect(await store.writes.recover()).toEqual([{ approval_id: approvalId, outcome: "expired" }]);
  });
  it("can only narrow verified capabilities in the credential CAS", async () => {
    expect(await store.replaceCredentials("u", "a", "fake", "test", ["draft"])).toBe(true);
    expect(await store.replaceCredentials("u", "a", "test", "test2", ["draft", "send"])).toBe(true);
    expect((await store.getAccount("u", "a"))?.grantedCapabilities).toEqual(["draft"]);
  });
});
