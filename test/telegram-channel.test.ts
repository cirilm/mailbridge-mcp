import { describe, expect, it } from "vitest";
import { approvalText, clip, finalText } from "../src/telegram/format.js";
import { botApiTransport } from "../src/telegram/transport.js";
import { FakePg, NOW, OWNER, harness, requestFor } from "./telegram-fakes.js";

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
    expect(finalText("expired", "ap-1")).toMatch(/not approved and was not sent/);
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

describe("finalize", () => {
  async function delivered() {
    const h = harness();
    await h.tg.channel.requestApproval(requestFor("ap-1"));
    h.transport.edits.length = 0;
    return h;
  }

  it.each(["sent", "rejected", "expired", "failed"] as const)("closes the message as %s and sets outcome and finalized_at together", async (outcome) => {
    const { db, transport, tg } = await delivered();
    await tg.channel.finalize("ap-1", outcome);
    const row = db.deliveries.get("ap-1")!;
    expect(row.outcome).toBe(outcome);
    expect(row.finalized_at).toBe(NOW);
    expect(transport.edits).toEqual([{ chatId: OWNER.tg, messageId: row.message_id, text: finalText(outcome, "ap-1") }]);
  });

  it("is idempotent and the first outcome wins", async () => {
    const { db, transport, tg } = await delivered();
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

  it("keeps the recorded outcome when the edit fails, and reports a fixed error", async () => {
    const { db, transport, tg } = await delivered();
    transport.failEdit = true;
    await expect(tg.channel.finalize("ap-1", "sent")).rejects.toMatchObject({ code: "transport_failed" });
    expect(db.deliveries.get("ap-1")?.outcome).toBe("sent");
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
