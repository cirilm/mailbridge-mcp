import type { ImapFlow, ListResponse } from "imapflow";
import { provision } from "../db/imap.js";
import { decode, encode, hasFlag, scopeFor } from "./imap-read.js";
import { authorize, check, imap, type Connection, type ImapClient, type ImapOptions } from "./imap-transport.js";
import type { CopyUid, Folder, NativeMove } from "./organization.js";
import { handle, Organizer, requireSafe, safeName, writable, type Mutation, type Operation } from "./policy-organize.js";

interface Reply {
  command: string;
  attributes?: { section?: { value: string }[] }[];
}

// ImapFlow's high-level move can emulate via COPY and deletion. Use only its
// low-level command queue and the exact encoded path from EXAMINE. Fail closed
// if either internal interface changes on a dependency upgrade.
interface Wire extends ImapClient {
  currentSelectCommand?: { command: string; arguments: { value: string }[] };
  exec(command: "UID MOVE", args: { type: string; value: string }[],
    opts: { untagged: { OK: (reply: Reply) => Promise<void> } }): Promise<{ response: Reply; next(): void }>;
}

function supported(client: ImapClient): client is Wire {
  return client.capabilities.has("MOVE") && client.capabilities.has("UIDPLUS") &&
    typeof (client as Wire).exec === "function";
}

function native(client: Wire, op: Mutation): NativeMove {
  return {
    capabilities: client.capabilities,
    async uidMove(uid, destination, signal) {
      let mapping: CopyUid | undefined;
      let count = 0;
      const inspect = (reply: Reply) => {
        const section = reply.attributes?.[0]?.section;
        if (section?.[0]?.value?.toUpperCase() !== "COPYUID") return;
        ++count;
        if (section.length !== 4 || !section.slice(1).every(v =>
          typeof v.value === "string" && /^[1-9]\d{0,9}$/.test(v.value) && Number(v.value) <= 0xffffffff)) return;
        mapping = {
          destinationUidValidity: BigInt(section[1]!.value),
          sourceUid: Number(section[2]!.value), destinationUid: Number(section[3]!.value),
        };
      };
      signal?.throwIfAborted();
      requireSafe(supported(client));
      op.dispatch();
      const result = await client.exec("UID MOVE", [
        { type: "SEQUENCE", value: String(uid) }, { type: "STRING", value: destination },
      ], { untagged: { OK: async reply => inspect(reply) } });
      try {
        requireSafe(result.response.command.toUpperCase() === "OK");
        inspect(result.response);
        return count === 1 ? mapping : undefined;
      } finally { result.next(); }
    },
  };
}

function destinations(op: Operation, c: Connection, entries: ListResponse[], client: ImapClient) {
  const scope = scopeFor(op.account, c);
  const namespaces = (client as Partial<ImapFlow>).namespaces;
  const foreign = [...(namespaces?.shared || []), ...(namespaces?.other || [])];
  const seen = new Set<string>();
  const blocked = new Set([c.sentFolder, c.draftsFolder].filter(Boolean).map(s => s!.toLowerCase()));
  // ImapFlow can normalize multiple raw archive flags to one specialUse.
  const archives = entries.filter(f => hasFlag(f.flags, "\\Archive"));
  for (const f of entries) {
    requireSafe(!seen.has(f.path));
    seen.add(f.path);
    if ([...f.flags, f.specialUse ?? ""].some(flag =>
      /^\\(?:trash|junk|spam|drafts?|sent|all|allmail|deleted|outbox|nonexistent)$/i.test(flag))) {
      blocked.add(f.path.toLowerCase());
    }
  }
  return entries.filter(f => {
    if (foreign.some(ns => [f.path, f.pathAsListed].some(path =>
      path.toLowerCase().startsWith(ns.prefix.toLowerCase())))) return false;
    const parts = f.delimiter ? f.path.split(f.delimiter) : [f.path];
    return f.listed && !hasFlag(f.flags, "\\Noselect") && Buffer.byteLength(f.path) <= 256 &&
      safeName(f.path) && parts.every((part, i) => safeName(part) &&
        !blocked.has(parts.slice(0, i + 1).join(f.delimiter).toLowerCase()));
  }).map(f => ({
    id: handle(op.account, f.path, scope), name: f.path, kind: "folder" as const,
    role: f.path === "INBOX" ? "inbox" as const :
      archives.length === 1 && archives[0] === f &&
      f.specialUse === "\\Archive" && f.specialUseSource === "extension" ? "archive" as const : undefined,
    writable: writable(op.account) && c.organize === true && supported(client),
    wire: f.pathAsListed,
  }));
}

export class ImapOrganizationAdapter extends Organizer {
  private options: ImapOptions;

  constructor(options: ImapOptions = {}) {
    super("imap", options.deadlineMs);
    this.options = { provision, ...options };
  }

  protected async folders(op: Operation): Promise<Folder[]> {
    const c = authorize(this.options, op.account, op.creds);
    return imap(this.options, c, op.signal, async client =>
      destinations(op, c, await client.list(), client).map(({ wire, ...folder }) => folder));
  }

  protected async mutate(op: Mutation) {
    const { change } = op;
    requireSafe(change.tool === "move_message" || change.tool === "archive_message");
    const c = authorize(this.options, op.account, op.creds, "organize");
    const scope = scopeFor(op.account, c);
    const ref = decode(scope, op.id);
    return imap(this.options, c, op.signal, async (client, signal) => {
      requireSafe(supported(client));
      const choices = destinations(op, c, await client.list(), client);
      const targets = choices.filter(f => change.tool === "archive_message" ? f.role === "archive" : f.id === change.folderId);
      const dest = targets[0];
      requireSafe(dest && targets.length === 1 && dest.writable && dest.name !== ref.folder &&
        choices.some(f => f.name === ref.folder));
      check(signal);
      const box = await client.mailboxOpen(dest.name, { readOnly: true });
      const selected = client.currentSelectCommand;
      requireSafe(box.path === dest.name && typeof box.uidValidity === "bigint" && box.uidValidity > 0n &&
        box.uidValidity <= 0xffffffffn && selected?.command === "EXAMINE" &&
        dest.wire && !/[\p{Cc}\p{Cs}]/u.test(dest.wire) && selected.arguments[0]?.value === dest.wire);
      const validity = box.uidValidity;
      check(signal);
      const source = await client.mailboxOpen(ref.folder, { readOnly: false });
      requireSafe(source.path === ref.folder && !source.readOnly && source.uidValidity === BigInt(ref.validity));
      check(signal);
      const item = await client.fetchOne(String(ref.uid), { uid: true, flags: true }, { uid: true });
      requireSafe(item && item.uid === ref.uid && !hasFlag(item.flags, "\\Deleted") &&
        source.uidValidity === BigInt(ref.validity));
      const mapping = await native(client, op).uidMove(ref.uid, dest.wire, signal);
      requireSafe(mapping && mapping.sourceUid === ref.uid && mapping.destinationUidValidity === validity);
      return encode(scope, { folder: dest.name, validity: Number(validity), uid: mapping.destinationUid });
    });
  }
}
