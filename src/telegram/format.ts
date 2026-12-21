/**
 * Text shown in Telegram. Everything that came from a mailbox or a sender is cleaned and truncated: control,
 * format (bidi, zero width) and unassigned characters become spaces, whitespace collapses, and every field has a
 * fixed length so the whole message stays far below Telegram's 4096 limit. Message bodies are never part of an
 * approval request, and nothing outside the named fields is ever read from it.
 */
export type FinalOutcome = "sent" | "rejected" | "expired" | "failed";

export const MAX_RECIPIENTS_SHOWN = 15;
export const MAX_ATTACHMENTS_SHOWN = 10;
const RECIPIENT_CHARS = 100;
const SUBJECT_CHARS = 200;
const ATTACHMENT_CHARS = 60;
const ACCOUNT_CHARS = 100;
const TEXT_UNITS_LIMIT = 3800;

const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu;

function clean(value: string): string {
  return value.replace(UNSAFE, " ").replace(/\s+/gu, " ").trim();
}

/** Cleans `value` and cuts it to at most `maxUnits` UTF-16 units without splitting a character. */
export function clip(value: unknown, maxUnits: number): string {
  const text = clean(typeof value === "string" ? value : "");
  if (text.length <= maxUnits) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > maxUnits - 1) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

function list(items: readonly string[], shown: number, each: number): string {
  const head = items.slice(0, shown).map((i) => clip(i, each)).filter((i) => i !== "");
  const more = items.length - shown;
  return more > 0 ? `${head.join(", ")} and ${more} more` : head.join(", ");
}

function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function shortRef(approvalId: string): string {
  return clip(approvalId, 8);
}

export interface SummaryInput {
  approvalId: string;
  accountLabel: string;
  accountAddress: string;
  recipients: readonly string[];
  bccCount: number;
  subject: string;
  attachmentNames: readonly string[];
  expiresAt: number;
}

/** The approval prompt. Bcc shows only a count, and the body is never shown. */
export function approvalText(input: SummaryInput): string {
  const lines = [
    "Approval needed: send this email?",
    "",
    `From: ${clip(input.accountLabel, ACCOUNT_CHARS)} <${clip(input.accountAddress, ACCOUNT_CHARS)}>`,
    `To/Cc (${input.recipients.length}): ${list(input.recipients, MAX_RECIPIENTS_SHOWN, RECIPIENT_CHARS) || "none"}`,
  ];
  if (input.bccCount > 0) lines.push(`Bcc: ${input.bccCount} hidden recipient${input.bccCount === 1 ? "" : "s"} (addresses not shown)`);
  lines.push(`Subject: ${clip(input.subject, SUBJECT_CHARS) || "(no subject)"}`);
  if (input.attachmentNames.length > 0) {
    lines.push(`Attachments (${input.attachmentNames.length}): ${list(input.attachmentNames, MAX_ATTACHMENTS_SHOWN, ATTACHMENT_CHARS)}`);
  }
  lines.push(`Expires: ${utc(input.expiresAt)}`, "The message text is not shown here.", `Ref: ${shortRef(input.approvalId)}`);
  return cap(lines.join("\n"));
}

/** Every field is already bounded, so this only guards against future edits. */
function cap(text: string): string {
  if (text.length <= TEXT_UNITS_LIMIT) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > TEXT_UNITS_LIMIT - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/**
 * Closing text per outcome. The database keeps `unknown` apart, but the interface reports it as `failed`, so the
 * failed wording is true for both a definite failure and an unconfirmed submission.
 */
export function finalText(outcome: FinalOutcome, approvalId: string): string {
  const ref = `Ref: ${shortRef(approvalId)}`;
  switch (outcome) {
    case "sent":
      return `Approved. The email was sent.\n${ref}`;
    case "rejected":
      return `Rejected. The email was not sent.\n${ref}`;
    case "expired":
      return `Expired. The email was not approved and was not sent.\n${ref}`;
    case "failed":
      return `The send did not complete or could not be confirmed. Check the Sent folder before sending again. It will not be retried automatically.\n${ref}`;
  }
}

export function decidedText(approvalId: string): string {
  return `Approval received. Waiting for the send result.\nRef: ${shortRef(approvalId)}`;
}

export function staleText(): string {
  return "This approval request is no longer active.";
}
