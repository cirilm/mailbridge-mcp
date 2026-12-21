import type { FetchMessageObject, MessageStructureObject, SearchObject } from "imapflow";
import { digest } from "../policy/draft.js";
import { AdapterError } from "./errors.js";
import { check, type Connection, type ImapClient, RAW_LIMIT } from "./imap-transport.js";
import { dateBounds, resolveLimit } from "./read.js";
import type { Account, MessageSummary, SearchQuery, SearchResult } from "./types.js";

export function found(value: unknown): asserts value {
  if (!value) throw new AdapterError("not_found");
}

function uint(n: number) {
  return Number.isInteger(n) && n > 0 && n <= 0xffffffff;
}

function folderName(path: string) {
  found(typeof path === "string" && path.trim() === path && path.length && Buffer.byteLength(path) <= 256 &&
    !/[\p{Cc}\p{Cs}]/u.test(path));
  return /^inbox$/i.test(path) ? "INBOX" : path;
}

export async function specialFolder(client: ImapClient, signal: AbortSignal, c: Connection, use: "Drafts" | "Sent") {
  const configured = use === "Drafts" ? c.draftsFolder : c.sentFolder;
  if (configured !== undefined) return folderName(configured);
  check(signal);
  const folders = (await client.list()).filter(f => f.specialUse === "\\" + use && f.specialUseSource === "extension");
  found(folders.length === 1);
  return folderName(folders[0]!.path);
}

interface Locator {
  folder: string;
  validity: number;
  uid: number;
}

export function scopeFor(a: Account, c: Connection) {
  return digest(JSON.stringify(["imap-v1", a.userId, a.accountId, a.address, c.host, c.username, c.smtpHost]));
}

// Opaque, canonical, never used as authority. SELECT and UID FETCH prove the binding again.
export function encode(scope: string, ref: Locator) {
  found(uint(ref.validity) && uint(ref.uid));
  const location = [Buffer.from(folderName(ref.folder)).toString("base64url"), ref.validity, ref.uid].join(".");
  return ["i1", digest(scope + "." + location), location].join(".");
}

export function decode(scope: string, id: string): Locator {
  found(typeof id === "string" && id.length <= 512);
  const parts = id.split(".");
  found(parts.length === 5);
  const ref = { folder: Buffer.from(parts[2]!, "base64url").toString(), validity: Number(parts[3]), uid: Number(parts[4]) };
  found(encode(scope, ref) === id);
  return ref;
}

async function select(client: ImapClient, signal: AbortSignal, folder: string) {
  check(signal);
  const box = await client.mailboxOpen(folder, { readOnly: true });
  found(box && box.path === folder && typeof box.uidValidity === "bigint" && uint(Number(box.uidValidity)));
  return box;
}

export function hasFlag(flags: Set<string> | undefined, flag: string) {
  if (!flags) throw new AdapterError("provider_error");
  for (const value of flags) if (value.toLowerCase() === flag.toLowerCase()) return true;
  return false;
}

export async function readSource(client: ImapClient, signal: AbortSignal, ref: Locator, cap = RAW_LIMIT) {
  const box = await select(client, signal, ref.folder);
  found(Number(box.uidValidity) === ref.validity);
  check(signal);
  const item = await client.fetchOne(String(ref.uid), {
    uid: true, flags: true, size: true, internalDate: true, source: { start: 0, maxLength: cap + 1 },
  }, { uid: true });
  found(item && item.uid === ref.uid && Number(box.uidValidity) === ref.validity && !hasFlag(item.flags, "\\Deleted"));
  if ((item.size ?? 0) > cap || (item.source?.length ?? 0) > cap) throw new AdapterError("too_large");
  if (!item.flags || !Buffer.isBuffer(item.source) || !item.size || item.source.length !== item.size) {
    throw new AdapterError("provider_error");
  }
  return { source: item.source, flags: item.flags, date: internalDate(item) };
}

function internalDate(item: FetchMessageObject) {
  const date = new Date(item.internalDate ?? NaN);
  if (!Number.isFinite(date.getTime())) throw new AdapterError("provider_error");
  return date.toISOString();
}

function hasFile(root: MessageStructureObject) {
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    const node = stack.pop()!;
    if (++visited > 256 || (node.childNodes?.length ?? 0) > 256) throw new AdapterError("too_large");
    if (node.disposition?.toLowerCase() === "attachment" || node.dispositionParameters?.filename || node.parameters?.name ||
        (!node.childNodes?.length && !/^text\/(?:plain|html)$/i.test(node.type))) return true;
    if (node.childNodes) stack.push(...node.childNodes);
  }
  return false;
}

