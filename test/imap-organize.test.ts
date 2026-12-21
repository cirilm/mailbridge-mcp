import { Duplex } from "node:stream";
import { ImapFlow } from "imapflow";
import { expect, it } from "vitest";
import { ImapOrganizationAdapter } from "../src/adapters/imap-organize.js";
import { encode, scopeFor } from "../src/adapters/imap-read.js";
import { authorize } from "../src/adapters/imap-transport.js";
import type { Account } from "../src/adapters/types.js";

const a: Account = {
  userId: "user", accountId: "box", label: "Mailbox", address: "self@example.test", provider: "imap",
  mailboxType: "own", status: "ok", grantedCapabilities: ["organize"], organizeEnabled: true,
  sendPolicy: "draft_only", isDefault: true,
};
const settings = { username: "self", host: "imap.example.test", organize: true, sentFolder: "Configured" };
const creds = { ...settings, imapPassword: "synthetic" };
const scope = scopeFor(a, authorize({ provision: () => settings }, a, creds));
const messageId = "box:" + encode(scope, { folder: "INBOX", validity: 55, uid: 3 });
const change = { tool: "archive_message" as const, messageId };

function fixture(caps = "MOVE UIDPLUS", reply = "* OK [COPYUID 66 3 9] done\r\n", status = "OK done", extra: string[] = []) {
  const commands: string[] = [];
  const adapter = new ImapOrganizationAdapter({
    provision: account => account === a ? settings : undefined,
    resolve: async () => ["8.8.8.8"],
    imap: options => new ImapFlow({
      ...options,
      transport: {
        connect(_, ready) {
          const wire = new Duplex({
            read() {},
            write(chunk, _, done) {
              const line = chunk.toString("ascii").trim();
              const tag = line.split(" ")[0]!;
              const command = line.slice(tag.length + 1);
              if (!command.startsWith("LOGIN ")) commands.push(command);
              let answer = "";
              let completion = "OK done";
              if (command === "CAPABILITY") answer = "* CAPABILITY IMAP4rev1 SPECIAL-USE " + caps + "\r\n";
              if (command === "NAMESPACE") answer = '* NAMESPACE (("" "/")) (("Others/" "/")) (("Shared/" "/"))\r\n';
              if (command === 'LIST "" ""') answer = '* LIST () "/" ""\r\n';
              else if (command.startsWith("LIST ")) {
                answer = [...extra, ...(caps.includes("NAMESPACE") ? ['() "/" "Shared/Team"', '() "/" "Others/Team"'] : []),
                  '() "/" "INBOX"', '(\\Archive) "/" "File Box"', '() "/" "Configured"',
                  '() "/" "Trash/Sub"', '() "/" "Junk E-mail"', '(\\Noselect) "/" "Container"',
                  '(\\Trash) "/" "Corbeille"', '() "/" "Corbeille/Sub"', '(\\Sent) "/" "A"',
                  '(\\All) "/" "B"', '(\\Junk) "/" "C"', '(\\Drafts) "/" "D"']
                  .map(f => "* LIST " + f + "\r\n").join("");
              }
              if (/^(EXAMINE|SELECT) /.test(command)) {
                answer = "* 3 EXISTS\r\n* OK [UIDVALIDITY " + (command.includes("INBOX") ? 55 : 66) + "] ok\r\n";
                completion = command.startsWith("EXAMINE") ? "OK [READ-ONLY] done" : "OK [READ-WRITE] done";
              }
              if (command.startsWith("UID FETCH ")) answer = "* 3 FETCH (UID 3 FLAGS ())\r\n";
              if (command.startsWith("UID MOVE ")) {
                answer = reply;
                completion = status;
              }
              setImmediate(() => this.push(Buffer.from(answer + tag + " " + completion + "\r\n")));
              done();
            },
          });
          setImmediate(() => { ready(); wire.push(Buffer.from("* OK ready\r\n")); });
          return Object.assign(wire, { setTimeout() {} });
        },
      },
    }),
  });
  return { adapter, commands, mutations: () => commands.filter(c => /\b(MOVE|STORE|COPY|EXPUNGE|CLOSE|CREATE|RENAME)\b/.test(c)) };
}

it("lists only safe selectable folders and verifies a single native move on the real ImapFlow command queue", async () => {
  const { adapter, commands, mutations } = fixture();
  const folders = await adapter.listFolders(a, creds);
  expect(folders.map(f => f.name).sort()).toEqual(["File Box", "INBOX"]);
  const folderId = folders.find(f => f.role === "archive")!.id;
  expect(await adapter.organize(a, creds, { tool: "move_message", folderId, messageId })).toEqual({
    outcome: "ok", messageId: "box:" + encode(scope, { folder: "File Box", validity: 66, uid: 9 }),
  });
  expect(commands).toContain('EXAMINE "File Box"');
  expect(commands).toContain("SELECT INBOX");
  expect(mutations()).toEqual(['UID MOVE 3 "File Box"']);
});

it.each(["UIDPLUS", "MOVE", ""])("never mutates without both capabilities (%s)", async caps => {
  const { adapter, mutations } = fixture(caps);
  expect(await adapter.organize(a, creds, change)).toEqual({ outcome: "rejected" });
  expect(mutations()).toEqual([]);
});

it.each(["", "66 4 9", "65 3 9", "66 3 0", "66 3 4294967296", "66 3:4 9:10", "66 3 9 10", "66 3 9] ok\r\n* OK [COPYUID 66 3 8"])(
  "does not replay ambiguous COPYUID %s", async code => {
    const { adapter, mutations } = fixture(undefined, code ? "* OK [COPYUID " + code + "] ok\r\n" : "");
    expect(await adapter.organize(a, creds, change)).toEqual({ outcome: "unknown" });
    expect(mutations()).toHaveLength(1);
  });

it("accepts a tagged mapping and rejects stale source validity or mismatched provision before dispatch", async () => {
  const { adapter, mutations } = fixture(undefined, "", "OK [COPYUID 66 3 9] done");
  expect(await adapter.organize({ ...a }, creds, change)).toEqual({ outcome: "rejected" });
  expect(await adapter.organize(a, { ...creds, host: "wrong.example.test" }, change)).toEqual({ outcome: "rejected" });
  for (const id of [encode(scope, { folder: "INBOX", validity: 54, uid: 3 }),
    encode("other", { folder: "INBOX", validity: 55, uid: 3 })]) {
    expect(await adapter.organize(a, creds, { ...change, messageId: "box:" + id })).toEqual({ outcome: "rejected" });
  }
  expect(mutations()).toEqual([]);
  expect((await adapter.organize(a, creds, change)).outcome).toBe("ok");
  expect(mutations()).toHaveLength(1);
});

it("excludes shared and other-user namespaces even under an empty personal prefix", async () => {
  const { adapter, commands } = fixture("MOVE UIDPLUS NAMESPACE");
  const folders = await adapter.listFolders(a, creds);
  expect(commands).toContain("NAMESPACE");
  expect(folders.map(f => f.name).sort()).toEqual(["File Box", "INBOX"]);
});

it("refuses ambiguous raw archive flags even when ImapFlow selects just one specialUse", async () => {
  const { adapter, mutations } = fixture(undefined, undefined, undefined, ['(\\Archive) "/" "Second"']);
  const folders = await adapter.listFolders(a, creds);
  expect(folders.map(f => f.name).sort()).toEqual(["File Box", "INBOX", "Second"]);
  expect(folders.some(f => f.role === "archive")).toBe(false);
  expect(await adapter.organize(a, creds, change)).toEqual({ outcome: "rejected" });
  expect(mutations()).toEqual([]);
});
