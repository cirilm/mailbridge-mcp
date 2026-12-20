/**
 * Telegram send approval (grammY). Planned for P1.
 *
 * Flow:
 *  1. send_draft on a `confirm` account → service re-reads the draft, computes its content hash,
 *     stores an ApprovalToken (src/policy/sendPolicy.ts) in Redis with a 10-minute TTL.
 *  2. Bot sends the user: account, recipients, subject, attachment names + Approve / Reject buttons.
 *     The callback data carries only an opaque approval id, never the token itself.
 *  3. Approve → token is consumed (single use, Redis GETDEL), draft is re-read, hash compared, then sent.
 *
 * Users link Telegram during onboarding via a one-time /start code; chat id is stored in users.telegram_chat.
 */
export interface ApprovalRequest {
  userId: string;
  accountLabel: string;
  draftId: string;
  recipients: string[];
  subject: string;
  attachmentNames: string[];
}

export interface ApprovalChannel {
  requestApproval(req: ApprovalRequest): Promise<{ approvalId: string }>;
}
