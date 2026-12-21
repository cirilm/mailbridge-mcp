import { connect as tlsConnect } from "node:tls";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ImapFlow, type ImapFlowOptions } from "imapflow";
import SMTPConnection, { type SMTPConnectionOptions } from "nodemailer/lib/smtp-connection";
import { ImapAdapter, type ImapOptions } from "../src/adapters/imap.js";
import type { Account, DraftInput, DraftSnapshot } from "../src/adapters/types.js";
import { snapshotHash } from "../src/policy/draft.js";

vi.mock("node:tls", async importOriginal => ({ ...await importOriginal<typeof import("node:tls")>(), connect: vi.fn() }));

const a: Account = {
  userId: "user", accountId: "account", label: "Mailbox", address: "self@example.test", provider: "imap",
  mailboxType: "own", status: "ok", grantedCapabilities: ["draft", "send"], sendPolicy: "confirm", isDefault: true,
};
const provision = { username: "self", host: "imap.example.test", smtpHost: "smtp.example.test", appendSent: true };
const c = { ...provision, imapPassword: "synthetic" };
const input: DraftInput = {
  to: [{ email: "to@example.test" }], cc: [{ email: "copy@example.test" }],
  bcc: [{ email: "private@example.test" }, { email: "another-private-address@example.test" }, { email: "hidden@example.test" }],
  subject: "A draft", bodyText: "hello\n.line", bodyHtml: "<p>hello</p>",
  attachments: [{ kind: "inline", filename: "file.txt", mimeType: "text/plain", contentBase64: "YWJj" }],
};
const date = "2026-12-01T10:00:00.500Z";
const bytes = Buffer.from([
  "From: Sender <sender@example.test>", "To: self@example.test", "Subject: Test", "Message-ID: <parent@example.test>",
  "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=part", "",
  "--part", "Content-Type: text/plain", "", "body", "--part", "Content-Type: application/octet-stream",
  'Content-Disposition: attachment; filename="file.bin"', "Content-Transfer-Encoding: base64", "", "YWJj", "--part--", "",
].join("\r\n"));

function fake(overrides: ImapOptions = {}) {
  let folder = "";
  const state = { validity: 55n, next: 4, draft: bytes, source: bytes, flags: ["\\Draft"], uid: 3 };
  const connect = vi.fn(async () => {});
  const close = vi.fn();
  const open = vi.fn(async (path: string) => {
    folder = path;
    return { path, uidValidity: state.validity, uidNext: state.next, exists: 3 };
  });
  const search = vi.fn(async (query: { uid: string }) => {
    const [low, high] = query.uid.split(":").map(Number);
    return [1, 2, 3].filter(n => n >= low! && n <= high!);
  });
  const fetchAll = vi.fn(async (uids: number[]) => uids.map(uid => ({
    uid, flags: new Set<string>(), internalDate: date, envelope: { subject: "row " + uid },
    bodyStructure: { type: uid === 1 ? "text/plain" : "application/octet-stream" },
  })).reverse());
  const fetchOne = vi.fn(async () => {
    const source = folder === "Drafts" ? state.draft : state.source;
    return {
      uid: state.uid, source, size: source.length, internalDate: date,
      flags: new Set(folder === "Drafts" ? state.flags : ["\\Seen", "\\Flagged"]),
    };
  });
  const append = vi.fn(async (destination: string, data: Buffer, _flags: string[]) => {
    if (destination === "Drafts") state.draft = Buffer.from(data);
    return { destination, uidValidity: state.validity, uid: state.uid };
  });
  const list = vi.fn(async () => ["Drafts", "Sent"].map(path => ({
    path, specialUse: "\\" + path, specialUseSource: "extension",
  })));
  const capabilities = new Map([["UIDPLUS", true]]);
  const resolve = vi.fn(async (_host: string) => ["93.184.216.34"]);
  const imap = vi.fn((_options: ImapFlowOptions) => Object.assign(new EventEmitter(), {
    connect, close, mailboxOpen: open, search, fetchAll, fetchOne, list, append, capabilities,
  }));
  type Callback = (err: Error | null, info?: { accepted: string[]; rejected: string[] }) => void;
  const send = vi.fn((env: { from: string; to: string[] }, _raw: Buffer, done: Callback) =>
    done(null, { accepted: env.to, rejected: [] }));
  const login = vi.fn((_auth: unknown, done: (err: Error | null, ok?: boolean) => void) => done(null, true));
  const smtp = vi.fn((_options: SMTPConnectionOptions) => Object.assign(new EventEmitter(), {
    connect: (done: () => void) => done(), login, close, send,
  }));
  const adapter = new ImapAdapter({
    provision: () => provision, resolve, imap: imap as unknown as ImapOptions["imap"],
    smtp: smtp as unknown as ImapOptions["smtp"], ...overrides,
  });
  const id = async () => (await adapter.search(a, c, { limit: 1 })).messages[0]!.messageId.split(":")[1]!;
  const draft = async () => adapter.getDraft(a, c, (await adapter.createDraft(a, c, input)).draftId);
  return { adapter, id, draft, state, imap, smtp, resolve, connect, close, login, send, open, search,
    fetchAll, fetchOne, append, list, capabilities };
}

