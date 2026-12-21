import { provision } from "../db/imap.js";
import { createHash } from "node:crypto";
import { AdapterError } from "../adapters/errors.js";
import { assertBodyWithinLimit } from "../adapters/read.js";
import type { Account, Address, DraftInput, DraftSnapshot, WriteCapability } from "../adapters/types.js";
import { decodeBase64Bounded, MAX_ATTACHMENT_BYTES } from "../attachments/limits.js";
import { checkDraft, type RecipientRules } from "./sendPolicy.js";

export function digest(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function valid(condition: unknown): asserts condition {
  if (!condition) throw new AdapterError("invalid_draft");
}

export function header(value: string, max = 512): void {
  valid(typeof value === "string" && value.length <= max &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(value));
}

export function address(a: Address): void {
  header(a.email, 254);
  valid(/^[a-z0-9_+'=.-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(a.email));
  valid(!/(^\.|\.\.|\.@|[@.]-|-(?:\.|$))/.test(a.email));
  valid(a.email.split("@")[1]!.split(".").every((s) => s.length <= 63));
  if (a.name !== undefined) header(a.name, 128);
}

export function writable(a: Account, capability: Exclude<WriteCapability, "organize">): void {
  if ((a.provider === "imap" && !provision(a)) || a.mailboxType !== "own") throw new AdapterError("not_implemented");
  if (a.status !== "ok") throw new AdapterError("auth_expired");
  if (!a.grantedCapabilities?.includes("draft") || !a.grantedCapabilities.includes(capability)) {
    throw new AdapterError("insufficient_scope");
  }
  if (capability === "send" && a.sendPolicy !== "confirm") throw new AdapterError("policy_blocked");
  address({ email: a.address });
}

export function fileMetadata(filename: string, mime: string): void {
  header(filename, 255);
  valid(filename.trim() === filename && !/[/\\]/.test(filename) && !/^\.*$/.test(filename));
  header(mime, 128);
  valid(/^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/i.test(mime) && !/^(message|multipart)\//i.test(mime));
}

export const MAX_FILES = 10;
export function files(input: DraftInput) {
  let remaining = MAX_ATTACHMENT_BYTES;
  valid((input.attachments?.length ?? 0) <= MAX_FILES);
  return (input.attachments ?? []).map((item) => {
    if (item.kind !== "inline") throw new AdapterError("unsupported_content");
    fileMetadata(item.filename, item.mimeType);
    const content = decodeBase64Bounded(item.contentBase64, "base64", remaining);
    valid(content.toString("base64") === item.contentBase64);
    remaining -= content.length;
    return { filename: item.filename, contentType: item.mimeType, content };
  });
}

export function envelope(d: DraftInput | DraftSnapshot, rules: RecipientRules = {}): void {
  const all = [...d.to, ...d.cc ?? [], ...d.bcc ?? []];
  valid(all.length > 0 && all.length <= 50);
  all.forEach(address);
  header(d.subject);
  for (const body of [d.bodyText, d.bodyHtml]) {
    if (body !== undefined) {
      assertBodyWithinLimit(body);
      valid(!/[\0\p{Cs}]/u.test(body));
    }
  }
  if (!checkDraft({ to: all, subject: d.subject }, rules).allowed) throw new AdapterError("policy_blocked");
}

export function snapshotHash(a: Account, id: string, d: DraftSnapshot): string {
  valid(d.accountId === a.accountId && d.provider === a.provider && d.draftId === id);
  envelope(d);
  for (const sender of [d.from, d.sender ?? d.from, ...d.replyTo ?? []]) {
    address(sender);
    valid(sender.email.toLowerCase() === a.address.toLowerCase());
  }
  for (const h of d.headers ?? []) {
    valid(/^[a-z0-9-]{1,128}$/i.test(h.name) && !/^(resent-|return-path$|apparently-to$|errors-to$|disposition-notification-to$|return-receipt-to$)/i.test(h.name));
    header(h.value, 8192);
  }
  valid(d.attachments.length <= MAX_FILES);
  let size = 0;
  for (const f of d.attachments) {
    fileMetadata(f.filename, f.mimeType);
    valid(/^[a-f0-9]{64}$/.test(f.sha256) && Number.isSafeInteger(f.sizeBytes) && f.sizeBytes >= 0);
    size += f.sizeBytes;
  }
  if (size > MAX_ATTACHMENT_BYTES) throw new AdapterError("too_large");
  if (d.provider === "m365") valid(d.changeKey && d.headers);
  else valid(Buffer.isBuffer(d.rawMime) && d.rawMime.length);
  // Never trust a provider, client or adapter's contentHash.
  return digest(JSON.stringify([
    "mailbridge-draft-v1", a.userId, a.accountId, a.address, id, d.provider,
    d.from, d.sender, d.replyTo, d.to, d.cc, d.bcc, d.subject, d.bodyText, d.bodyHtml,
    d.internetMessageId, d.conversationId, d.headers, d.attachments,
    d.provider === "gmail" ? d.threadId : null,
    d.provider === "m365" ? d.changeKey : digest(d.rawMime),
  ]));
}
