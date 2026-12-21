import { resolveMaxBytes } from "../attachments/limits.js";
import { address, snapshotHash, valid } from "../policy/draft.js";
import { parentId, verifyCreated } from "./draft-mime.js";
import { AdapterError } from "./errors.js";
import { build, message, metadata, parse, snapshot } from "./imap-mime.js";
import { decode, encode, found, hasFlag, readSource, scopeFor, searchPage, specialFolder } from "./imap-read.js";
import {
  authorize, check, imap, RAW_LIMIT, safeError, submit, type Connection, type ImapClient, type ImapOptions,
} from "./imap-transport.js";
import { REQUEST_DEADLINE_MS } from "./read.js";
import type {
  Account, AdapterCredentials, AttachmentContent, AttachmentReadOptions, Draft, DraftInput, DraftSnapshot,
  MailAdapter, Message, SearchQuery, SearchResult, SendResult,
} from "./types.js";

export type { ImapOptions, ImapProvision } from "./imap-transport.js";

async function draftRead(client: ImapClient, signal: AbortSignal, c: Connection, a: Account, id: string) {
  const ref = decode(scopeFor(a, c), id);
  found(ref.folder === await specialFolder(client, signal, c, "Drafts"));
  const item = await readSource(client, signal, ref);
  found(hasFlag(item.flags, "\\Draft"));
  return snapshot(a, id, item.source);
}

export class ImapAdapter implements MailAdapter {
  readonly provider = "imap" as const;
  constructor(private readonly options: ImapOptions = {}) {}

  private async run<T>(account: Account, creds: AdapterCredentials, caller: AbortSignal | undefined,
    write: "draft" | "send" | undefined, work: (a: Account, c: Connection, signal: AbortSignal) => Promise<T>) {
    try {
      const deadline = AbortSignal.timeout(Math.min(this.options.deadlineMs ?? REQUEST_DEADLINE_MS, REQUEST_DEADLINE_MS));
      const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
      check(signal);
      const a = { ...account };
      const c = authorize(this.options, account, creds, write);
      if (write) address({ email: a.address });
      return await work(a, c, signal);
    } catch (e) {
      throw safeError(e);
    }
  }

  search(account: Account, creds: AdapterCredentials, query: SearchQuery, caller?: AbortSignal): Promise<SearchResult> {
    return this.run(account, creds, caller, undefined, (a, c, signal) => {
      const q = { ...query };
      return imap(this.options, c, signal, (client, local) => searchPage(client, local, a, scopeFor(a, c), q));
    });
  }

  getMessage(account: Account, creds: AdapterCredentials, id: string, caller?: AbortSignal): Promise<Message> {
    return this.run(account, creds, caller, undefined, (a, c, signal) => {
      const ref = decode(scopeFor(a, c), id);
      return imap(this.options, c, signal, async (client, local) => {
        const item = await readSource(client, local, ref);
        return message(a, id, ref.folder, item.date, item.flags, await parse(item.source));
      });
    });
  }

  getAttachment(account: Account, creds: AdapterCredentials, id: string, attachmentId: string,
    options: AttachmentReadOptions = {}): Promise<AttachmentContent> {
    return this.run(account, creds, options.signal, undefined, (a, c, signal) => {
      const ref = decode(scopeFor(a, c), id);
      found(/^[0-9a-f]{64}$/.test(attachmentId));
      const max = resolveMaxBytes(options.maxBytes);
      const cap = 512 * 1024 + Math.ceil(max * 1.4);
      return imap(this.options, c, signal, async (client, local) => {
        const mail = await parse((await readSource(client, local, ref, cap)).source);
        const metas = metadata(mail, id);
        const index = metas.findIndex(m => m.attachmentId === attachmentId);
        const meta = metas[index];
        found(meta);
        if (/^(message|multipart)\//i.test(meta.mimeType)) throw new AdapterError("unsupported_content");
        if (meta.sizeBytes > max) throw new AdapterError("too_large");
        return { meta, bytes: mail.attachments[index]!.content };
      }, cap);
    });
  }

  createDraft(account: Account, creds: AdapterCredentials, input: DraftInput, caller?: AbortSignal): Promise<Draft> {
    return this.run(account, creds, caller, "draft", (a, c, signal) => {
      const scope = scopeFor(a, c);
      const parent = parentId(a, input);
      const ref = parent === undefined ? undefined : decode(scope, parent);
      return imap(this.options, c, signal, async (client, local) => {
        if (!client.capabilities.has("UIDPLUS") && !client.capabilities.has("IMAP4rev2")) {
          throw new AdapterError("unsupported_content");
        }
        const original = ref && await parse((await readSource(client, local, ref)).source);
        const source = await build(a, input, original);
        const folder = await specialFolder(client, local, c, "Drafts");
        check(local);
        const result = await client.append(folder, source, ["\\Draft", "\\Seen"]);
        valid(result && result.destination === folder && result.uid && result.uidValidity);
        const id = encode(scope, { folder, uid: result.uid, validity: Number(result.uidValidity) });
        const stored = await readSource(client, local, decode(scope, id));
        valid(hasFlag(stored.flags, "\\Draft") && stored.source.equals(source));
        return verifyCreated(a, input, await snapshot(a, id, stored.source));
      }, RAW_LIMIT, ref ? 2 : 1);
    });
  }

  getDraft(account: Account, creds: AdapterCredentials, id: string, caller?: AbortSignal): Promise<DraftSnapshot> {
    return this.run(account, creds, caller, "draft", (a, c, signal) =>
      imap(this.options, c, signal, (client, local) => draftRead(client, local, c, a, id)));
  }

  sendDraft(account: Account, creds: AdapterCredentials, approved: DraftSnapshot, caller?: AbortSignal): Promise<SendResult> {
    return this.run(account, creds, caller, "send", async (a, c, signal) => {
      const { draftId, contentHash } = approved;
      valid(approved.provider === "imap" && Buffer.isBuffer(approved.rawMime) && approved.rawMime.length <= RAW_LIMIT);
      valid(snapshotHash(a, draftId, approved) === contentHash);
      const current = await imap(this.options, c, signal, (client, local) => draftRead(client, local, c, a, draftId));
      if (current.contentHash !== contentHash) throw new AdapterError("draft_changed");
      const recipients = [...current.to, ...current.cc, ...current.bcc].map(v => v.email);
      valid(new Set(recipients.map(v => v.toLowerCase())).size === recipients.length);
      await submit(this.options, c, signal, a.address, recipients, current.rawMime);
      if (c.appendSent) {
        try {
          await imap(this.options, c, signal, async (client, local) => {
            const folder = await specialFolder(client, local, c, "Sent");
            check(local);
            await client.append(folder, current.rawMime, ["\\Seen"]);
          });
        } catch { /* SMTP accepted. A failed archive copy must never invite another send. */ }
      }
      return {};
    });
  }

  async health(a: Account, c: AdapterCredentials): Promise<"ok" | "reauth_required" | "error"> {
    try {
      await this.run(a, c, undefined, undefined, (_, connection, signal) =>
        imap(this.options, connection, signal, async () => undefined));
      return "ok";
    } catch (e) {
      return safeError(e).code === "auth_expired" ? "reauth_required" : "error";
    }
  }
}
