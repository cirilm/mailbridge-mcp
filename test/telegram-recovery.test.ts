import { describe, expect, it } from "vitest";
import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, RETRY_AFTER_MAX_MS, backoffMs, classifyEditFailure } from "../src/telegram/edit-failure.js";
import { finalText, staleText } from "../src/telegram/format.js";
import { createTelegramApproval } from "../src/telegram/index.js";
import { FakePg, FakeTransport, NOW, OWNER, SECRET, harness, makeLog, recordingSink, requestFor } from "./telegram-fakes.js";

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** Statements of the registration transaction: everything after the claim transaction's COMMIT. */
const afterClaim = (db: FakePg): string[] => db.statements.slice(db.statements.indexOf("COMMIT") + 1);

const botError = (code: number, description: string, parameters?: unknown) => ({ error_code: code, description, ...(parameters === undefined ? {} : { parameters }) });
const NOT_FOUND = botError(400, "Bad Request: message to edit not found");

/** Another process on the same database, with its own transport. */
function replica(db: FakePg, limits: { transportTimeoutMs?: number } = {}) {
  const transport = new FakeTransport();
  const tg = createTelegramApproval({ pool: db.pool(), transport, sink: recordingSink(db), webhookSecret: SECRET, log: makeLog(), limits });
  return { transport, tg };
}

/** A delivered approval whose intent the core has since moved to `status`. */
async function delivered(status = "sent", limits: { transportTimeoutMs?: number } = {}) {
  const h = harness(limits);
  await h.tg.channel.requestApproval(requestFor("ap-1"));
  h.transport.edits.length = 0;
  h.db.intents.get("ap-1")!.status = status;
  return h;
}

describe("edit failure classification", () => {
  it("treats only a Bot API 'not found' or 'cannot be edited' answer as permanent", () => {
    expect(classifyEditFailure(NOT_FOUND)).toEqual({ kind: "permanent" });
    expect(classifyEditFailure(botError(400, "Bad Request: message can't be edited"))).toEqual({ kind: "permanent" });
    expect(classifyEditFailure(botError(400, "Bad Request: MESSAGE_ID_INVALID"))).toEqual({ kind: "permanent" });
  });

  it.each([
    ["unknown wording", botError(400, "Bad Request: something Telegram added later")],
    ["a wording match without the 400 code", botError(500, "message to edit not found")],
    ["a blocked bot", botError(403, "Forbidden: bot was blocked by the user")],
    ["a server error", botError(502, "Bad Gateway")],
    ["a plain error", new Error("message to edit not found")],
    ["a timeout", { code: "timeout" }],
    ["nothing", undefined],
  ])("keeps %s retryable", (_name, error) => {
    expect(classifyEditFailure(error)).toEqual({ kind: "retry" });
  });

  it("reads and bounds Telegram's retry_after", () => {
    expect(classifyEditFailure(botError(429, "Too Many Requests: retry after 7", { retry_after: 7 }))).toEqual({ kind: "retry", retryAfterMs: 7000 });
    expect(classifyEditFailure(botError(429, "Too Many Requests", { retry_after: 10 ** 9 }))).toEqual({ kind: "retry", retryAfterMs: RETRY_AFTER_MAX_MS });
    expect(classifyEditFailure(botError(429, "Too Many Requests", { retry_after: -1 }))).toEqual({ kind: "retry" });
    expect(classifyEditFailure(botError(429, "Too Many Requests"))).toEqual({ kind: "retry" });
  });

  it("doubles the backoff from 5 seconds to a 15 minute ceiling and never beyond one hour", () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8, 9, 50, 10_000].map((n) => backoffMs(n));
    expect(delays.slice(0, 4)).toEqual([5_000, 10_000, 20_000, 40_000]);
    expect(delays.every((d) => d >= BACKOFF_BASE_MS && d <= BACKOFF_MAX_MS)).toBe(true);
    expect(delays.at(-1)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(1, 120_000)).toBe(120_000);
    expect(backoffMs(1, 10 ** 12)).toBe(RETRY_AFTER_MAX_MS);
    expect(backoffMs(0)).toBe(BACKOFF_BASE_MS);
  });
});

