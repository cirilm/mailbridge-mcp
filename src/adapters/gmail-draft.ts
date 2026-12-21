import { z } from "zod";
import { decodeBase64Bounded } from "../attachments/limits.js";
import { address, snapshotHash, valid, writable } from "../policy/draft.js";
import { compose, parentId, parseGmailDraft, verifyCreated } from "./draft-mime.js";
import { AdapterError, toAdapterError } from "./errors.js";
import { getJson, requestJson, type GetJsonOptions } from "./read.js";
import type { Account, DraftInput, DraftSnapshot, Message } from "./types.js";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const ID = /^[A-Za-z0-9_-]{1,256}$/;
const RAW_LIMIT = 4 * 1024 * 1024;

export async function readGmailDraft(a: Account, token: string, id: string, opts: GetJsonOptions) {
  writable(a, "draft");
  valid(ID.test(id));
  try {
    const result = await getJson(`${BASE}/drafts/${id}?format=raw`, token, { ...opts, maxBytes: 6 * 1024 * 1024 });
    const { message } = z.object({
      id: z.literal(id), message: z.object({ raw: z.string(), threadId: z.string().regex(ID).optional() }),
    }).parse(result);
    return await parseGmailDraft(a, id, decodeBase64Bounded(message.raw, "base64url", RAW_LIMIT), message.threadId);
  } catch (e) {
    throw toAdapterError(e);
  }
}

export async function createGmailDraft(a: Account, token: string, input: DraftInput, opts: GetJsonOptions,
  read: (id: string) => Promise<Message>) {
  writable(a, "draft");
  try {
    const ref = parentId(a, input);
    let threadId: string | undefined;
    let inReplyTo: string | undefined;
    if (ref !== undefined) {
      valid(ID.test(ref));
      if (input.replyToMessageId) {
        const response = await getJson(`${BASE}/messages/${ref}?format=metadata&metadataHeaders=Message-ID`, token, opts);
        const parent = z.object({
          id: z.literal(ref), threadId: z.string().regex(ID),
          payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })) }),
        }).parse(response);
        const ids = parent.payload.headers.filter((h) => h.name.toLowerCase() === "message-id");
        valid(ids.length === 1 && /^<[a-zA-Z0-9._+=-]{1,256}@[a-zA-Z0-9.-]{1,255}>$/.test(ids[0]!.value));
        inReplyTo = ids[0]!.value;
        threadId = parent.threadId;
      } else {
        const source = await read(ref);
        valid(source.accountId === a.accountId && source.messageId === input.forwardMessageId && source.from);
        address(source.from);
        valid(source.bodyText && !/[\r\n]/.test(source.subject));
        const text = `\n\n---------- Forwarded message ----------\nFrom: ${source.from.email}\nSubject: ${source.subject}\n\n${source.bodyText}`;
        const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        input = { ...input, bodyText: (input.bodyText ?? "") + text,
          bodyHtml: input.bodyHtml === undefined ? undefined : input.bodyHtml + "<pre>" + escaped + "</pre>" };
      }
    }
    const raw = await compose(a, input, inReplyTo);
    if (raw.length > RAW_LIMIT) throw new AdapterError("too_large");
    const result = await requestJson(BASE + "/drafts", token, opts, {
      body: JSON.stringify({ message: { raw: raw.toString("base64url"), threadId } }),
    });
    const { id } = z.object({ id: z.string().regex(ID) }).parse(result);
    const draft = await readGmailDraft(a, token, id, opts);
    valid(!threadId || (draft.provider === "gmail" && draft.threadId === threadId));
    return verifyCreated(a, input, draft);
  } catch (e) {
    throw toAdapterError(e);
  }
}

export async function sendGmailDraft(a: Account, token: string, d: DraftSnapshot, opts: GetJsonOptions) {
  writable(a, "send");
  valid(d.provider === "gmail" && ID.test(d.draftId) && snapshotHash(a, d.draftId, d) === d.contentHash);
  const result = await requestJson(BASE + "/drafts/send", token, opts, {
    submission: "gmail",
    body: JSON.stringify({ id: d.draftId, message: { raw: d.rawMime.toString("base64url"), threadId: d.threadId } }),
  });
  const sent = z.object({ id: z.string().regex(ID) }).safeParse(result);
  if (!sent.success) throw new AdapterError("send_unknown");
  return { messageId: sent.data.id };
}
