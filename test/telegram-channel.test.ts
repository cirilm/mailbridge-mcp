import { describe, expect, it } from "vitest";
import { approvalText, clip, finalText, shortRef, staleText } from "../src/telegram/format.js";
import { botApiTransport } from "../src/telegram/transport.js";
import { FakePg, NOW, OWNER, type FakeTransport, harness, requestFor } from "./telegram-fakes.js";

describe("approval text", () => {
  const base = { approvalId: "ap-1", accountLabel: "Work", accountAddress: "me@example.test", recipients: ["a@example.test"], bccCount: 0, subject: "Hi", attachmentNames: [], expiresAt: NOW + 600_000 };

  it("shows To/Cc, a Bcc count and attachment names, and states that the body is not shown", () => {
    const text = approvalText({ ...base, recipients: ["a@example.test", "b@example.test"], bccCount: 2, attachmentNames: ["plan.pdf", "x.png"] });
    expect(text).toContain("To/Cc (2): a@example.test, b@example.test");
    expect(text).toContain("Bcc: 2 hidden recipients (addresses not shown)");
    expect(text).toContain("Attachments (2): plan.pdf, x.png");
    expect(text).toContain("Expires: 2027-01-15 08:10 UTC");
    expect(text).toContain("The message text is not shown here.");
    expect(approvalText({ ...base, bccCount: 0 })).not.toContain("Bcc");
  });

  it("neutralizes control, bidi and zero-width characters and collapses line breaks", () => {
    const text = approvalText({ ...base, subject: "Pay\u202Egnp.exe\u200B\nnow\r\n\tplease\u0007" });
    expect(text).toContain("Subject: Pay gnp.exe now please");
    expect(text).not.toMatch(/[\u202E\u200B\u0007\t\r]/);
  });

  it("truncates every field and caps the list lengths", () => {
    const text = approvalText({
      ...base,
      accountLabel: "L".repeat(500),
      subject: "S".repeat(5000),
      recipients: Array.from({ length: 40 }, (_, i) => `${"r".repeat(300)}${i}@example.test`),
      attachmentNames: Array.from({ length: 30 }, (_, i) => `${"f".repeat(300)}${i}.pdf`),
    });
    expect(text.length).toBeLessThan(4096);
    expect(text).toContain("To/Cc (40):");
    expect(text).toContain("and 25 more");
    expect(text).toContain("Attachments (30):");
    expect(text).toContain("and 20 more");
    expect(text).toContain("…");
  });

  it("never splits a surrogate pair when truncating", () => {
    const out = clip("😀".repeat(100), 11);
    expect(out).toBe(`${"😀".repeat(5)}…`);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("uses a placeholder for an empty subject and ignores everything outside the named fields", () => {
    const text = approvalText({ ...base, subject: " \n ", body: "SECRET BODY", token: "tok" } as typeof base);
    expect(text).toContain("Subject: (no subject)");
    expect(text).not.toContain("SECRET BODY");
    expect(text).not.toContain("tok");
  });

  it("closes each outcome with wording that is true, and the failed wording is safe for an unknown send", () => {
    expect(finalText("sent", "ap-1")).toMatch(/was sent/);
    expect(finalText("rejected", "ap-1")).toMatch(/not sent/);
    const expired = finalText("expired", "ap-1");
    expect(expired).toBe(`Expired. The email was not sent.\nRef: ${shortRef("ap-1")}`);
    // Expiry can follow an approval that was recorded but not yet submitted, so it must not claim non-approval.
    expect(expired).not.toMatch(/not approved/i);
    const failed = finalText("failed", "ap-1");
    expect(failed).toMatch(/could not be confirmed/);
    expect(failed).toMatch(/Check the Sent folder/);
    expect(failed).not.toMatch(/was not sent|was sent|successfully/i);
  });
});

describe("requestApproval", () => {
  it("sends a plain safe prompt with opaque buttons and persists the exact delivery", async () => {
    const { db, transport, tg } = harness();
    await tg.channel.requestApproval(requestFor("ap-1"));
    expect(transport.sent).toHaveLength(1);
    const sent = transport.sent[0]!;
    expect(sent.chatId).toBe(OWNER.tg);
    expect(sent.buttons).toEqual([[{ text: "Approve", callbackData: "a:ap-1" }, { text: "Reject", callbackData: "r:ap-1" }]]);
    expect(sent.text).toContain("Subject: Quarterly plan");
    expect(sent.text).not.toContain("draft-1");
    expect(db.deliveries.get("ap-1")).toEqual({
      user_id: OWNER.user,
      telegram_user_id: OWNER.tg,
      chat_id: OWNER.tg,
      message_id: sent.messageId,
      outcome: null,
      finalized_at: null,
      attempts: 0,
      next_attempt_at: NOW,
    });
  });

  it("shows the database expiry, not the caller's", async () => {
    const { transport, tg } = harness();
    await tg.channel.requestApproval({ ...requestFor("ap-1"), expiresAt: NOW + 9_999_999 });
    expect(transport.sent[0]?.text).toContain("Expires: 2027-01-15 08:10 UTC");
  });

  it("is idempotent: a repeated request sends no second message", async () => {
    const { transport, tg } = harness();
    await tg.channel.requestApproval(requestFor("ap-1"));
    await tg.channel.requestApproval(requestFor("ap-1"));
    expect(transport.sent).toHaveLength(1);
  });

  it("sends Bcc as a count only, even if the caller smuggles addresses or a body into the request", async () => {
    const { transport, tg } = harness();
    await tg.channel.requestApproval({
      ...requestFor("ap-1"),
      bccCount: 3,
      bcc: ["hidden@example.test"],
      body: "BODY TEXT",
    } as ReturnType<typeof requestFor>);
    const text = transport.sent[0]!.text;
    expect(text).toContain("Bcc: 3 hidden recipients");
    expect(text).not.toContain("hidden@example.test");
    expect(text).not.toContain("BODY TEXT");
  });

  it.each([
    ["an unknown approval", (db: FakePg) => db.intents.clear()],
    ["another owner's approval", (db: FakePg) => (db.intents.get("ap-1")!.user_id = "user-b")],
    ["an approved intent", (db: FakePg) => (db.intents.get("ap-1")!.status = "approved")],
    ["an expired intent", (db: FakePg) => (db.intents.get("ap-1")!.expires_ms = NOW - 1)],
    ["a different draft", (db: FakePg) => (db.intents.get("ap-1")!.draft_id = "other")],
  ])("refuses %s without sending anything", async (_name, mutate) => {
    const { db, transport, tg } = harness();
    mutate(db);
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(transport.sent).toHaveLength(0);
  });

  it.each([
    ["unbound", null, null],
    ["a legacy chat only", null, "1001"],
  ])("refuses an owner with %s binding", async (_name, tgId, legacy) => {
    const { db, transport, tg } = harness();
    db.users.set(OWNER.user, { telegram_user_id: tgId, telegram_chat: legacy });
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_bound" });
    expect(transport.sent).toHaveLength(0);
  });

  it.each([
    ["an unsafe approval id", { approvalId: "a:b" }],
    ["an over-long approval id", { approvalId: "x".repeat(63) }],
    ["a negative Bcc count", { bccCount: -1 }],
    ["a fractional Bcc count", { bccCount: 1.5 }],
    ["non-string recipients", { recipients: [1] }],
    ["a missing subject", { subject: undefined }],
  ])("rejects %s as a malformed request", async (_name, patch) => {
    const { transport, tg } = harness();
    await expect(tg.channel.requestApproval({ ...requestFor("ap-1"), ...patch } as never)).rejects.toMatchObject({ code: "invalid_request" });
    expect(transport.sent).toHaveLength(0);
  });

  it("reports a Telegram failure with a fixed error and records nothing", async () => {
    const { db, transport, tg } = harness();
    transport.failSend = true;
    const error = await tg.channel.requestApproval(requestFor("ap-1")).catch((e: Error) => e);
    expect(error).toMatchObject({ code: "transport_failed", message: "Telegram did not accept the request." });
    expect(String((error as Error).message)).not.toContain("details");
    expect(db.deliveries.size).toBe(0);
  });

  it("refuses to record a message that landed in another chat and removes its buttons", async () => {
    const { db, transport, tg } = harness();
    transport.landInChat = "999";
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "transport_failed" });
    expect(db.deliveries.size).toBe(0);
    expect(transport.edits).toHaveLength(1);
    expect(transport.edits[0]?.text).toMatch(/no longer active/);
  });

  it("removes the buttons when the delivery cannot be recorded", async () => {
    const { db, transport, tg } = harness();
    db.failOn(/^INSERT INTO telegram_deliveries/);
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "delivery_not_recorded" });
    expect(transport.edits[0]?.text).toMatch(/no longer active/);
    expect(db.deliveries.size).toBe(0);
  });

  it("lets a concurrent duplicate lose cleanly: one recorded delivery, the stray message neutralized", async () => {
    const { db, transport, tg } = harness();
    db.before(/^INSERT INTO telegram_deliveries/, () => {
      db.deliveries.set("ap-1", { user_id: OWNER.user, telegram_user_id: OWNER.tg, chat_id: OWNER.tg, message_id: "55", outcome: null, finalized_at: null });
    });
    await tg.channel.requestApproval(requestFor("ap-1"));
    expect(db.deliveries.get("ap-1")?.message_id).toBe("55");
    expect(transport.edits).toHaveLength(1);
  });

  it("times out a hung Telegram call", async () => {
    const { transport, tg } = harness({ transportTimeoutMs: 20 });
    transport.sendMessage = () => new Promise(() => undefined);
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "transport_failed" });
  });
});

