import { describe, expect, it } from "vitest";
import type { Account } from "../src/adapters/types.js";
import { checkDraft, checkSend, issueApproval, verifyApproval } from "../src/policy/sendPolicy.js";

const account = (sendPolicy: Account["sendPolicy"]): Account => ({
  accountId: "acc_1",
  userId: "usr_1",
  provider: "gmail",
  address: "alex@example.com",
  label: "Work",
  mailboxType: "own",
  sendPolicy,
  isDefault: true,
  status: "ok",
});

describe("send policy", () => {
  it("never lets draft_only accounts send", () => {
    expect(checkSend(account("draft_only")).allowed).toBe(false);
    expect(checkSend(account("confirm")).allowed).toBe(true);
  });

  it("applies deny and allow rules to all recipients", () => {
    const input = { to: [{ email: "a@good.com" }], bcc: [{ email: "x@evil.com" }], subject: "hi" };
    expect(checkDraft(input, { deny: ["@evil.com"] }).allowed).toBe(false);
    expect(checkDraft(input, { allow: ["@good.com"] }).allowed).toBe(false);
    expect(checkDraft({ to: [{ email: "a@good.com" }], subject: "hi" }, { allow: ["@good.com"] }).allowed).toBe(true);
  });

  it("binds approvals to user, draft, content and time", () => {
    const t = issueApproval("usr_1", "d1", "hash", 0);
    expect(verifyApproval(t, t.token, "usr_1", "d1", "hash", 1000)).toBe(true);
    expect(verifyApproval(t, t.token, "usr_2", "d1", "hash", 1000)).toBe(false);
    expect(verifyApproval(t, t.token, "usr_1", "d1", "changed", 1000)).toBe(false);
    expect(verifyApproval(t, t.token, "usr_1", "d1", "hash", 11 * 60 * 1000)).toBe(false);
  });
});
