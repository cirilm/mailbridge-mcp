import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { AdapterError } from "../src/adapters/errors.js";
import { GmailAdapter } from "../src/adapters/gmail.js";
import type { Account, DraftSnapshot } from "../src/adapters/types.js";
import { snapshotHash } from "../src/policy/draft.js";
import { createMailbridgeServer } from "../src/tools/server.js";
import { ApprovalService, type Writes } from "../src/tools/write.js";
import type { ToolContext } from "../src/tools/index.js";

const owner: Account = {
  userId: "u", accountId: "a", address: "owner@example.test", provider: "gmail", sendPolicy: "confirm",
  grantedCapabilities: ["draft", "send"], status: "ok", mailboxType: "own", isDefault: true, label: "owner",
};
const args = { account_id: "a", subject: "private", to: [{ email: "to@example.test" }] };
const snapshot: DraftSnapshot = {
  draftId: "d", accountId: "a", from: { email: owner.address }, to: args.to, cc: [{ email: "cc@example.test" }],
  bcc: [{ email: "secret@example.test" }], provider: "gmail", rawMime: Buffer.from("synthetic"),
  attachments: [], subject: "private", bodyText: "body", contentHash: "untrusted",
};
const approvalId = "A-_".repeat(14) + "A";
const input = { approvalId, telegramUserId: "1", chatId: "1", messageId: "2", decision: "approve" } as const;
const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of close.splice(0)) await f(); });

async function setup(options?: ConstructorParameters<typeof GmailAdapter>[0]) {
  const account = { ...owner };
  const ctx: ToolContext = {
    userId: "u", listAccounts: async () => [account],
    getAccount: async (id) => id === "a" ? account : { ...account, accountId: id, userId: id === "foreign" ? "v" : "u" },
    credentialsFor: vi.fn(async () => ({ accessToken: "fake" })), audit: vi.fn(async () => undefined),
  };
  const adapter = new GmailAdapter(options ?? { fetchImpl: async () => { throw Error("unexpected"); } });
  const create = vi.spyOn(adapter, "createDraft").mockResolvedValue(snapshot);
  const read = vi.spyOn(adapter, "getDraft").mockResolvedValue(snapshot);
  const send = vi.spyOn(adapter, "sendDraft").mockResolvedValue({});
  const attachment = vi.spyOn(adapter, "getAttachment").mockResolvedValue({
    meta: { filename: "file.txt", sizeBytes: 3, mimeType: "text/plain", isInline: false, attachmentId: "mb1.fake" },
    bytes: Buffer.from("abc"),
  });
  const channel = { requestApproval: vi.fn(async () => undefined), finalize: vi.fn(async () => undefined) };
  let consumed = false;
  const store = {
    begin: vi.fn(async () => undefined), prepare: vi.fn(async () => account),
    enqueue: vi.fn(async () => ({ approvalId, expiresAt: 123, created: true })),
    decide: vi.fn(async () => {
      if (consumed) return;
      consumed = true;
      return { userId: "u", accountId: "a", draftId: "d", contentHash: snapshotHash(owner, "d", snapshot), approvalId };
    }),
    claim: vi.fn(async () => account), finish: vi.fn(async () => true), recover: vi.fn(async () => []),
  } satisfies Writes;
  const service = new ApprovalService(store, channel, () => adapter, () => ctx);
  const server = createMailbridgeServer(ctx, { writes: store, adapterFor: () => adapter, approvalChannel: channel });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(left), client.connect(right)]);
  close.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, data: object) => {
    const result = await client.callTool({ name, arguments: { ...data } });
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  return { ctx, account, channel, store, create, read, send, attachment, service, call, adapter };
}

it("resolves opaque source handles under the source owner and audits before access", async () => {
  const h = await setup();
  const response = await h.call("create_draft", {
    ...args, attachments: [{ source_message_id: "other:m", attachment_id: "mb1.fake" }],
  });
  expect(response).toEqual({ draft_id: "d", account_id: "a", send_policy: "confirm" });
  expect(h.store.begin).toHaveBeenCalledBefore(h.attachment);
  expect(h.ctx.audit).toHaveBeenCalledBefore(h.attachment);
  expect(h.attachment).toHaveBeenCalledWith(expect.objectContaining({ accountId: "other" }), expect.anything(),
    "m", "mb1.fake", expect.objectContaining({ maxBytes: 2_000_000 }));
  expect(h.create.mock.calls[0]![2].attachments).toEqual([
    { kind: "inline", contentBase64: "YWJj", filename: "file.txt", mimeType: "text/plain" },
  ]);
});

it.each([
  { attachments: [{ file_ref: "unknown" }] },
  { attachments: [{ source_message_id: "foreign:m", attachment_id: "opaque" }] },
  { reply_to_message_id: "other:m" }, { forward_message_id: "other:m" },
  { reply_to_message_id: "a:m", forward_message_id: "a:m" },
  { subject: "private\r\nBcc: extra@example.test" },
  { cc: [{ email: "user@example.test,extra@example.test" }] },
  { bcc: [{ email: "one@example.test", name: "private\nextra" }] },
  { attachments: [{ filename: "bad\nname", mime_type: "text/plain", content_base64: "YWJj" }] },
  { attachments: [{ filename: "a", mime_type: "text/plain", content_base64: "AB==" }] },
])("rejects unsafe draft data before provider I/O", async (diff) => {
  const h = await setup();
  const response = await h.call("create_draft", { ...args, ...diff });
  expect(response.error).toBeTruthy();
  expect(JSON.stringify(response)).not.toContain("private");
  expect(h.create).not.toHaveBeenCalled();
  expect(h.attachment).not.toHaveBeenCalled();
});