/** Holds `sendMessage` open until `release()`, counting the calls that reached the transport. */
function gatedSend(transport: FakeTransport) {
  const send = transport.sendMessage.bind(transport);
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => void (open = resolve));
  const state = { calls: 0, release: () => open() };
  transport.sendMessage = async (input) => {
    state.calls += 1;
    await gate;
    return send(input);
  };
  return state;
}

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

const claimInserts = (db: FakePg): number => db.statements.filter((s) => s.startsWith("INSERT INTO telegram_prompt_claims")).length;

describe("requestApproval claims", () => {
  it("sends one prompt for three concurrent identical requests: the claim holder delivers, duplicates without a delivery are not_pending", async () => {
    const { db, transport, tg } = harness();
    const gate = gatedSend(transport);
    const all = Promise.all([1, 2, 3].map(() => tg.channel.requestApproval(requestFor("ap-1")).then(() => "ok", (e: { code: string }) => e.code)));
    await settle();
    expect(gate.calls).toBe(1);
    gate.release();
    const results = await all;
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "not_pending")).toHaveLength(2);
    expect(transport.sent).toHaveLength(1);
    expect(db.deliveries.size).toBe(1);
    expect(db.deliveries.get("ap-1")?.message_id).toBe(transport.sent[0]?.messageId);
    expect(db.claims.size).toBe(1);
    expect(transport.edits).toHaveLength(0);
    expect(db.inUse).toBe(0);
    // Once the delivery is recorded, a duplicate is idempotent.
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).resolves.toBeUndefined();
    expect(transport.sent).toHaveLength(1);
  });

  it("commits the claim and returns the connection before Telegram is called", async () => {
    const { db, transport, tg } = harness();
    db.maxClients = 1;
    const gate = gatedSend(transport);
    const request = tg.channel.requestApproval(requestFor("ap-1"));
    await settle();
    // Telegram is in flight: the claim is durable, no connection is checked out and no transaction is open.
    expect(gate.calls).toBe(1);
    expect(db.claims.has("ap-1")).toBe(true);
    expect(db.inUse).toBe(0);
    const statements = db.statements.slice();
    expect(statements.at(-1)).toBe("COMMIT");
    // The only pooled connection stays usable meanwhile, so nothing queues behind the network call.
    await expect(db.pool().query("SELECT status FROM send_intents WHERE approval_id = $1 AND user_id = $2", ["ap-1", OWNER.user])).resolves.toMatchObject({ rows: [{ status: "pending" }] });
    gate.release();
    await request;
    expect(db.deliveries.size).toBe(1);
    expect(db.inUse).toBe(0);
  });

  it("holds no pooled connection over the network even with a pool of one and many callers", async () => {
    const { db, transport, tg } = harness();
    db.maxClients = 1;
    const gate = gatedSend(transport);
    const all = Promise.all(Array.from({ length: 5 }, () => tg.channel.requestApproval(requestFor("ap-1")).catch((e: unknown) => e)));
    await settle();
    gate.release();
    await all;
    expect(transport.sent).toHaveLength(1);
    expect(db.peakInUse).toBe(1);
    expect(db.inUse).toBe(0);
  });

  it("locks per approval: different approvals are not serialized", async () => {
    const { db, transport, tg } = harness();
    db.addIntent("ap-2", OWNER.user, "draft-2");
    const gate = gatedSend(transport);
    const all = Promise.all([
      tg.channel.requestApproval(requestFor("ap-1")),
      tg.channel.requestApproval({ ...requestFor("ap-2"), draftId: "draft-2" }),
    ]);
    await settle();
    expect(gate.calls).toBe(2);
    gate.release();
    await all;
    expect(db.deliveries.size).toBe(2);
    expect(db.claims.size).toBe(2);
  });

  it("rechecks intent and binding in the claim transaction: nothing is claimed or sent otherwise", async () => {
    const { db, transport, tg } = harness();
    db.intents.get("ap-1")!.status = "rejected";
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    db.intents.get("ap-1")!.status = "pending";
    db.users.get(OWNER.user)!.telegram_user_id = null;
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_bound" });
    expect(db.claims.size).toBe(0);
    expect(claimInserts(db)).toBe(0);
    expect(transport.sent).toHaveLength(0);
    expect(db.inUse).toBe(0);
  });

  it("is idempotent when a delivery is already recorded: no claim insert and no second send", async () => {
    const { db, transport, tg } = harness();
    await tg.channel.requestApproval(requestFor("ap-1"));
    await tg.channel.requestApproval(requestFor("ap-1"));
    expect(claimInserts(db)).toBe(1);
    expect(transport.sent).toHaveLength(1);
  });

  it("treats a claim conflict as idempotent when the winner recorded its delivery meanwhile", async () => {
    const { db, transport, tg } = harness();
    db.before(/^INSERT INTO telegram_prompt_claims/, () => {
      db.claims.set("ap-1", { user_id: OWNER.user });
      db.deliveries.set("ap-1", { user_id: OWNER.user, telegram_user_id: OWNER.tg, chat_id: OWNER.tg, message_id: "55", outcome: null, finalized_at: null });
    });
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).resolves.toBeUndefined();
    expect(transport.sent).toHaveLength(0);
  });

  it("refuses a duplicate whose claim is held by a caller that has not recorded a delivery", async () => {
    const { db, transport, tg } = harness();
    db.claims.set("ap-1", { user_id: OWNER.user });
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(transport.sent).toHaveLength(0);
    expect(db.inUse).toBe(0);
  });

  it("never releases the claim after a failed send: the retry is refused and no second prompt is sent", async () => {
    const { db, transport, tg } = harness();
    const send = transport.sendMessage.bind(transport);
    let calls = 0;
    transport.sendMessage = async (input) => {
      calls += 1;
      if (calls === 1) throw new Error("synthetic telegram failure");
      return send(input);
    };
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "transport_failed" });
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(calls).toBe(1);
    expect(db.claims.has("ap-1")).toBe(true);
    expect(db.deliveries.size).toBe(0);
    expect(db.inUse).toBe(0);
  });

  it("sends once when the first send times out and a caller was queued behind it", async () => {
    const { db, transport, tg } = harness({ transportTimeoutMs: 20 });
    let hung = 0;
    transport.sendMessage = () => {
      hung += 1;
      return new Promise(() => undefined);
    };
    const results = await Promise.all([1, 2].map(() => tg.channel.requestApproval(requestFor("ap-1")).catch((e: unknown) => e)));
    expect(results.map((r) => (r as { code: string }).code).sort()).toEqual(["not_pending", "transport_failed"]);
    expect(hung).toBe(1);
    // The claim survives the timeout, so a later retry cannot send either.
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(hung).toBe(1);
    expect(db.claims.has("ap-1")).toBe(true);
    expect(db.deliveries.size).toBe(0);
    expect(db.inUse).toBe(0);
  });

  it("removes the buttons of a message that is sent after the caller gave up, without recording a delivery", async () => {
    const { db, transport, tg } = harness({ transportTimeoutMs: 20 });
    let late: (value: { chatId: string; messageId: string }) => void = () => undefined;
    transport.sendMessage = () => new Promise((resolve) => void (late = resolve));
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "transport_failed" });
    expect(transport.edits).toHaveLength(0);
    late({ chatId: OWNER.tg, messageId: "777" });
    await settle();
    expect(transport.edits).toEqual([{ chatId: OWNER.tg, messageId: "777", text: staleText() }]);
    expect(db.deliveries.size).toBe(0);
    expect(db.claims.has("ap-1")).toBe(true);
  });

  it("ignores a late result that is unusable and a late failure", async () => {
    const { db, transport, tg } = harness({ transportTimeoutMs: 20 });
    let late: (value: unknown) => void = () => undefined;
    transport.sendMessage = () => new Promise((resolve) => void (late = resolve as typeof late));
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "transport_failed" });
    transport.editMessage = () => new Promise(() => undefined);
    late({ chatId: OWNER.tg, messageId: "not-a-number" });
    await settle(60);
    expect(db.deliveries.size).toBe(0);
    // A result that never arrives, or an edit that hangs, neither throws nor leaks an unhandled rejection.
    db.addIntent("ap-2", OWNER.user, "draft-2");
    transport.sendMessage = () => Promise.reject(new Error("synthetic late failure"));
    await expect(tg.channel.requestApproval({ ...requestFor("ap-2"), draftId: "draft-2" })).rejects.toMatchObject({ code: "transport_failed" });
    await settle(60);
  });

  it("answers a lock timeout in the claim transaction with the fixed timeout error and never calls Telegram", async () => {
    const { db, transport, tg } = harness();
    db.failOn(/^SELECT s\.status/, "55P03");
    const error = await tg.channel.requestApproval(requestFor("ap-1")).catch((e: Error) => e);
    expect(error).toMatchObject({ code: "timeout", message: "The Telegram operation timed out." });
    db.failOn(/^INSERT INTO telegram_prompt_claims/, "57014");
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "timeout" });
    expect(transport.sent).toHaveLength(0);
    expect(db.claims.size).toBe(0);
    expect(db.inUse).toBe(0);
  });

  it("bounds the wait for a pooled connection and returns a late connection to the pool", async () => {
    const { db, transport, tg } = harness({ transportTimeoutMs: 20 });
    db.maxClients = 1;
    const pool = db.pool();
    const held = await pool.connect();
    const error = await tg.channel.requestApproval(requestFor("ap-1")).catch((e: Error) => e);
    expect(error).toMatchObject({ code: "timeout" });
    held.release();
    await settle();
    // The abandoned connect resolved after the timeout and was released again, not leaked.
    expect(db.inUse).toBe(0);
    expect(transport.sent).toHaveLength(0);
  });

  it("rolls back and destroys a connection that cannot be rolled back", async () => {
    const { db, transport, tg } = harness();
    db.failOn(/^ROLLBACK$/);
    db.intents.clear();
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_pending" });
    expect(db.destroyed).toBe(1);
    expect(db.inUse).toBe(0);
    expect(transport.sent).toHaveLength(0);
  });

  it("sends nothing and leaves no claim when the claim cannot be committed", async () => {
    const { db, transport, tg } = harness();
    db.failOn(/^COMMIT$/);
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toBeDefined();
    expect(transport.sent).toHaveLength(0);
    expect(db.claims.size).toBe(0);
    expect(db.deliveries.size).toBe(0);
    expect(db.inUse).toBe(0);
  });

  it("returns the connection after an invalid or unbound request", async () => {
    const { db, tg } = harness();
    await expect(tg.channel.requestApproval(requestFor("ap-missing"))).rejects.toMatchObject({ code: "not_pending" });
    db.users.get(OWNER.user)!.telegram_user_id = null;
    await expect(tg.channel.requestApproval(requestFor("ap-1"))).rejects.toMatchObject({ code: "not_bound" });
    expect(db.inUse).toBe(0);
  });
});

