import { simpleParser } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { address, digest, envelope, files, header, snapshotHash, valid } from "../policy/draft.js";
import { AdapterError } from "./errors.js";
import type { Account, Address, DraftInput, DraftSnapshot } from "./types.js";

export function parentId(a: Account, input: DraftInput): string | undefined {
  const ref = input.replyToMessageId ?? input.forwardMessageId;
  if (ref === undefined) return;
  valid(input.replyToMessageId === undefined || input.forwardMessageId === undefined);
  valid(ref.startsWith(a.accountId + ":") && ref.length <= 2048);
  return ref.slice(a.accountId.length + 1);
}

export async function compose(a: Account, input: DraftInput, inReplyTo?: string): Promise<Buffer> {
  envelope(input);
  const mailbox = (v: Address) => ({ name: v.name ?? "", address: v.email });
  const mail = new MailComposer({
    from: a.address, to: input.to.map(mailbox), cc: input.cc?.map(mailbox), bcc: input.bcc?.map(mailbox),
    subject: input.subject, text: input.bodyText, html: input.bodyHtml, inReplyTo, references: inReplyTo,
    attachments: files(input), disableFileAccess: true, disableUrlAccess: true,
  }).compile();
  mail.keepBcc = true;
  return mail.build();
}

// Accept only a narrow, unambiguous mailbox list grammar. Permissive MIME
// parsers silently drop invalid recipients, groups and duplicate fields.
export function mailboxes(value: string): Address[] {
  header(value, 8192);
  const list: Address[] = [];
  const item = / *(?:(?:"([^"\\]*)"|([^",;:<>@()\\]+?))? *<([^<> ]+)>|([^ ,<>]+)) *(?:,|$)/y;
  while (item.lastIndex < value.length) {
    const m = item.exec(value);
    valid(list.length < 50 && m && !(item.lastIndex === value.length && m[0].endsWith(",")));
    const email = m[3] ?? m[4]!;
    const name = (m[1] ?? m[2])?.trim();
    const entry = name ? { email, name } : { email };
    address(entry);
    list.push(entry);
  }
  valid(list.length > 0);
  return list;
}

export function headerAddresses(headers: readonly { name: string; value: string }[], key: string): Address[] {
  const matches = headers.filter((h) => h.name.toLowerCase() === key);
  valid(matches.length <= 1);
  return matches.length ? mailboxes(matches[0]!.value) : [];
}

export function sameAddresses(a: readonly Address[], b: readonly Address[]): boolean {
  return a.length === b.length && a.every((v, i) => v.email.toLowerCase() === b[i]?.email.toLowerCase());
}

export async function parseGmailDraft(a: Account, draftId: string, rawMime: Buffer, threadId?: string): Promise<DraftSnapshot> {
  const end = rawMime.indexOf("\r\n\r\n");
  valid(end > 0 && end <= 65536);
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(rawMime.subarray(0, end))
    .replace(/\r\n[ \t]+/g, " ").split("\r\n");
  const headers = lines.map((line) => {
    const i = line.indexOf(":");
    valid(i > 0);
    const value = line.slice(i + 1).replace(/\t/g, " ");
    header(value, 8192);
    return { name: line.slice(0, i).toLowerCase(), value: value.trim() };
  });
  const from = headerAddresses(headers, "from");
  const sender = headerAddresses(headers, "sender");
  valid(from.length === 1 && sender.length <= 1 && headers.filter((h) => h.name === "subject").length <= 1);
  const parsed = await simpleParser(rawMime, {
    skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true,
  });
  const snapshot: DraftSnapshot = {
    accountId: a.accountId, draftId, provider: "gmail", threadId, rawMime, headers,
    from: from[0]!, sender: sender[0], replyTo: headerAddresses(headers, "reply-to"),
    to: headerAddresses(headers, "to"), cc: headerAddresses(headers, "cc"), bcc: headerAddresses(headers, "bcc"),
    subject: parsed.subject ?? "", bodyText: parsed.text, bodyHtml: parsed.html || undefined,
    attachments: parsed.attachments.map((file, i) => ({
      attachmentId: String(i), filename: file.filename ?? "", mimeType: file.contentType,
      isInline: file.contentDisposition === "inline", sizeBytes: file.content.length, sha256: digest(file.content),
    })),
    contentHash: "",
  };
  return { ...snapshot, contentHash: snapshotHash(a, draftId, snapshot) };
}

export function verifyCreated(a: Account, input: DraftInput, draft: DraftSnapshot) {
  valid(sameAddresses(input.to, draft.to) && sameAddresses(input.cc ?? [], draft.cc) && sameAddresses(input.bcc ?? [], draft.bcc));
  const pending = [...draft.attachments];
  for (const f of files(input)) {
    const index = pending.findIndex((v) => v.filename === f.filename && v.sha256 === digest(f.content));
    if (index < 0) throw new AdapterError("invalid_draft");
    pending.splice(index, 1);
  }
  valid(!pending.length || !!input.forwardMessageId);
  return { accountId: a.accountId, draftId: draft.draftId, contentHash: draft.contentHash };
}
