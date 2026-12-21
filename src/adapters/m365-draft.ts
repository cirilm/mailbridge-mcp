import { z } from "zod";
import { decodeBase64Bounded, MAX_ATTACHMENT_BYTES } from "../attachments/limits.js";
import { digest, MAX_FILES, snapshotHash, valid, writable } from "../policy/draft.js";
import { compose, headerAddresses, parentId, sameAddresses, verifyCreated } from "./draft-mime.js";
import { AdapterError, toAdapterError } from "./errors.js";
import { isSafeGraphId } from "./m365-query.js";
import { getJson, requestJson, type GetJsonOptions } from "./read.js";
import type { Account, DraftInput, DraftSnapshot } from "./types.js";

const BASE = "https://graph.microsoft.com/v1.0/me/messages";
const recipient = z.object({
  emailAddress: z.object({ address: z.string(), name: z.string().nullish() }),
}).transform(({ emailAddress: v }) => ({ email: v.address, name: v.name ?? undefined }));
const recipients = z.array(recipient).max(50);
const version = z.object({
  id: z.string().refine(isSafeGraphId), isDraft: z.literal(true), changeKey: z.string().min(1).max(1024),
});
const graphDraft = version.extend({
  from: recipient, sender: recipient, toRecipients: recipients, ccRecipients: recipients, bccRecipients: recipients,
  replyTo: recipients, subject: z.string(), conversationId: z.string(), internetMessageId: z.string().nullish(),
  body: z.object({ contentType: z.enum(["html", "text"]), content: z.string() }),
  internetMessageHeaders: z.array(z.object({ name: z.string(), value: z.string() })).max(256),
  hasAttachments: z.boolean(),
  "@odata.nextLink": z.never().optional(),
  "attachments@odata.nextLink": z.never().optional(),
  attachments: z.array(z.object({
    "@odata.type": z.literal("#microsoft.graph.fileAttachment"),
    id: z.string().min(1), name: z.string(), contentType: z.string(), contentBytes: z.string(),
    isInline: z.boolean(), size: z.number().int().nonnegative(),
  })).max(MAX_FILES),
});
const SELECT = Object.keys(graphDraft.shape).filter((k) => !k.startsWith("attachments") && !k.startsWith("@")).join(",");

function authorize(a: Account, token: string, send = false) {
  valid(a.provider === "m365");
  writable(a, send ? "send" : "draft");
  if (!/^[\x21-\x7e]{1,8192}$/.test(token)) throw new AdapterError("auth_expired");
}

export async function readGraphDraft(a: Account, token: string, id: string, opts: GetJsonOptions): Promise<DraftSnapshot> {
  authorize(a, token);
  valid(isSafeGraphId(id));
  try {
    const response = await getJson(`${BASE}/${id}?$select=${SELECT}&$expand=attachments`, token, opts);
    const item = graphDraft.parse(response);
    valid(item.id === id && item.hasAttachments === item.attachments.some((file) => !file.isInline));
    valid(new Set(item.attachments.map((file) => file.id)).size === item.attachments.length);
    const headers = item.internetMessageHeaders;
    const addresses = {
      from: [item.from], sender: [item.sender], to: item.toRecipients, cc: item.ccRecipients,
      bcc: item.bccRecipients, "reply-to": item.replyTo,
    };
    for (const [name, values] of Object.entries(addresses)) {
      const explicit = headerAddresses(headers, name);
      valid(!explicit.length || sameAddresses(explicit, values));
    }
    const snapshot: DraftSnapshot = {
      accountId: a.accountId, provider: "m365", draftId: id, changeKey: item.changeKey, contentHash: "",
      headers, from: item.from, sender: item.sender, replyTo: item.replyTo,
      to: item.toRecipients, cc: item.ccRecipients, bcc: item.bccRecipients, subject: item.subject,
      conversationId: item.conversationId, internetMessageId: item.internetMessageId ?? undefined,
      bodyText: item.body.contentType === "text" ? item.body.content : undefined,
      bodyHtml: item.body.contentType === "html" ? item.body.content : undefined,
      attachments: item.attachments.map((file) => {
        const bytes = decodeBase64Bounded(file.contentBytes, "base64", MAX_ATTACHMENT_BYTES);
        // Graph reports storage overhead on some file attachments. Bind the
        // actual decoded length and bytes, as the read adapter does.
        valid(bytes.length <= file.size);
        return { attachmentId: file.id, filename: file.name, sizeBytes: bytes.length, mimeType: file.contentType,
          isInline: file.isInline, sha256: digest(bytes) };
      }),
    };
    return { ...snapshot, contentHash: snapshotHash(a, id, snapshot) };
  } catch (e) {
    throw toAdapterError(e);
  }
}

export async function createGraphDraft(a: Account, token: string, input: DraftInput, opts: GetJsonOptions) {
  authorize(a, token);
  try {
    const ref = parentId(a, input);
    if (ref !== undefined) valid(isSafeGraphId(ref));
    const url = ref === undefined ? BASE : `${BASE}/${ref}/${input.replyToMessageId ? "createReply" : "createForward"}`;
    const body = (await compose(a, input)).toString("base64");
    if (body.length > 4 * 1024 * 1024) throw new AdapterError("too_large");
    const result = await requestJson(url, token, opts, { body, mime: true });
    const { id } = z.object({ id: z.string().refine(isSafeGraphId), isDraft: z.literal(true) }).parse(result);
    return verifyCreated(a, input, await readGraphDraft(a, token, id, opts));
  } catch (e) {
    throw toAdapterError(e);
  }
}

export async function sendGraphDraft(a: Account, token: string, d: DraftSnapshot, opts: GetJsonOptions) {
  authorize(a, token, true);
  valid(d.provider === "m365" && isSafeGraphId(d.draftId) && snapshotHash(a, d.draftId, d) === d.contentHash);
  const url = `${BASE}/${d.draftId}`;
  // Graph's send action operates on a mutable ID. Minimize the race window:
  // make the version check the last I/O immediately preceding submission.
  const current = version.safeParse(await getJson(url + "?$select=id,isDraft,changeKey", token, opts));
  if (!current.success || current.data.id !== d.draftId || current.data.changeKey !== d.changeKey) {
    throw new AdapterError("draft_changed");
  }
  await requestJson(url + "/send", token, opts, { submission: "m365" });
  return {};
}