describe("finalize", () => {
  /** A delivered approval whose intent the core has since moved to `status`. */
  async function delivered(status = "sent") {
    const h = harness();
    await h.tg.channel.requestApproval(requestFor("ap-1"));
    h.transport.edits.length = 0;
    h.db.intents.get("ap-1")!.status = status;
    return h;
  }

  it.each([
    ["sent", "sent"],
    ["rejected", "rejected"],
    ["expired", "expired"],
    ["failed", "failed"],
    ["unknown", "failed"],
  ] as const)("closes the message of a %s intent as %s and sets outcome and finalized_at together", async (status, outcome) => {
    const { db, transport, tg } = await delivered(status);
    await tg.channel.finalize("ap-1", outcome);
    const row = db.deliveries.get("ap-1")!;
    expect(row.outcome).toBe(outcome);
    expect(row.finalized_at).toBe(NOW);
    expect(transport.edits).toEqual([{ chatId: OWNER.tg, messageId: row.message_id, text: finalText(outcome, "ap-1") }]);
  });

  it("is idempotent and the stored outcome wins over any later hint", async () => {
    const { db, transport, tg } = await delivered("sent");
    await tg.channel.finalize("ap-1", "sent");
    await tg.channel.finalize("ap-1", "sent");
    await tg.channel.finalize("ap-1", "failed");
    expect(db.deliveries.get("ap-1")?.outcome).toBe("sent");
    expect(transport.edits).toHaveLength(1);
  });

  it("does nothing for an approval that was never delivered", async () => {
    const { transport, tg } = harness();
    await tg.channel.finalize("ap-1", "expired");
    expect(transport.edits).toHaveLength(0);
  });

  it("never edits for an intent that is not terminal, whatever the hint says", async () => {
    for (const status of ["pending", "approved", "sending"]) {
      const { db, transport, tg } = await delivered(status);
      await tg.channel.finalize("ap-1", "sent");
      await tg.channel.finalize("ap-1", "expired");
      expect(transport.edits).toHaveLength(0);
      expect(db.deliveries.get("ap-1")).toMatchObject({ outcome: null, finalized_at: null, attempts: 0 });
    }
  });

  it("rejects an unknown outcome or a malformed id", async () => {
    const { tg } = await delivered();
    await expect(tg.channel.finalize("ap-1", "unknown" as never)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(tg.channel.finalize("a:b", "sent")).rejects.toMatchObject({ code: "invalid_request" });
  });
});

describe("botApiTransport", () => {
  function fakeApi() {
    const calls: { fn: string; args: unknown[] }[] = [];
    let editError: unknown;
    const api = {
      sendMessage: async (...args: unknown[]) => {
        calls.push({ fn: "sendMessage", args });
        return { message_id: 42, chat: { id: 1001 } };
      },
      editMessageText: async (...args: unknown[]) => {
        calls.push({ fn: "editMessageText", args });
        if (editError !== undefined) throw editError;
        return true;
      },
      answerCallbackQuery: async (...args: unknown[]) => {
        calls.push({ fn: "answerCallbackQuery", args });
        return true;
      },
    };
    return { api, calls, failEdit: (e: unknown) => (editError = e) };
  }

  it("sends plain text with previews off and an inline keyboard, and returns canonical ids", async () => {
    const { api, calls } = fakeApi();
    const transport = botApiTransport(api as never);
    const sent = await transport.sendMessage({ chatId: "1001", text: "hi", buttons: [[{ text: "Approve", callbackData: "a:x" }]] });
    expect(sent).toEqual({ chatId: "1001", messageId: "42" });
    expect(calls[0]?.args).toEqual(["1001", "hi", { link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: "a:x" }]] } }]);
    expect(JSON.stringify(calls)).not.toContain("parse_mode");
  });

  it("removes the keyboard on edit and treats 'message is not modified' as success", async () => {
    const { api, calls, failEdit } = fakeApi();
    const transport = botApiTransport(api as never);
    await transport.editMessage({ chatId: "1001", messageId: "42", text: "done" });
    expect(calls[0]?.args).toEqual(["1001", 42, "done", { link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [] } }]);
    failEdit({ description: "Bad Request: message is not modified: specified new message content..." });
    await expect(transport.editMessage({ chatId: "1001", messageId: "42", text: "done" })).resolves.toBeUndefined();
    failEdit({ description: "Bad Request: message to edit not found" });
    await expect(transport.editMessage({ chatId: "1001", messageId: "42", text: "done" })).rejects.toBeDefined();
  });

  it("answers callbacks without an alert or caching", async () => {
    const { api, calls } = fakeApi();
    await botApiTransport(api as never).answerCallback({ callbackQueryId: "q", text: "ok" });
    expect(calls[0]?.args).toEqual(["q", { text: "ok", show_alert: false, cache_time: 0 }]);
  });

  it("rejects a response with an unusable identifier", async () => {
    const { api } = fakeApi();
    api.sendMessage = async () => ({ message_id: 1.5, chat: { id: 1001 } });
    await expect(botApiTransport(api as never).sendMessage({ chatId: "1001", text: "hi" })).rejects.toMatchObject({ code: "transport_failed" });
  });
});
