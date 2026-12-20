import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Account, DraftInput } from "../adapters/types.js";

export type PolicyDecision = { allowed: true } | { allowed: false; code: "policy_blocked" | "rate_limited"; reason: string };

export interface RecipientRules {
  allow?: string[]; // exact addresses or "@domain"
  deny?: string[];
}

function matches(email: string, rule: string): boolean {
  const e = email.toLowerCase();
  const r = rule.toLowerCase();
  return r.startsWith("@") ? e.endsWith(r) : e === r;
}

/** Checks before a draft is created. Sending is never allowed here; it needs send_draft + approval. */
export function checkDraft(input: DraftInput, rules: RecipientRules = {}): PolicyDecision {
  const recipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])].map((a) => a.email);
  if (recipients.length === 0) return { allowed: false, code: "policy_blocked", reason: "No recipients" };
  for (const email of recipients) {
    if (rules.deny?.some((r) => matches(email, r))) {
      return { allowed: false, code: "policy_blocked", reason: `Recipient ${email} is blocked` };
    }
    if (rules.allow && rules.allow.length > 0 && !rules.allow.some((r) => matches(email, r))) {
      return { allowed: false, code: "policy_blocked", reason: `Recipient ${email} is not on the allow list` };
    }
  }
  return { allowed: true };
}

/** Sending requires a `confirm` account. `draft_only` accounts never send through MailBridge. */
export function checkSend(account: Account): PolicyDecision {
  if (account.sendPolicy !== "confirm") {
    return {
      allowed: false,
      code: "policy_blocked",
      reason: "This account is draft_only. Review and send the draft from your mail app.",
    };
  }
  return { allowed: true };
}

export function contentHash(parts: { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string; attachmentHashes: string[] }): string {
  const h = createHash("sha256");
  h.update(JSON.stringify({ ...parts, to: [...parts.to].sort(), cc: [...parts.cc].sort(), bcc: [...parts.bcc].sort(), attachmentHashes: [...parts.attachmentHashes].sort() }));
  return h.digest("hex");
}

export interface ApprovalToken {
  token: string;
  userId: string;
  draftId: string;
  contentHash: string;
  expiresAt: number;
}

export const APPROVAL_TTL_MS = 10 * 60 * 1000;

export function issueApproval(userId: string, draftId: string, hash: string, now = Date.now()): ApprovalToken {
  return { token: randomBytes(24).toString("base64url"), userId, draftId, contentHash: hash, expiresAt: now + APPROVAL_TTL_MS };
}

/** Valid only for the same user, same draft, unchanged content, before expiry. Single use is enforced by the store. */
export function verifyApproval(
  stored: ApprovalToken,
  presented: string,
  userId: string,
  draftId: string,
  currentHash: string,
  now = Date.now(),
): boolean {
  const a = Buffer.from(stored.token);
  const b = Buffer.from(presented);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  return stored.userId === userId && stored.draftId === draftId && stored.contentHash === currentHash && now < stored.expiresAt;
}
