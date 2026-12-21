import { describe, expect, it } from "vitest";
import { finalText } from "../src/telegram/format.js";
import { OTHER, OWNER, callbackUpdate, harness, requestFor, startUpdate } from "./telegram-fakes.js";

const GENERIC_INVALID = "This request is not valid.";

async function delivered(limits = {}) {
  const h = harness(limits);
  await h.tg.channel.requestApproval(requestFor("ap-1"));
  h.transport.edits.length = 0;
  return h;
}

const lastAnswer = (h: { transport: { answers: { text?: string }[] } }) => h.transport.answers.at(-1)?.text;

describe("button presses", () => {
  it("passes an approve press to the sink with the exact observed identity and answers it", async () => {
    const h = await delivered();
    await h.tg.handleUpdate(callbackUpdate({ data: "a:ap-1" }));
    expect(h.sink.calls).toEqual([
      { approvalId: "ap-1", decision: "approve", telegramUserId: OWNER.tg, chatId: OWNER.tg, messageId: "100" },
    ]);
    expect(lastAnswer(h)).toBe("Approval recorded.");
    // The sink may already have finished, so the press answer must not claim that a send is still under way.
    expect(lastAnswer(h)).not.toMatch(/sending/i);
    expect(h.transport.answers).toHaveLength(1);
    // Nothing is edited or finalized: the send result is not known yet, and an interim edit could overwrite it.
    expect(h.transport.edits).toHaveLength(0);
    expect(h.db.deliveries.get("ap-1")?.outcome).toBeNull();
  });

  it("finalizes a reject press as rejected", async () => {
    const h = await delivered();
    await h.tg.handleUpdate(callbackUpdate({ data: "r:ap-1" }));
    expect(h.sink.calls[0]?.decision).toBe("reject");
    expect(lastAnswer(h)).toBe("Rejected.");
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("rejected");
    expect(h.transport.edits[0]?.text).toBe(finalText("rejected", "ap-1"));
  });

  it("answers the same fixed text for every mismatch and never calls the sink", async () => {
    const h = await delivered();
    const ok = { message_id: 100, chat: { id: Number(OWNER.tg), type: "private" } };
    const cases: Record<string, Parameters<typeof callbackUpdate>[0]> = {
      "another user's press on the owner's message": { from: { id: Number(OTHER.tg), is_bot: false } },
      "a press from the right chat but a different sender": { from: { id: 4004, is_bot: false } },
      "a bot sender": { from: { id: Number(OWNER.tg), is_bot: true } },
      "a different message id": { message: { ...ok, message_id: 101 } },
      "a different chat": { message: { message_id: 100, chat: { id: 4004, type: "private" } } },
      "a group chat": { message: { message_id: 100, chat: { id: -1001, type: "supergroup" } }, from: { id: Number(OWNER.tg), is_bot: false } },
      "an unknown approval": { data: "a:ap-9" },
      "a missing message (inline message)": { message: null },
      "malformed data": { data: "approve:ap-1" },
      "oversized data": { data: `a:${"x".repeat(80)}` },
      "non-string data": { data: 5 },
      "an unsafe numeric id": { message: { message_id: 100, chat: { id: 2 ** 60, type: "private" } } },
      "a non-positive sender id": { from: { id: -5, is_bot: false } },
    };
    for (const [name, patch] of Object.entries(cases)) {
      h.transport.answers.length = 0;
      await h.tg.handleUpdate(callbackUpdate(patch));
      expect(h.transport.answers.map((a) => a.text), name).toEqual([GENERIC_INVALID]);
    }
    expect(h.sink.calls).toHaveLength(0);
    expect(h.transport.edits).toHaveLength(0);
  });

  it("rejects a press by a second user who is bound to a different account, even in their own chat", async () => {
    const h = await delivered();
    await h.tg.handleUpdate(
      callbackUpdate({ from: { id: Number(OTHER.tg), is_bot: false }, message: { message_id: 100, chat: { id: Number(OTHER.tg), type: "private" } } }),
    );
    expect(lastAnswer(h)).toBe(GENERIC_INVALID);
    expect(h.sink.calls).toHaveLength(0);
  });

  it("rejects a press once the owner's binding no longer matches the delivery", async () => {
    const h = await delivered();
    h.db.users.get(OWNER.user)!.telegram_user_id = "7777";
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(lastAnswer(h)).toBe(GENERIC_INVALID);
    expect(h.sink.calls).toHaveLength(0);
  });

  it("does not leak the sink's error and leaves the message untouched", async () => {
    const h = await delivered();
    h.sink.fail = true;
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(lastAnswer(h)).toBe("This request could not be processed. It may have expired or already been handled.");
    expect(JSON.stringify(h.transport.answers)).not.toContain("private detail");
    expect(h.transport.edits).toHaveLength(0);
    expect(h.db.intents.get("ap-1")?.status).toBe("pending");
  });

  it("answers a press after the owner already decided, without a second sink call", async () => {
    const h = await delivered();
    await h.tg.handleUpdate(callbackUpdate({ data: "a:ap-1" }));
    h.transport.edits.length = 0;
    await h.tg.handleUpdate(callbackUpdate({ data: "r:ap-1" }));
    expect(h.sink.calls).toHaveLength(1);
    expect(lastAnswer(h)).toBe("Already approved. Waiting for the send result.");
    expect(h.db.intents.get("ap-1")?.status).toBe("approved");
  });

  it("repairs a message whose buttons survived a finalization, without deciding anything", async () => {
    const h = await delivered();
    h.db.intents.get("ap-1")!.status = "sent";
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.sink.calls).toHaveLength(0);
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("sent");
    expect(h.transport.edits[0]?.text).toBe(finalText("sent", "ap-1"));
    expect(lastAnswer(h)).toBe("This request has already been handled.");
  });

  it("maps an unknown send to the failed outcome", async () => {
    const h = await delivered();
    h.db.intents.get("ap-1")!.status = "unknown";
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("failed");
    expect(h.transport.edits[0]?.text).toMatch(/could not be confirmed/);
  });

  it("re-edits a finalized message whose first edit failed", async () => {
    const h = await delivered();
    h.db.intents.get("ap-1")!.status = "sent";
    h.transport.failEdit = true;
    await expect(h.tg.channel.finalize("ap-1", "sent")).rejects.toBeDefined();
    h.transport.failEdit = false;
    // The retry is not due yet: a tap neither edits nor decides anything.
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.transport.edits).toHaveLength(0);
    expect(h.db.deliveries.get("ap-1")?.outcome).toBeNull();
    // Once it is due, the tap itself is the retry.
    h.db.now += 6_000;
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.transport.edits.at(-1)?.text).toBe(finalText("sent", "ap-1"));
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("sent");
    expect(h.sink.calls).toHaveLength(0);
  });

  it("closes an expired pending approval as expired instead of asking the sink", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.sink.calls).toHaveLength(0);
    expect(lastAnswer(h)).toBe("This request has expired.");
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("expired");
  });

  it("closes an expired approval only through the conditional pending-to-expired update", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.db.intents.get("ap-1")?.status).toBe("expired");
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("expired");
    const update = h.db.statements.findIndex((s) => s.startsWith("WITH moved AS ( UPDATE send_intents SET status = 'expired'"));
    const finalize = h.db.statements.findIndex((s) => s.startsWith("UPDATE telegram_deliveries SET outcome"));
    expect(update).toBeGreaterThan(-1);
    expect(finalize).toBeGreaterThan(update);
    expect(h.db.statements.find((s) => s.startsWith("WITH moved AS"))).toMatch(/status = 'pending' AND expires_at <= clock_timestamp\(\) RETURNING user_id, account_id, status/);
  });

  it("audits the expiry in the same statement as the update, once, for a send_draft intent", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.db.audit).toEqual([{ approval_id: "ap-1", user_id: OWNER.user, account_id: `acc-${OWNER.user}`, tool: "send_draft", result: "expired" }]);
    // No separate audit statement exists that could be lost between the update and the insert.
    expect(h.db.statements.filter((s) => s.includes("INSERT INTO audit_log"))).toHaveLength(1);
    expect(h.db.statements.filter((s) => s.includes("INSERT INTO audit_log"))[0]).toMatch(/^WITH moved AS/);
  });

  it("writes exactly one audit row for presses racing each other", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    const press = () => callbackUpdate({});
    await Promise.all([h.tg.handleUpdate(press()), h.tg.handleUpdate(press()), h.tg.handleUpdate(press())]);
    expect(h.db.audit).toHaveLength(1);
    expect(h.db.intents.get("ap-1")?.status).toBe("expired");
  });

  it("writes no second audit row when the core expired the intent first", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    // The core's own expiry (status update plus its send_draft/expired audit row) wins between the snapshot and the update.
    h.db.before(/^WITH moved AS/, () => {
      const intent = h.db.intents.get("ap-1")!;
      intent.status = "expired";
      h.db.audit.push({ approval_id: "ap-1", user_id: intent.user_id, account_id: intent.account_id, tool: "send_draft", result: "expired" });
    });
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.db.audit).toHaveLength(1);
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("expired");
    expect(lastAnswer(h)).toBe("This request has expired.");
  });

  it("writes no audit row when another writer moved the intent on", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    h.db.before(/^WITH moved AS/, () => {
      h.db.intents.get("ap-1")!.status = "failed";
    });
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.db.audit).toHaveLength(0);
  });

  it("does not record expiry when another writer closed the intent after the snapshot", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    // pending moves to failed between the lookup and the conditional update: the update matches nothing.
    h.db.before(/^WITH moved AS/, () => {
      h.db.intents.get("ap-1")!.status = "failed";
    });
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.db.intents.get("ap-1")?.status).toBe("failed");
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("failed");
    expect(h.transport.edits.at(-1)?.text).toBe(finalText("failed", "ap-1"));
    expect(lastAnswer(h)).toBe("This request has already been handled.");
    expect(h.sink.calls).toHaveLength(0);
  });

  it("finalizes nothing when the database does not consider the pending intent expired", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    // The snapshot said expired, the authoritative update disagrees (clock skew): the intent stays pending.
    h.db.before(/^WITH moved AS/, () => {
      h.db.intents.get("ap-1")!.expires_ms = h.db.now + 60_000;
    });
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.db.intents.get("ap-1")?.status).toBe("pending");
    expect(h.db.deliveries.get("ap-1")?.outcome).toBeNull();
    expect(h.transport.edits).toHaveLength(0);
    expect(lastAnswer(h)).toBe("This request could not be processed. It may have expired or already been handled.");
  });

  it("finalizes nothing when the expiry update fails", async () => {
    const h = await delivered();
    h.db.now += 600_001;
    h.db.failOn(/^WITH moved AS/);
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(h.db.intents.get("ap-1")?.status).toBe("pending");
    expect(h.db.deliveries.get("ap-1")?.outcome).toBeNull();
    expect(lastAnswer(h)).toBe("This request could not be processed. It may have expired or already been handled.");
    expect(h.sink.calls).toHaveLength(0);
  });

  it("still answers the press when editing the message fails after a decision", async () => {
    const h = await delivered();
    h.transport.failEdit = true;
    await h.tg.handleUpdate(callbackUpdate({ data: "a:ap-1" }));
    expect(lastAnswer(h)).toBe("Approval recorded.");
    expect(h.sink.calls).toHaveLength(1);
  });

  it("answers once with 'still processing' when the sink is slow, and does not answer again later", async () => {
    const h = await delivered({ handlingTimeoutMs: 20 });
    let release: () => void = () => undefined;
    h.sink.onDecision = (input) =>
      new Promise<void>((resolve) => {
        h.sink.calls.push(input);
        release = resolve;
      });
    let settled = false;
    const handling = h.tg.handleUpdate(callbackUpdate({})).then(() => void (settled = true));
    await new Promise((r) => setTimeout(r, 60));
    expect(h.transport.answers.map((a) => a.text)).toEqual(["Still processing. Check the message in a moment."]);
    // The slow work still runs, so the update (and the webhook slot it occupies) is not finished.
    expect(settled).toBe(false);
    release();
    await handling;
    expect(settled).toBe(true);
    expect(h.transport.answers).toHaveLength(1);
  });

  it("never edits the message to an interim state, so a synchronous final result is never overwritten", async () => {
    const h = await delivered();
    // Like a coordinator that sends at once: the sink approves and the final result is reported before it returns.
    const approve = h.sink.onDecision.bind(h.sink);
    h.sink.onDecision = async (input) => {
      await approve(input);
      h.db.intents.get("ap-1")!.status = "sent";
      await h.tg.channel.finalize("ap-1", "sent");
    };
    await h.tg.handleUpdate(callbackUpdate({ data: "a:ap-1" }));
    expect(h.transport.edits).toEqual([{ chatId: OWNER.tg, messageId: "100", text: finalText("sent", "ap-1") }]);
    expect(h.db.deliveries.get("ap-1")?.outcome).toBe("sent");
  });

  it("never overwrites a concurrent final result with an interim edit after an approve press", async () => {
    const h = await delivered();
    // The send result lands while the press is still being handled, after the sink returned and before the answer.
    const approve = h.sink.onDecision.bind(h.sink);
    h.sink.onDecision = async (input) => {
      await approve(input);
      h.db.intents.get("ap-1")!.status = "failed";
      setTimeout(() => void h.tg.channel.finalize("ap-1", "failed"), 0);
    };
    const answerOnce = h.transport.answerCallback.bind(h.transport);
    h.transport.answerCallback = async (input) => {
      await new Promise((r) => setTimeout(r, 20));
      await answerOnce(input);
    };
    await h.tg.handleUpdate(callbackUpdate({ data: "a:ap-1" }));
    expect(h.transport.edits.map((e) => e.text)).toEqual([finalText("failed", "ap-1")]);
  });

  it("answers a repeated press on an approved intent without editing the message", async () => {
    const h = await delivered();
    h.db.intents.get("ap-1")!.status = "sending";
    await h.tg.handleUpdate(callbackUpdate({ data: "a:ap-1" }));
    expect(lastAnswer(h)).toBe("Already approved. Waiting for the send result.");
    expect(h.transport.edits).toHaveLength(0);
    expect(h.sink.calls).toHaveLength(0);
  });

  it("survives a failing answer call and a failing lookup", async () => {
    const h = await delivered();
    h.transport.failAnswer = true;
    await expect(h.tg.handleUpdate(callbackUpdate({}))).resolves.toBeUndefined();
    expect(h.sink.calls).toHaveLength(1);
    h.transport.failAnswer = false;
    h.db.failOn(/^SELECT d\.user_id/);
    await h.tg.handleUpdate(callbackUpdate({}));
    expect(lastAnswer(h)).toBe("This request could not be processed. It may have expired or already been handled.");
    expect(h.sink.calls).toHaveLength(1);
  });

  it("ignores a redelivered update id", async () => {
    const h = await delivered();
    const update = callbackUpdate({ data: "r:ap-1" });
    await h.tg.handleUpdate(update);
    await h.tg.handleUpdate(update);
    expect(h.sink.calls).toHaveLength(1);
    expect(h.transport.answers).toHaveLength(1);
  });

  it("ignores updates it does not understand", async () => {
    const h = await delivered();
    for (const junk of [null, 5, "x", [], {}, { update_id: 1, edited_message: {} }, { callback_query: { id: 7 } }, { callback_query: { id: "" } }]) {
      await h.tg.handleUpdate(junk);
    }
    expect(h.transport.answers).toHaveLength(0);
    expect(h.transport.sent).toHaveLength(1);
  });
});