describe("delivery registration", () => {
  it("is one short transaction with server timeouts that locks the open claim row, with no client-side race", async () => {
    const { db, tg } = harness();
    await tg.channel.requestApproval(requestFor("ap-1"));
    const tx = afterClaim(db);
    expect(tx[0]).toBe("BEGIN");
    expect(tx[1]).toMatch(/^SELECT set_config\('lock_timeout'.*set_config\('statement_timeout'/);
    expect(tx[2]).toMatch(/^SELECT \(s\.status = 'pending' AND s\.expires_at > clock_timestamp\(\)\) AS live FROM telegram_prompt_claims c .* c\.abandoned_at IS NULL FOR UPDATE OF c$/);
    expect(tx[3]).toMatch(/^INSERT INTO telegram_deliveries/);
    expect(tx[4]).toBe("COMMIT");
    expect(tx).toHaveLength(5);
    expect(db.inUse).toBe(0);
  });

  it.each([["a lock timeout", "55P03"], ["a statement timeout", "57014"]])("treats %s as a definite failure: nothing recorded, the message closed, the claim kept", async (_name, code) => {
    const { db, transport, tg } = harness();
    db.failOn(/^SELECT \(s\.status = 'pending'/, code);
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "delivery_not_recorded" });
    expect(db.deliveries.size).toBe(0);
    expect(transport.edits.map((e) => e.text)).toEqual([staleText()]);
    expect(db.claims.get("ap-1")?.abandoned_at ?? null).toBeNull();
    expect(db.inUse).toBe(0);
  });

  it("leaves an ambiguous COMMIT to a recheck: a lost reply of an applied commit is success and the message stays untouched", async () => {
    const { db, transport, tg } = harness();
    db.before(/^INSERT INTO telegram_deliveries/, () => void (db.lostCommitReplies = 1));
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).resolves.toBeUndefined();
    expect(db.deliveries.get("ap-1")?.message_id).toBe(transport.sent[0]?.messageId);
    expect(transport.edits).toHaveLength(0);
    expect(db.claims.get("ap-1")?.abandoned_at ?? null).toBeNull();
    // The connection that lost the reply was destroyed, not reused, and the recheck ran on a fresh one under the claim lock.
    expect(db.destroyed).toBe(1);
    const tx = afterClaim(db);
    const lock = tx.findIndex((s) => s.startsWith("SELECT (c.abandoned_at IS NOT NULL) AS abandoned FROM telegram_prompt_claims c") && s.endsWith("FOR UPDATE"));
    const read = tx.findIndex((s) => s.startsWith("SELECT d.chat_id, d.message_id, (s.status"));
    expect(lock).toBeGreaterThan(0);
    expect(read).toBeGreaterThan(lock);
    expect(db.inUse).toBe(0);
  });

  it("marks the claim abandoned, atomically and before the stale edit, when a failed COMMIT recorded nothing", async () => {
    const { db, transport, tg } = harness();
    db.before(/^INSERT INTO telegram_deliveries/, () => db.failOn(/^COMMIT$/));
    let abandonedAtEdit: number | null | undefined = undefined;
    const edit = transport.editMessage.bind(transport);
    transport.editMessage = async (input) => {
      abandonedAtEdit = db.claims.get("ap-1")?.abandoned_at;
      await edit(input);
    };
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "delivery_not_recorded" });
    expect(db.deliveries.size).toBe(0);
    expect(abandonedAtEdit).toBe(NOW);
    expect(transport.edits.map((e) => e.text)).toEqual([staleText()]);
    expect(db.destroyed).toBe(1);
    // No second prompt, ever: the abandoned claim still blocks one.
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(transport.sent).toHaveLength(1);
    expect(db.inUse).toBe(0);
  });

  it("never neutralizes while the ambiguous COMMIT is unresolved, however the recheck fails", async () => {
    const lockTimeout = (db: FakePg) => db.failOn(/^SELECT \(c\.abandoned_at IS NOT NULL\) AS abandoned/, "55P03");
    const cases: [string, (db: FakePg) => void][] = [
      ["a lock timeout in the recheck", (db) => { db.before(/^INSERT INTO telegram_deliveries/, () => { db.failOn(/^COMMIT$/); lockTimeout(db); }); }],
      ["a lost reply and a lock timeout in the recheck", (db) => { db.before(/^INSERT INTO telegram_deliveries/, () => { db.lostCommitReplies = 1; lockTimeout(db); }); }],
      ["a failed delivery read in the recheck", (db) => { db.before(/^INSERT INTO telegram_deliveries/, () => { db.failOn(/^COMMIT$/); db.failOn(/^SELECT d\.chat_id, d\.message_id, \(s\.status/, "57014"); }); }],
      ["a second ambiguous COMMIT", (db) => { db.before(/^INSERT INTO telegram_deliveries/, () => { db.failOn(/^COMMIT$/); db.before(/^UPDATE telegram_prompt_claims SET abandoned_at/, () => db.failOn(/^COMMIT$/)); }); }],
    ];
    for (const [, arrange] of cases) {
      const { db, transport, tg } = harness();
      arrange(db);
      await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "delivery_not_recorded" });
      expect(transport.edits).toHaveLength(0);
      expect(db.inUse).toBe(0);
    }
  });

  it("refuses a delayed registration once the claim is abandoned: no delivery is recorded and the message is closed", async () => {
    const { db, transport, tg } = harness();
    // Between the send and the registration, the claim is marked abandoned (as a recheck of an earlier try would).
    db.before(/^SELECT \(s\.status = 'pending'/, () => void (db.claims.get("ap-1")!.abandoned_at = NOW));
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "delivery_not_recorded" });
    expect(db.deliveries.size).toBe(0);
    expect(transport.edits.map((e) => e.text)).toEqual([staleText()]);
    expect(afterClaim(db).includes("COMMIT")).toBe(false);
    expect(afterClaim(db).at(-1)).toBe("ROLLBACK");
  });

  it("records the delivery of an intent that expired before the insert, fails with not_pending and keeps the buttons until the final edit", async () => {
    const { db, transport, tg } = harness();
    db.before(/^SELECT \(s\.status = 'pending'/, () => void (db.intents.get("ap-1")!.expires_ms = NOW - 1));
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(db.deliveries.get("ap-1")?.message_id).toBe(transport.sent[0]?.messageId);
    // Pending but past its deadline is not terminal, so there is no interim edit and no stale edit.
    expect(transport.edits).toHaveLength(0);
    // Once the core settles the intent, the final edit is possible and nobody has to tap.
    db.intents.get("ap-1")!.status = "expired";
    await tg.channel.finalize("ap-1", "expired");
    expect(transport.edits).toEqual([{ chatId: OWNER.tg, messageId: db.deliveries.get("ap-1")!.message_id, text: finalText("expired", "ap-1") }]);
    expect(db.deliveries.get("ap-1")?.outcome).toBe("expired");
  });

  it("closes the message at once when the intent is already terminal at registration", async () => {
    const { db, transport, tg } = harness();
    db.before(/^SELECT \(s\.status = 'pending'/, () => void (db.intents.get("ap-1")!.status = "rejected"));
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(db.deliveries.get("ap-1")?.outcome).toBe("rejected");
    expect(transport.edits.map((e) => e.text)).toEqual([finalText("rejected", "ap-1")]);
  });

  it("keeps a recorded delivery retryable when that immediate close fails", async () => {
    const { db, transport, tg } = harness();
    db.before(/^SELECT \(s\.status = 'pending'/, () => void (db.intents.get("ap-1")!.status = "failed"));
    transport.failEdit = true;
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: null, finalized_at: null, attempts: 1 });
    transport.failEdit = false;
    db.now += 5_000;
    await tg.channel.finalize("ap-1", "failed");
    expect(db.deliveries.get("ap-1")?.outcome).toBe("failed");
  });

  it("treats a delivery already recorded for this very message as recorded: nothing to close", async () => {
    const { db, transport, tg } = harness();
    db.before(/^INSERT INTO telegram_deliveries/, () => {
      db.deliveries.set("ap-1", { user_id: OWNER.user, telegram_user_id: OWNER.tg, chat_id: OWNER.tg, message_id: "100", outcome: null, finalized_at: null });
    });
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).resolves.toBeUndefined();
    // The fake transport hands out message 100 first, which is exactly the recorded one.
    expect(transport.sent[0]?.messageId).toBe("100");
    expect(transport.edits).toHaveLength(0);
  });
});

