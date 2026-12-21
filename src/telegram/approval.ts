/** Times are Unix milliseconds. Telegram identifiers are canonical decimal strings. */
export interface ApprovalRequest {
  userId: string;
  accountLabel: string;
  draftId: string;
  recipients: string[];
  subject: string;
  attachmentNames: string[];
}

export interface ApprovalChannel {
  requestApproval(req: ApprovalRequest & {
    approvalId: string;
    accountAddress: string;
    bccCount: number;
    expiresAt: number;
  }): Promise<void>;
  finalize(approvalId: string, outcome: "sent" | "rejected" | "expired" | "failed"): Promise<void>;
}

export interface ApprovalDecisionSink {
  /** Recheck the exact approval, sender, private chat and callback message against the delivery. */
  onDecision(input: {
    approvalId: string;
    decision: "approve" | "reject";
    telegramUserId: string;
    chatId: string;
    messageId: string;
  }): Promise<void>;
}

export interface TelegramBindingService {
  issueCode(userId: string): Promise<{ code: string; expiresAt: number }>;
  /** The sender's userId here is a Telegram ID. */
  consume(code: string, sender: {
    userId: string;
    chatId: string;
    chatType: string;
  }): Promise<"bound" | "invalid">;
}