function summary(a: Account, id: string, folder: string, item: FetchMessageObject): MessageSummary {
  const env = item.envelope;
  if (!env || !item.bodyStructure || !item.flags) throw new AdapterError("provider_error");
  const addresses = (values: typeof env.from) => (values ?? []).flatMap(v =>
    v.address ? [{ email: v.address, name: v.name }] : []);
  return {
    messageId: a.accountId + ":" + id, accountId: a.accountId, folder, from: addresses(env.from)[0],
    to: addresses(env.to), date: internalDate(item), subject: env.subject ?? "", snippet: "",
    hasAttachment: hasFile(item.bodyStructure), untrusted: true,
  };
}

export async function searchPage(client: ImapClient, signal: AbortSignal, a: Account, scope: string,
  q: SearchQuery): Promise<SearchResult> {
  const folder = folderName(q.folder ?? "INBOX");
  const limit = resolveLimit(q.limit);
  const { sinceSec, untilExclusiveSec } = dateBounds(q.since, q.until);
  const criteria: SearchObject = { deleted: false };
  for (const [key, value] of [["from", q.from], ["to", q.to], ["subject", q.subject], ["text", q.query]] as const) {
    if (value === undefined) continue;
    if (!value || value.length > 2048 || /[\p{Cc}\p{Cs}]/u.test(value)) throw new AdapterError("provider_error");
    criteria[key] = value;
  }
  if (q.unread !== undefined) criteria.seen = !q.unread;
  // SEARCH compares the calendar day in the server's INTERNALDATE, ignoring its offset.
  // Leave one day of slack on either side and check UTC seconds below.
  const day = 86400;
  if (sinceSec !== undefined) criteria.since = new Date((Math.floor(sinceSec / day) - 1) * day * 1000);
  if (untilExclusiveSec !== undefined) criteria.before = new Date((Math.ceil(untilExclusiveSec / day) + 1) * day * 1000);
  const filter = digest(JSON.stringify([scope, folder, limit, criteria, sinceSec, untilExclusiveSec, q.hasAttachment]));
  const cursor = q.cursor === undefined ? undefined : decode(filter, q.cursor);
  const box = await select(client, signal, folder);
  const validity = Number(box.uidValidity);
  if (cursor) found(cursor.folder === folder && cursor.validity === validity && cursor.uid < box.uidNext);
  if (!uint(box.uidNext)) throw new AdapterError("provider_error");
  const upper = cursor?.uid ?? box.uidNext - 1;
  if (!upper || !box.exists) return { messages: [] };
  // Bound even plain SEARCH on servers without ESEARCH/PARTIAL. Sparse ranges can yield empty pages.
  const lower = Math.max(1, upper - 8191);
  criteria.uid = lower + ":" + upper;
  check(signal);
  const matches = await client.search(criteria, { uid: true, strict: true });
  if (!Array.isArray(matches) || matches.length > 8192 || matches.some(n => !uint(n) || n < lower || n > upper) ||
      new Set(matches).size !== matches.length) throw new AdapterError("provider_error");
  const page = matches.sort((x, y) => y - x).slice(0, limit);
  const next = matches[limit] ?? lower - 1;
  const messages: MessageSummary[] = [];
  if (page.length) {
    check(signal);
    const rows = await client.fetchAll(page, {
      uid: true, flags: true, envelope: true, internalDate: true, bodyStructure: true,
    }, { uid: true });
    const byUid = new Map(rows.map(row => [row.uid, row]));
    if (rows.length !== byUid.size || rows.some(row => !page.includes(row.uid))) throw new AdapterError("provider_error");
    for (const uid of page) {
      const row = byUid.get(uid);
      if (!row || hasFlag(row.flags, "\\Deleted")) continue;
      const result = summary(a, encode(scope, { folder, validity, uid }), folder, row);
      const sec = Math.floor(Date.parse(result.date) / 1000);
      if ((sinceSec !== undefined && sec < sinceSec) || (untilExclusiveSec !== undefined && sec >= untilExclusiveSec) ||
          (q.unread !== undefined && q.unread === hasFlag(row.flags, "\\Seen")) ||
          (q.hasAttachment !== undefined && q.hasAttachment !== result.hasAttachment)) continue;
      messages.push(result);
    }
  }
  found(Number(box.uidValidity) === validity);
  return { messages, nextCursor: next ? encode(filter, { folder, validity, uid: next }) : undefined };
}