describe("final edit", () => {
  it("is retried without another tap: a failed edit keeps the record open and schedules a bounded backoff", async () => {
    const { db, transport, tg } = await delivered("sent");
    transport.failEdit = true;
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toMatchObject({ code: "transport_failed" });
    expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: null, finalized_at: null, attempts: 1, next_attempt_at: NOW + 5_000 });
    // Not due: another call (a sweep, a duplicate report) neither edits nor counts an attempt.
    let calls = 0;
    transport.editMessage = async () => void (calls += 1);
    await tg.channel.finalize("ap-1", "sent");
    expect(calls).toBe(0);
    expect(db.deliveries.get("ap-1")?.attempts).toBe(1);
    // Due: the next sweep edits and records both columns together.
    db.now += 5_000;
    await tg.channel.finalize("ap-1", "sent");
    expect(calls).toBe(1);
    expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: "sent", finalized_at: db.now, attempts: 2 });
  });

  it("backs off with doubling delays up to the ceiling", async () => {
    const { db, transport, tg } = await delivered("failed");
    transport.failEdit = true;
    const delays: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      await expect(tg.channel.finalize("ap-1", "failed")).rejects.toMatchObject({ code: "transport_failed" });
      const row = db.deliveries.get("ap-1")!;
      delays.push(row.next_attempt_at! - db.now);
      db.now = row.next_attempt_at!;
    }
    expect(delays.slice(0, 5)).toEqual([5_000, 10_000, 20_000, 40_000, 80_000]);
    expect(Math.max(...delays)).toBe(BACKOFF_MAX_MS);
    expect(delays.at(-1)).toBe(BACKOFF_MAX_MS);
    expect(db.deliveries.get("ap-1")?.outcome).toBeNull();
  });

  it("honours a 429 retry_after, bounded", async () => {
    const { db, transport, tg } = await delivered("sent");
    transport.editError = botError(429, "Too Many Requests: retry after 120", { retry_after: 120 });
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toMatchObject({ code: "transport_failed" });
    expect(db.deliveries.get("ap-1")?.next_attempt_at).toBe(NOW + 120_000);
    db.now += 120_000;
    transport.editError = botError(429, "Too Many Requests", { retry_after: 10 ** 9 });
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toMatchObject({ code: "transport_failed" });
    expect(db.deliveries.get("ap-1")?.next_attempt_at).toBe(db.now + RETRY_AFTER_MAX_MS);
    expect(db.deliveries.get("ap-1")?.outcome).toBeNull();
  });

  it.each([
    ["not found", NOT_FOUND],
    ["cannot be edited", botError(400, "Bad Request: message can't be edited")],
  ])("closes the record on a permanent failure (%s) without retrying", async (_name, error) => {
    const { db, transport, tg } = await delivered("sent");
    transport.editError = error;
    await expect(tg.channel.finalize("ap-1", "sent")).resolves.toBeUndefined();
    expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: "sent", finalized_at: NOW });
    transport.editError = undefined;
    db.now += 10 ** 7;
    await tg.channel.finalize("ap-1", "sent");
    expect(transport.edits).toHaveLength(0);
  });

  it.each([
    ["unknown 400 wording", botError(400, "Bad Request: wording from the future")],
    ["a blocked bot", botError(403, "Forbidden: bot was blocked by the user")],
    ["a generic error", new Error("network down")],
  ])("never closes the record on %s: delivery stays possible", async (_name, error) => {
    const { db, transport, tg } = await delivered("sent");
    transport.editError = error;
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toMatchObject({ code: "transport_failed" });
    expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: null, finalized_at: null });
    transport.editError = undefined;
    db.now += 5_000;
    await tg.channel.finalize("ap-1", "sent");
    expect(db.deliveries.get("ap-1")?.outcome).toBe("sent");
  });

  it("times out a hung edit and schedules the retry", async () => {
    const { db, transport, tg } = await delivered("sent", { transportTimeoutMs: 20 });
    transport.editMessage = () => new Promise(() => undefined);
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toMatchObject({ code: "transport_failed" });
    expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: null, attempts: 1, next_attempt_at: NOW + 5_000 });
    expect(db.inUse).toBe(0);
  });

  it("uses only the stored terminal outcome, never the caller's hint", async () => {
    const { db, transport, tg } = await delivered("failed");
    await tg.channel.finalize("ap-1", "sent");
    expect(transport.edits.map((e) => e.text)).toEqual([finalText("failed", "ap-1")]);
    expect(db.deliveries.get("ap-1")?.outcome).toBe("failed");
    const other = await delivered("rejected");
    await other.tg.channel.finalize("ap-1", "expired");
    expect(other.transport.edits.map((e) => e.text)).toEqual([finalText("rejected", "ap-1")]);
    expect(other.db.deliveries.get("ap-1")?.outcome).toBe("rejected");
    // And a hint cannot close an intent the core has not finished.
    const pending = await delivered("approved");
    await pending.tg.channel.finalize("ap-1", "sent");
    expect(pending.transport.edits).toHaveLength(0);
  });

  it("lets exactly one of many concurrent finalizers, in one process or several, edit", async () => {
    const { db, transport, tg } = await delivered("sent");
    const other = replica(db);
    let calls = 0;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => void (open = resolve));
    for (const t of [transport, other.transport]) {
      t.editMessage = async () => {
        calls += 1;
        await gate;
      };
    }
    const all = Promise.all([
      tg.channel.finalize("ap-1", "sent"),
      tg.channel.finalize("ap-1", "sent"),
      other.tg.channel.finalize("ap-1", "sent"),
      other.tg.channel.finalize("ap-1", "sent"),
      tg.channel.finalize("ap-1", "sent"),
    ]);
    await settle();
    // The lease is taken before any network call, so the late finalizers found the row not due.
    expect(calls).toBe(1);
    expect(db.deliveries.get("ap-1")).toMatchObject({ attempts: 1, outcome: null });
    expect(db.inUse).toBe(0);
    open();
    await all;
    expect(calls).toBe(1);
    expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: "sent", attempts: 1 });
  });

  it("holds no pooled connection while Telegram is called, even with a pool of one", async () => {
    const { db, transport, tg } = await delivered("sent");
    db.maxClients = 1;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => void (open = resolve));
    transport.editMessage = () => gate;
    const finalizing = tg.channel.finalize("ap-1", "sent");
    await settle();
    expect(db.inUse).toBe(0);
    await expect(db.pool().query("SELECT status FROM send_intents WHERE approval_id = $1 AND user_id = $2", ["ap-1", OWNER.user])).resolves.toMatchObject({ rows: [{ status: "sent" }] });
    open();
    await finalizing;
    expect(db.peakInUse).toBe(1);
  });

  it("recovers from a process crash during the edit: the lease runs out and another replica finishes", async () => {
    const crashing = await delivered("sent");
    // The first process leases the edit and never returns (it is gone), so it never records or reschedules.
    crashing.transport.editMessage = () => new Promise(() => undefined);
    void crashing.tg.channel.finalize("ap-1", "sent").catch(() => undefined);
    await settle();
    expect(crashing.db.deliveries.get("ap-1")).toMatchObject({ outcome: null, attempts: 1 });
    const survivor = replica(crashing.db);
    // Within the lease nobody else edits ...
    await survivor.tg.channel.finalize("ap-1", "sent");
    expect(survivor.transport.edits).toHaveLength(0);
    // ... and after it the recovery sweep does.
    crashing.db.now += 3 * 10_000 + 5_000;
    await survivor.tg.channel.finalize("ap-1", "sent");
    expect(survivor.transport.edits.map((e) => e.text)).toEqual([finalText("sent", "ap-1")]);
    expect(crashing.db.deliveries.get("ap-1")).toMatchObject({ outcome: "sent", attempts: 2 });
  });

  it("repeats an unrecorded edit after its lease when recording failed", async () => {
    const { db, transport, tg } = await delivered("sent");
    db.failOn(/^UPDATE telegram_deliveries SET outcome = \$2/, "08006");
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toMatchObject({ code: "08006" });
    expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: null, finalized_at: null });
    expect(transport.edits).toHaveLength(1);
    await tg.channel.finalize("ap-1", "sent");
    expect(transport.edits).toHaveLength(1);
    db.now += 3 * 10_000 + 5_000;
    await tg.channel.finalize("ap-1", "sent");
    expect(transport.edits).toHaveLength(2);
    expect(db.deliveries.get("ap-1")?.outcome).toBe("sent");
  });

  it("does not shorten a newer lease when an old attempt reports its failure late", async () => {
    const { db, transport, tg } = await delivered("sent");
    const other = replica(db);
    let fail: (reason: unknown) => void = () => undefined;
    transport.editMessage = () => new Promise((_, reject) => void (fail = reject));
    const slow = tg.channel.finalize("ap-1", "sent").catch(() => undefined);
    await settle();
    db.now += 3 * 10_000 + 5_000;
    // A second replica takes over the expired lease and is still editing when the first attempt finally fails.
    let release: () => void = () => undefined;
    other.transport.editMessage = () => new Promise<void>((resolve) => void (release = resolve));
    const takeover = other.tg.channel.finalize("ap-1", "sent");
    await settle();
    expect(db.deliveries.get("ap-1")?.attempts).toBe(2);
    const lease = db.deliveries.get("ap-1")!.next_attempt_at;
    fail(new Error("late failure"));
    await slow;
    expect(db.deliveries.get("ap-1")?.next_attempt_at).toBe(lease);
    release();
    await takeover;
    expect(db.deliveries.get("ap-1")?.outcome).toBe("sent");
  });

  it("answers a tap while a retry is due with that very retry, and a tap while it is not due with nothing", async () => {
    const { callbackUpdate } = await import("./telegram-fakes.js");
    const { db, transport, tg } = await delivered("sent");
    transport.failEdit = true;
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toBeDefined();
    transport.failEdit = false;
    await tg.handleUpdate(callbackUpdate({}));
    expect(transport.edits).toHaveLength(0);
    db.now += 5_000;
    await tg.handleUpdate(callbackUpdate({}));
    expect(transport.edits.map((e) => e.text)).toEqual([finalText("sent", "ap-1")]);
    expect(db.deliveries.get("ap-1")?.outcome).toBe("sent");
  });

  it("surfaces a database failure while leasing as a fixed timeout or the raw failure, without editing", async () => {
    const { db, transport, tg } = await delivered("sent");
    db.failOn(/^UPDATE telegram_deliveries d SET attempts/, "55P03");
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toMatchObject({ code: "timeout" });
    expect(transport.edits).toHaveLength(0);
  });
});