describe("IMAP transport", () => {
  it("keeps the existing no-arg wiring disabled and rejects unverified credentials and ports", async () => {
    await expect(new ImapAdapter().search(a, c, { limit: 1 })).rejects.toMatchObject({ code: "not_implemented" });
    const h = fake();
    for (const bad of [{ host: "other.example.test" }, { username: "other" }, { port: 143 }, { smtpPort: 587 }, { imapPassword: "" }]) {
      await expect(h.adapter.search(a, { ...c, ...bad }, { limit: 1 })).rejects.toMatchObject({ code: "provider_error" });
    }
    await expect(h.adapter.createDraft({ ...a, grantedCapabilities: [] }, c, input)).rejects.toMatchObject({ code: "insufficient_scope" });
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it.each(["127.0.0.1", "10.0.0.1", "100.100.100.200", "169.254.169.254", "168.63.129.16", "172.16.0.1",
    "192.168.10.2", "0.0.0.0", "198.18.0.1", "224.1.1.1", "255.255.255.255", "::1", "::", "::ffff:8.8.8.8",
    "::ffff:7f00:1", "fe80::1%lo0", "fd00:ec2::254", "64:ff9b::1", "2001:db8::1", "2002:0808:0808::1", "bad"])
  ("rejects mixed DNS answers including %s", async ip => {
    const h = fake({ resolve: async () => ["8.8.8.8", ip] });
    expect(await h.adapter.health(a, c)).toBe("error");
    expect(h.imap).not.toHaveBeenCalled();
  });

  it("keeps DNS and certificate identity separate, closes per call and redacts auth errors", async () => {
    const h = fake({ resolve: async () => ["2606:4700:4700::1111"] });
    expect(await h.adapter.health(a, c)).toBe("ok");
    expect(h.imap.mock.calls[0]![0]).toMatchObject({
      host: "2606:4700:4700::1111", port: 993, secure: true, servername: c.host, logger: false,
      tls: { rejectUnauthorized: true, servername: c.host, minVersion: "TLSv1.2" }, disableCompression: true,
    });
    h.connect.mockRejectedValue(Object.assign(new Error("sensitive"), { authenticationFailed: true }));
    expect(await h.adapter.health(a, c)).toBe("reauth_required");
    await expect(h.adapter.search(a, c, { limit: 1 })).rejects.toMatchObject({ code: "auth_expired", message: expect.not.stringContaining("sensitive") });
    expect(h.close).toHaveBeenCalledTimes(3);
  });

  it("aborts stalled DNS before connect and closes stalled sessions on deadline", async () => {
    const controller = new AbortController();
    const h = fake();
    let resume!: (ips: string[]) => void;
    h.resolve.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    const pending = h.adapter.search(a, c, { limit: 1 }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "provider_error" });
    resume(["8.8.8.8"]);
    expect(h.imap).not.toHaveBeenCalled();
    const stalled = fake({ deadlineMs: 20 });
    stalled.connect.mockImplementation(() => new Promise(() => {}));
    expect(await stalled.adapter.health(a, c)).toBe("error");
    expect(stalled.close).toHaveBeenCalledOnce();
  });

  it("limits simultaneous sessions across instances and releases slots on abort", async () => {
    const h = fake();
    const controller = new AbortController();
    h.connect.mockImplementation(() => new Promise(() => {}));
    const pending = Promise.allSettled(Array.from({ length: 4 }, () =>
      h.adapter.search(a, c, { limit: 1 }, controller.signal)));
    await expect(fake().adapter.search(a, c, { limit: 1 })).rejects.toMatchObject({ code: "rate_limited" });
    expect(await fake().adapter.health({ ...a, userId: "other" }, c)).toBe("ok");
    expect(await fake().adapter.health({ ...a, accountId: "other" }, c)).toBe("ok");
    controller.abort();
    await pending;
    expect(await fake().adapter.health(a, c)).toBe("ok");
  });

  it("bounds the host across accounts and returns both slots after failure and cancellation", async () => {
    const h = fake();
    h.connect.mockImplementation(() => new Promise(() => {}));
    const controllers = Array.from({ length: 31 }, () => new AbortController());
    const held = controllers.map((controller, i) => h.adapter.search(
      { ...a, userId: String(Math.floor(i / 4)) }, c, { limit: 1 }, controller.signal));
    const last = { ...a, userId: "7" };
    const failing = fake();
    failing.connect.mockRejectedValueOnce(new Error());
    await expect(failing.adapter.search(last, c, { limit: 1 })).rejects.toMatchObject({ code: "provider_error" });
    const final = new AbortController();
    const pending = h.adapter.search(last, c, { limit: 1 }, final.signal);
    try {
      await expect(fake().adapter.search(a, c, { limit: 1 })).rejects.toMatchObject({ code: "rate_limited" });
      expect(h.resolve).toHaveBeenCalledTimes(32);
      final.abort();
      await expect(pending).rejects.toMatchObject({ code: "provider_error" });
      expect(await fake().adapter.health(last, c)).toBe("ok");
    } finally {
      final.abort();
      controllers.forEach(controller => controller.abort());
      await Promise.allSettled([...held, pending]);
    }
  });
});

describe("IMAP reads", () => {
  it("pages descending UIDs, binds equivalent inclusive dates and checks filters after fetch", async () => {
    const h = fake();
    const q = { limit: 2, folder: "Archive", query: "term", subject: "row", from: "sender", to: "me", unread: true,
      hasAttachment: true, since: "2026-12-01T10:00:00Z", until: "2026-12-01T10:00:00Z" };
    const first = await h.adapter.search(a, c, q);
    expect(h.search).toHaveBeenCalledWith({ uid: "1:3", deleted: false, text: "term", subject: "row", from: "sender",
      to: "me", seen: false, since: new Date("2026-11-30"), before: new Date("2026-12-03") }, { uid: true, strict: true });
    expect(first.messages.map(v => v.subject)).toEqual(["row 3", "row 2"]);
    const cursor = first.nextCursor!;
    const last = await h.adapter.search(a, c, { ...q, cursor, since: "2026-12-01T11:00:00+01:00" });
    expect(last.messages).toEqual([]);
    expect(last.nextCursor).toBeUndefined();
    for (const change of [{ limit: 1 }, { folder: "Other" }, { query: "changed" }, { cursor: cursor + "=" }]) {
      await expect(h.adapter.search(a, c, { ...q, cursor, ...change })).rejects.toMatchObject({ code: "not_found" });
    }
    expect((await h.adapter.search(a, c, { limit: 3, since: "2026-12-01T10:00:01Z" })).messages).toEqual([]);
    h.state.validity++;
    await expect(h.adapter.search(a, c, { ...q, cursor })).rejects.toMatchObject({ code: "not_found" });
  });

  it("bounds sparse search and rejects unexpected UIDs", async () => {
    const h = fake();
    h.state.next = 1_000_001;
    const result = await h.adapter.search(a, c, { limit: 10000 });
    expect(h.search.mock.calls[0]![0].uid).toBe("991809:1000000");
    expect(result.nextCursor).toBeTruthy();
    expect(h.fetchAll).not.toHaveBeenCalled();
    h.search.mockResolvedValueOnce([1]);
    await expect(h.adapter.search(a, c, { limit: 1 })).rejects.toMatchObject({ code: "provider_error" });
  });

  it("rejects account, UIDVALIDITY, UID and size mismatches", async () => {
    const h = fake();
    const id = await h.id();
    await expect(h.adapter.getMessage({ ...a, accountId: "other" }, c, id)).rejects.toMatchObject({ code: "not_found" });
    h.state.validity++;
    await expect(h.adapter.getMessage(a, c, id)).rejects.toMatchObject({ code: "not_found" });
    expect(h.fetchOne).not.toHaveBeenCalled();
    h.state.validity--;
    h.state.uid++;
    await expect(h.adapter.getMessage(a, c, id)).rejects.toMatchObject({ code: "not_found" });
    h.state.uid--;
    const item = await h.fetchOne();
    h.fetchOne.mockResolvedValueOnce({ ...item, size: bytes.length + 1 });
    await expect(h.adapter.getMessage(a, c, id)).rejects.toMatchObject({ code: "provider_error" });
    h.fetchOne.mockResolvedValueOnce({ ...item, size: 4194305 });
    await expect(h.adapter.getMessage(a, c, id)).rejects.toMatchObject({ code: "too_large" });
  });

  it("binds MIME files to the message, enforces stream and decoded limits and rejects embedded mail", async () => {
    const h = fake();
    const id = await h.id();
    const msg = await h.adapter.getMessage(a, c, id);
    expect(msg).toMatchObject({ messageId: a.accountId + ":" + id, untrusted: true, subject: "Test", bodyText: "body",
      flags: { read: true, flagged: true }, attachments: [{ filename: "file.bin", sizeBytes: 3 }] });
    const file = msg.attachments[0]!.attachmentId;
    expect((await h.adapter.getAttachment(a, c, id, file, { maxBytes: 3 })).bytes.toString()).toBe("abc");
    expect(h.imap.mock.calls.at(-1)![0].maxLiteralSize).toBeLessThan(530000);
    await expect(h.adapter.getAttachment(a, c, id, file, { maxBytes: 2 })).rejects.toMatchObject({ code: "too_large" });
    const other = (await h.adapter.search(a, c, { limit: 2 })).messages[1]!.messageId.split(":")[1]!;
    h.state.uid = 2;
    await expect(h.adapter.getAttachment(a, c, other, file)).rejects.toMatchObject({ code: "not_found" });
    h.state.uid = 3;
    h.state.source = Buffer.from(bytes.toString().replace("application/octet-stream", "message/rfc822"));
    const embedded = (await h.adapter.getMessage(a, c, id)).attachments[0]!;
    await expect(h.adapter.getAttachment(a, c, id, embedded.attachmentId)).rejects.toMatchObject({ code: "unsupported_content" });
  });
});

describe("IMAP draft approval and submission", () => {
  it("verifies APPENDUID and re-read, approves only Bcc-free bytes and sends that exact buffer once", async () => {
    const h = fake();
    const d = await h.draft();
    if (d.provider !== "imap") throw new Error();
    expect(h.append).toHaveBeenCalledWith("Drafts", h.state.draft, ["\\Draft", "\\Seen"]);
    expect(h.state.draft.toString()).toContain("Bcc:");
    expect(d.rawMime.toString()).not.toMatch(/Bcc:|private|hidden/i);
    expect(d.contentHash).toBe(snapshotHash(a, d.draftId, d));
    expect(d.attachments[0]!.sha256).toMatch(/^[a-f0-9]{64}$/);
    await expect(h.adapter.sendDraft(a, c, d)).resolves.toEqual({});
    expect(h.smtp.mock.calls[0]![0]).toMatchObject({
      host: "93.184.216.34", port: 465, secure: true, servername: c.smtpHost,
      tls: { rejectUnauthorized: true, servername: c.smtpHost, minVersion: "TLSv1.2" },
    });
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.send.mock.calls[0]![0]).toEqual({ from: a.address, size: d.rawMime.length, to: [
      "to@example.test", "copy@example.test", "private@example.test", "another-private-address@example.test", "hidden@example.test",
    ] });
    expect(h.send.mock.calls[0]![1].equals(d.rawMime)).toBe(true);
    expect(h.append).toHaveBeenLastCalledWith("Sent", d.rawMime, ["\\Seen"]);
  });

  it("resolves the parent by bound ID for reply and forward", async () => {
    const h = fake();
    const parent = a.accountId + ":" + await h.id();
    await h.adapter.createDraft(a, c, { ...input, replyToMessageId: parent });
    expect(h.state.draft.toString()).toContain("In-Reply-To: <parent@example.test>");
    const f = await h.adapter.createDraft(a, c, { ...input, forwardMessageId: parent });
    expect((await h.adapter.getDraft(a, c, f.draftId)).bodyText).toContain("Forwarded message");
  });

  it("budgets two full reads plus protocol bytes for replies without raising literal limits", async () => {
    const h = fake();
    const parent = a.accountId + ":" + await h.id();
    const limit = 4 * 1024 * 1024;
    const wire = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    const connect = vi.mocked(tlsConnect);
    connect.mockReturnValueOnce(wire as unknown as ReturnType<typeof tlsConnect>);
    h.connect.mockImplementationOnce(async () => {
      const options = h.imap.mock.calls.at(-1)![0];
      options.transport!.connect({ host: c.host, port: 993, secure: true }, () => {});
      const ready = connect.mock.calls.at(-1)![1] as unknown as () => void;
      ready();
      const chunk = Buffer.alloc(limit);
      wire.emit("data", chunk);
      wire.emit("data", Buffer.from("* OK appended\r\n"));
      wire.emit("data", chunk);
      expect(wire.destroy).not.toHaveBeenCalled();
      wire.emit("data", chunk);
    });
    await h.adapter.createDraft(a, c, { ...input, replyToMessageId: parent });
    expect(h.imap.mock.calls.at(-1)![0].maxLiteralSize).toBe(limit + 1);
    expect(connect.mock.calls.at(-1)![0]).toMatchObject({
      host: "93.184.216.34", port: 993, servername: c.host, rejectUnauthorized: true,
    });
    expect(wire.destroy).toHaveBeenCalledWith(expect.objectContaining({ code: "too_large" }));
  });

  it("rejects a same-length MIME rewrite after APPEND without retrying", async () => {
    const h = fake();
    h.append.mockImplementationOnce(async (destination, data) => {
      h.state.draft = Buffer.from(data);
      h.state.draft[0] = data[0]! ^ 1;
      return { destination, uidValidity: h.state.validity, uid: h.state.uid };
    });
    await expect(h.adapter.createDraft(a, c, input)).rejects.toMatchObject({ code: "invalid_draft" });
    expect(h.append).toHaveBeenCalledOnce();
  });

  it("requires UIDPLUS and server confirmation of the stored draft", async () => {
    const h = fake();
    h.capabilities.clear();
    await expect(h.adapter.createDraft(a, c, input)).rejects.toMatchObject({ code: "unsupported_content" });
    expect(h.append).not.toHaveBeenCalled();
    h.capabilities.set("UIDPLUS", true);
    h.append.mockResolvedValueOnce({ destination: "Drafts", uid: 3, uidValidity: 0n });
    await expect(h.adapter.createDraft(a, c, input)).rejects.toMatchObject({ code: "invalid_draft" });
    h.state.flags = [];
    await expect(h.adapter.createDraft(a, c, input)).rejects.toMatchObject({ code: "invalid_draft" });
  });

  it("rejects changed or forged snapshots, mismatched hosts, duplicate headers and stale IDs before SMTP", async () => {
    const h = fake();
    const d = await h.draft();
    const forged: DraftSnapshot = { ...d, bcc: [] };
    await expect(h.adapter.sendDraft(a, c, { ...forged, contentHash: snapshotHash(a, d.draftId, forged) }))
      .rejects.toMatchObject({ code: "draft_changed" });
    await expect(h.adapter.sendDraft({ ...a, sendPolicy: "draft_only" }, c, d)).rejects.toMatchObject({ code: "policy_blocked" });
    await expect(h.adapter.sendDraft(a, { ...c, smtpHost: "bad.example.test" }, d)).rejects.toMatchObject({ code: "insufficient_scope" });
    const text = h.state.draft.toString();
    for (const header of ["Bcc: extra@example.test", "From: self@example.test", "Reply-To: other@example.test",
      "Sender: other@example.test", "Resent-To: other@example.test", "Bcc : hidden@example.test"]) {
      h.state.draft = Buffer.from(header + "\r\n" + text);
      await expect(h.adapter.sendDraft(a, c, d)).rejects.toMatchObject({ code: "invalid_draft" });
    }
    h.state.draft = Buffer.from(text.replace("private@", "changed@"));
    await expect(h.adapter.sendDraft(a, c, d)).rejects.toMatchObject({ code: "draft_changed" });
    h.state.validity++;
    await expect(h.adapter.sendDraft(a, c, d)).rejects.toMatchObject({ code: "not_found" });
    expect(h.smtp).not.toHaveBeenCalled();
  });

  it("blocks SMTP DNS rebinding and does not send on cancelled login", async () => {
    const h = fake();
    const d = await h.draft();
    h.resolve.mockImplementation(host => Promise.resolve([host === c.smtpHost ? "::1" : "8.8.8.8"]));
    await expect(h.adapter.sendDraft(a, c, d)).rejects.toMatchObject({ code: "provider_error" });
    expect(h.smtp).not.toHaveBeenCalled();
    const controller = new AbortController();
    h.resolve.mockResolvedValue(["8.8.8.8"]);
    h.login.mockImplementationOnce((_, done) => { controller.abort(); done(null, true); });
    await expect(h.adapter.sendDraft(a, c, d, controller.signal)).rejects.toMatchObject({ code: "provider_error" });
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each(["error", "partial", "abort"])("reports %s after submission as unknown with no retry", async mode => {
    const h = fake();
    const d = await h.draft();
    const controller = new AbortController();
    h.send.mockImplementationOnce((env, _, done) => {
      if (mode === "abort") controller.abort();
      else if (mode === "partial") done(null, { accepted: env.to.slice(1), rejected: [env.to[0]!] });
      else done(new Error("sensitive SMTP response"));
    });
    await expect(h.adapter.sendDraft(a, c, d, controller.signal)).rejects.toMatchObject({ code: "send_unknown" });
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.append).toHaveBeenCalledOnce();
  });

  it("keeps successful submission final even if Sent APPEND fails", async () => {
    const h = fake();
    const d = await h.draft();
    h.append.mockRejectedValueOnce(new Error("archive failed"));
    await expect(h.adapter.sendDraft(a, c, d)).resolves.toEqual({});
    expect(h.append).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledOnce();
  });
});

it("passes the exact approved DATA through Nodemailer over a synthetic socket with explicit RCPT commands", async () => {
  const commands: string[] = [];
  let data = "";
  let receiving = false;
  const socket = new Duplex({
    read() {},
    write(chunk, _, done) {
      const line = chunk.toString("latin1");
      const reply = (value: string) => setImmediate(() => this.push(Buffer.from(value + "\r\n")));
      if (receiving) {
        data += line;
        if (data.endsWith("\r\n.\r\n")) reply("250 accepted");
      } else if (line.startsWith("EHLO ")) reply("250-test\r\n250 AUTH PLAIN");
      else if (line.startsWith("AUTH PLAIN ")) reply("235 ok");
      else if (line === "DATA\r\n") {
        receiving = true;
        reply("354 ready");
      } else {
        commands.push(line.trim());
        reply("250 ok");
      }
      done();
    },
  });
  Object.assign(socket, { setTimeout() {} });
  socket.push(Buffer.from("220 test\r\n"));
  const h = fake({
    smtp: options => new SMTPConnection({ ...options, connection: socket as Socket, secured: true }),
  });
  const d = await h.draft();
  if (d.provider !== "imap") throw new Error();
  await h.adapter.sendDraft(a, c, d);
  expect(commands).toEqual(["MAIL FROM:<" + a.address + ">",
    ...[...d.to, ...d.cc, ...d.bcc].map(v => "RCPT TO:<" + v.email + ">")]);
  const delivered = Buffer.from(data.slice(0, -3).replace(/(^|\r\n)\.\./g, "$1."), "latin1");
  expect(delivered.equals(d.rawMime)).toBe(true);
  expect(socket.destroyed).toBe(true);
});

it("does not confuse a definitive rejection with an ambiguous submission", async () => {
  const h = fake();
  const d = await h.draft();
  h.send.mockImplementationOnce((_, __, done) => done(Object.assign(new Error(), { code: "EENVELOPE", responseCode: 550 })));
  await expect(h.adapter.sendDraft(a, c, d)).rejects.toMatchObject({ code: "provider_error" });
  expect(h.send).toHaveBeenCalledOnce();
});

it("bounds MIME part counts, rejects stale folder and UID edits, and stops between SELECT and FETCH", async () => {
  const h = fake();
  const id = await h.id();
  await expect(h.adapter.getMessage(a, c, id.replace("SU5CT1g", "U2VudA"))).rejects.toMatchObject({ code: "not_found" });
  await expect(h.adapter.getMessage(a, c, id.slice(0, -1) + "2")).rejects.toMatchObject({ code: "not_found" });
  const controller = new AbortController();
  h.open.mockImplementationOnce(async path => {
    controller.abort();
    return { path, uidValidity: 55n, uidNext: 4, exists: 3 };
  });
  await expect(h.adapter.getMessage(a, c, id, controller.signal)).rejects.toMatchObject({ code: "provider_error" });
  expect(h.fetchOne).not.toHaveBeenCalled();
  h.state.source = Buffer.from("Content-Type: multipart/mixed; boundary=z\r\n\r\n" +
    "--z\r\nContent-Type: text/plain\r\n\r\na\r\n".repeat(300) + "--z--\r\n");
  await expect(h.adapter.getMessage(a, c, id)).rejects.toMatchObject({ code: "too_large" });
});

it("uses read-only selection, UID SEARCH and bounded BODY.PEEK through ImapFlow on a synthetic wire", async () => {
  const commands: string[] = [];
  const h = fake({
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
              if (command === "CAPABILITY") answer = "* CAPABILITY IMAP4rev1 UIDPLUS\r\n";
              if (/^(LIST|LSUB) /.test(command)) answer = '* LIST () "/" "INBOX"\r\n';
              if (command.startsWith("EXAMINE ")) {
                answer = "* 3 EXISTS\r\n* OK [UIDVALIDITY 55] ok\r\n* OK [UIDNEXT 4] ok\r\n";
              }
              if (command.startsWith("UID SEARCH ")) answer = "* SEARCH 3\r\n";
              if (command.startsWith("UID FETCH ")) {
                const props = command.includes("BODY.PEEK")
                  ? "RFC822.SIZE " + bytes.length + " BODY[]<0> {" + bytes.length + "}\r\n" + bytes.toString()
                  : 'ENVELOPE (NIL "Test" NIL NIL NIL NIL NIL NIL NIL NIL) BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 4 1)';
                answer = '* 3 FETCH (UID 3 FLAGS () INTERNALDATE "01-Dec-2026 10:00:00 +0000" ' + props + ")\r\n";
              }
              setImmediate(() => this.push(Buffer.from(answer + tag + " OK done\r\n")));
              done();
            },
          });
          setImmediate(() => { ready(); wire.push(Buffer.from("* OK ready\r\n")); });
          return Object.assign(wire, { setTimeout() {} });
        },
      },
    }),
  });
  const result = await h.adapter.getMessage(a, c, await h.id());
  expect(result.bodyText).toBe("body");
  expect(commands).toContain("EXAMINE INBOX");
  expect(commands.some(line => line.includes("UID SEARCH UNDELETED UID 1:3"))).toBe(true);
  expect(commands.some(line => line.includes("UID FETCH 3") && line.includes("BODY.PEEK[]<0.4194305>"))).toBe(true);
});

it("accepts case-insensitive system flags and refuses deleted drafts", async () => {
  const h = fake({ provision: () => ({ ...provision, appendSent: false, draftsFolder: "Drafts" }) });
  h.state.flags = ["\\DRAFT"];
  const d = await h.draft();
  h.state.flags.push("\\deleted");
  await expect(h.adapter.sendDraft(a, c, d)).rejects.toMatchObject({ code: "not_found" });
  expect(h.smtp).not.toHaveBeenCalled();
  h.state.flags.pop();
  await h.adapter.sendDraft(a, c, d);
  expect(h.append).toHaveBeenCalledOnce();
  expect(h.list).not.toHaveBeenCalled();
});
