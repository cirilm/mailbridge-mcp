import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import { address, digest, header, snapshotHash, valid } from "../policy/draft.js";
import { compose, headerAddresses, sameAddresses } from "./draft-mime.js";
import { AdapterError } from "./errors.js";
import { hasFlag } from "./imap-read.js";
import { RAW_LIMIT } from "./imap-transport.js";
import { assertBodyWithinLimit } from "./read.js";
import type { Account, Address, DraftInput, DraftSnapshot, Message } from "./types.js";

export async function parse(source: Buffer) {
  if (source.length > RAW_LIMIT) throw new AdapterError("too_large");
  const mail = await simpleParser(source, {
    skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true,
    ignoreEmbedded: true, keepDeliveryStatus: true, maxHeadSize: 65536, maxChildNodes: 256, checksumAlgo: false,
  });
  assertBodyWithinLimit(mail.text ?? "");
  assertBodyWithinLimit(mail.html || "");
  return mail;
}

function addresses(value?: AddressObject | AddressObject[]): Address[] {
  return [value ?? []].flat().flatMap(v => v.value).flatMap(v => v.group ?? [v])
    .flatMap(v => v.address ? [{ email: v.address, name: v.name || undefined }] : []);
}

export function metadata(mail: ParsedMail, id: string) {
  return mail.attachments.map((file, i) => ({
    attachmentId: digest(JSON.stringify([id, i, file.filename, file.contentType, file.contentDisposition, digest(file.content)])),
    filename: file.filename ?? "", mimeType: file.contentType, sizeBytes: file.content.length,
    isInline: file.contentDisposition === "inline",
  }));
}

export function message(a: Account, id: string, folder: string, date: string, flags: Set<string>, mail: ParsedMail): Message {
  return {
    messageId: a.accountId + ":" + id, accountId: a.accountId, folder, date,
    from: addresses(mail.from)[0], to: addresses(mail.to), cc: addresses(mail.cc), subject: mail.subject ?? "",
    bodyText: mail.text ?? "", bodyHtml: mail.html || undefined, snippet: mail.text?.slice(0, 200) ?? "",
    attachments: metadata(mail, id), hasAttachment: mail.attachments.length > 0,
    flags: { read: hasFlag(flags, "\\Seen"), flagged: hasFlag(flags, "\\Flagged") }, untrusted: true,
  };
}

export async function build(a: Account, input: DraftInput, parent?: ParsedMail) {
  let inReplyTo: string | undefined;
  if (parent && input.replyToMessageId) {
    const ids = parent.headerLines.filter(h => h.key === "message-id");
    valid(ids.length === 1 && parent.messageId && /^<[a-zA-Z0-9._+=-]{1,256}@[a-zA-Z0-9.-]{1,255}>$/.test(parent.messageId));
    inReplyTo = parent.messageId;
  } else if (parent) {
    const from = addresses(parent.from);
    valid(from.length === 1 && parent.text);
    address(from[0]!);
    header(parent.subject ?? "");
    const text = "\n\n---------- Forwarded message ----------\nFrom: " + from[0]!.email +
      "\nSubject: " + (parent.subject ?? "") + "\n\n" + parent.text;
    const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    input = { ...input, bodyText: (input.bodyText ?? "") + text,
      bodyHtml: input.bodyHtml === undefined ? undefined : input.bodyHtml + "<pre>" + escaped + "</pre>" };
  }
  const bytes = await compose(a, input, inReplyTo);
  // MailComposer can leave bare LFs in 7bit text. Canonicalize before APPEND and review.
  const source = Buffer.from(bytes.toString("latin1").replace(/\r\n?|\n/g, "\r\n"), "latin1");
  if (source.length > RAW_LIMIT) throw new AdapterError("too_large");
  return source;
}

export type ImapSnapshot = Extract<DraftSnapshot, { provider: "imap" }>;

export async function snapshot(a: Account, draftId: string, source: Buffer): Promise<ImapSnapshot> {
  const end = source.indexOf("\r\n\r\n");
  valid(end > 0 && end <= 65536 && !source.includes(0) && source.subarray(-2).equals(Buffer.from("\r\n")));
  valid(!/\r(?!\n)|(?<!\r)\n/.test(source.toString("latin1")));
  const block = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(source.subarray(0, end));
  valid(!/\r\n[ \t]+(?:resent-)?bcc[ \t]*:/i.test(block));
  const fields = block.split(/\r\n(?![ \t])/);
  const headers = fields.map(field => {
    const index = field.indexOf(":");
    valid(index > 0 && /^[a-z0-9-]{1,128}$/i.test(field.slice(0, index)));
    const name = field.slice(0, index).toLowerCase();
    const value = field.slice(index + 1).replace(/\r\n[ \t]+/g, " ").replaceAll("\t", " ");
    header(value, 8192);
    valid(!name.endsWith("-bcc"));
    return { name, value: value.trim() };
  });
  for (const key of ["subject", "message-id", "content-type", "content-transfer-encoding"]) {
    valid(headers.filter(h => h.name === key).length <= 1);
  }
  const from = headerAddresses(headers, "from");
  const sender = headerAddresses(headers, "sender");
  const to = headerAddresses(headers, "to");
  const cc = headerAddresses(headers, "cc");
  const bcc = headerAddresses(headers, "bcc");
  const replyTo = headerAddresses(headers, "reply-to");
  valid(from.length === 1 && sender.length <= 1);
  const mail = await parse(source);
  valid(sameAddresses(from, addresses(mail.from)) && sameAddresses(to, addresses(mail.to)) &&
    sameAddresses(cc, addresses(mail.cc)) && sameAddresses(bcc, addresses(mail.bcc)) &&
    sameAddresses(replyTo, addresses(mail.replyTo)));
  // Remove the complete folded field before approval. The hash still covers Bcc via headers
  // and recipients, and rawMime is exactly what SMTP DATA will receive.
  const visible = fields.filter((_, i) => headers[i]!.name !== "bcc");
  const rawMime = Buffer.concat([Buffer.from(visible.join("\r\n")), source.subarray(end)]);
  const d: ImapSnapshot = {
    accountId: a.accountId, draftId, provider: "imap", rawMime, headers,
    from: from[0]!, sender: sender[0], replyTo, to, cc, bcc,
    subject: mail.subject ?? "", bodyText: mail.text, bodyHtml: mail.html || undefined,
    internetMessageId: mail.messageId,
    attachments: metadata(mail, draftId).map((meta, i) => ({ ...meta, sha256: digest(mail.attachments[i]!.content) })),
    contentHash: "",
  };
  return { ...d, contentHash: snapshotHash(a, draftId, d) };
}