describe("/start binding", () => {
  async function withCode() {
    const h = harness({}, false);
    h.db.addUser("fresh");
    const issued = await h.tg.binding.issueCode("fresh");
    return { ...h, code: issued.code };
  }

  it("binds the private chat once and confirms without echoing the code", async () => {
    const h = await withCode();
    await h.tg.handleUpdate(startUpdate(`/start ${h.code}`));
    expect(h.db.users.get("fresh")).toEqual({ telegram_user_id: "3003", telegram_chat: "3003" });
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0]).toMatchObject({ chatId: "3003", text: "Telegram is connected. Send approvals will appear here." });
    expect(h.transport.sent[0]?.buttons).toBeUndefined();
    await h.tg.handleUpdate(startUpdate(`/start ${h.code}`));
    expect(h.transport.sent[1]?.text).toBe("This code is invalid or has expired. Ask your MailBridge operator for a new one.");
    expect(JSON.stringify(h.transport.sent)).not.toContain(h.code);
  });

  it("tells a sender with no payload how to connect, and rejects malformed or unknown codes", async () => {
    const h = await withCode();
    await h.tg.handleUpdate(startUpdate("/start"));
    expect(h.transport.sent[0]?.text).toMatch(/one-time code/);
    await h.tg.handleUpdate(startUpdate("/start not-a-code"));
    await h.tg.handleUpdate(startUpdate(`/start ${"A".repeat(43)}`));
    expect(h.transport.sent.slice(1).map((m) => m.text)).toEqual([
      "This code is invalid or has expired. Ask your MailBridge operator for a new one.",
      "This code is invalid or has expired. Ask your MailBridge operator for a new one.",
    ]);
    expect(h.db.users.get("fresh")?.telegram_user_id).toBeNull();
  });

  it("ignores /start outside a private chat, with a mismatched sender, from a bot or for another bot", async () => {
    const h = await withCode();
    const text = `/start ${h.code}`;
    await h.tg.handleUpdate(startUpdate(text, { chat: { id: -100, type: "group" } }));
    await h.tg.handleUpdate(startUpdate(text, { chat: { id: 3004, type: "private" } }));
    await h.tg.handleUpdate(startUpdate(text, { from: { id: 3003, is_bot: true } }));
    await h.tg.handleUpdate(startUpdate(`/start@SomeOtherBot ${h.code}`));
    await h.tg.handleUpdate(startUpdate(`hello /start ${h.code}`));
    expect(h.transport.sent).toHaveLength(0);
    expect(h.db.users.get("fresh")?.telegram_user_id).toBeNull();
    expect(h.db.codes.size).toBe(1);
  });

  it("accepts the configured bot username in either case", async () => {
    const h = await withCode();
    await h.tg.handleUpdate(startUpdate(`/start@mailbridgebot ${h.code}`));
    expect(h.db.users.get("fresh")?.telegram_user_id).toBe("3003");
  });

  it("replies with a generic message when binding fails unexpectedly", async () => {
    const h = await withCode();
    h.db.failOn(/^DELETE FROM telegram_binding_codes/);
    await h.tg.handleUpdate(startUpdate(`/start ${h.code}`));
    expect(h.transport.sent[0]?.text).toBe("Could not connect right now. Please try again.");
    expect(h.log.lines).toContain("telegram binding failed");
  });

  it("does not log secrets, identifiers or error text", async () => {
    const h = await withCode();
    h.db.failOn(/^DELETE FROM telegram_binding_codes/);
    await h.tg.handleUpdate(startUpdate(`/start ${h.code}`));
    expect(JSON.stringify([h.log.lines, h.log.fields])).not.toMatch(new RegExp(`${h.code}|3003|synthetic`));
  });
});