it("fails closed on quota/audit errors and scope reductions during refresh", async () => {
  const h = await setup();
  h.store.begin.mockRejectedValueOnce(Error("private"));
  expect((await h.call("create_draft", args)).error).toBeTruthy();
  expect(h.ctx.credentialsFor).not.toHaveBeenCalled();
  vi.mocked(h.ctx.credentialsFor).mockImplementationOnce(async () => {
    h.account.grantedCapabilities = [];
    return {};
  });
  expect((await h.call("create_draft", args)).error).toBe("insufficient_scope");
  expect(h.create).not.toHaveBeenCalled();
});

it("returns pending only and never passes Bcc addresses, bodies or content hashes to Telegram", async () => {
  const h = await setup();
  expect(await h.call("send_draft", { account_id: "a", draft_id: "d" })).toEqual({ status: "pending", expires_at: 123 });
  expect(h.channel.requestApproval).toHaveBeenCalledWith({
    userId: "u", accountAddress: owner.address, accountLabel: "owner", approvalId, draftId: "d",
    recipients: ["to@example.test", "cc@example.test"], bccCount: 1, subject: "private", attachmentNames: [], expiresAt: 123,
  });
  expect(h.send).not.toHaveBeenCalled();
  await h.service.onDecision(input);
  expect(h.store.claim).toHaveBeenCalledBefore(h.send);
  expect(h.send).toHaveBeenCalledTimes(1);
  expect(h.store.finish).toHaveBeenCalledWith("u", approvalId, "sending", "sent", undefined);
});

it.each(["rejected", "failed", "sent"])("keeps a committed %s decision when Telegram fails", async (outcome) => {
  const h = await setup();
  h.channel.finalize.mockRejectedValueOnce(new Error("offline"));
  if (outcome === "failed") h.account.sendPolicy = "draft_only";
  const decision = outcome === "rejected" ? "reject" : "approve";
  await expect(h.service.onDecision({ ...input, decision })).resolves.toBeUndefined();
  await expect(h.service.onDecision(input)).rejects.toThrow("Approval decision not recorded");
  expect(h.channel.finalize).toHaveBeenCalledExactlyOnceWith(approvalId, outcome);
  expect(h.send).toHaveBeenCalledTimes(outcome === "sent" ? 1 : 0);
  if (outcome === "failed") expect(h.store.finish).toHaveBeenCalledWith("u", approvalId, "approved", "failed");
});

it.each(["changed", "policy", "expired", "reject", "ambiguous"])("stops on %s and never retries", async (fault) => {
  const h = await setup();
  if (fault === "changed") h.read.mockResolvedValue({ ...snapshot, bodyText: "changed" });
  if (fault === "policy") h.account.sendPolicy = "draft_only";
  if (fault === "expired") h.store.claim.mockRejectedValue(new AdapterError("invalid_draft"));
  if (fault === "ambiguous") h.send.mockRejectedValue(new Error("socket closed"));
  await h.service.onDecision({ ...input, decision: fault === "reject" ? "reject" : "approve" });
  await expect(h.service.onDecision(input)).rejects.toThrow("Approval decision not recorded");
  if (fault === "ambiguous") {
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.store.finish).toHaveBeenCalledWith("u", approvalId, "sending", "unknown", undefined);
  } else expect(h.send).not.toHaveBeenCalled();
  expect(h.channel.finalize).toHaveBeenCalledWith(approvalId, fault === "reject" ? "rejected" : "failed");
});

it("uses the current Gmail part download ID for an owned mb1 source and preserves the exact file in the created draft", async () => {
  let downloadId = "old";
  let raw = "";
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/messages/m?format=full")) return Response.json({
      id: "m", internalDate: "1767225600000", payload: {
        mimeType: "multipart/mixed", headers: [], parts: [{
          partId: "1", filename: "example.txt", mimeType: "text/plain", body: { attachmentId: downloadId, size: 3 },
        }],
      },
    });
    if (url.endsWith("/messages/m/attachments/new")) return Response.json({ size: 3, data: "YWJj" });
    if (url.endsWith("/drafts")) {
      raw = JSON.parse(String(init.body)).message.raw;
      return Response.json({ id: "d" });
    }
    if (url.endsWith("/drafts/d?format=raw")) return Response.json({ id: "d", message: { raw } });
    throw new Error("unexpected request");
  });
  const h = await setup({ fetchImpl });
  h.attachment.mockRestore();
  h.read.mockRestore();
  h.create.mockRestore();
  const source = (await h.ctx.getAccount("other"))!;
  const message = await h.adapter.getMessage(source, { accessToken: "fake" }, "m");
  const handle = message.attachments[0]!.attachmentId;
  expect(handle).toMatch(/^mb1\./);
  downloadId = "new";
  const request = { ...args, body_text: "review", attachments: [{ source_message_id: "other:m", attachment_id: handle }] };
  expect(await h.call("create_draft", request)).toMatchObject({ draft_id: "d" });
  expect(fetchImpl.mock.calls.map(([url]) => url.split("/me/")[1])).toEqual([
    "messages/m?format=full", "messages/m?format=full", "messages/m/attachments/new", "drafts", "drafts/d?format=raw",
  ]);
  const d = await h.adapter.getDraft(owner, { accessToken: "fake" }, "d");
  expect(d.attachments).toMatchObject([{ filename: "example.txt", sizeBytes: 3 }]);
  const wrong = { ...request, attachments: [{ source_message_id: "a:m", attachment_id: handle }] };
  expect((await h.call("create_draft", wrong)).error).toBe("not_found");
});
