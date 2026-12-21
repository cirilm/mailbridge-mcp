import { describe, expect, it, vi } from "vitest";
import { GmailAdapter } from "../src/adapters/gmail.js";
import { M365Adapter } from "../src/adapters/m365.js";
import type { Account, DraftInput } from "../src/adapters/types.js";
import { snapshotHash } from "../src/policy/draft.js";

const gmail: Account = {
  accountId: "a", userId: "u", label: "mail", provider: "gmail", address: "owner@example.test", status: "ok",
  mailboxType: "own", sendPolicy: "confirm", grantedCapabilities: ["draft", "send"], isDefault: true,
};
const graph = { ...gmail, provider: "m365" } as const;
const token = { accessToken: "synthetic" };
const input: DraftInput = {
  subject: "hello", to: [{ name: "One, Two", email: "to@example.test" }],
  cc: [{ email: "cc@example.test" }], bcc: [{ email: "bcc@example.test" }],
  bodyText: "plain text", bodyHtml: "<b>html</b>",
  attachments: [{ kind: "inline", contentBase64: "YWJj", filename: "file.txt", mimeType: "text/plain" }],
};

describe("Gmail submissions", () => {
  it("round trips all recipient classes, threading, both bodies and bytes and submits exactly the approved MIME", async () => {
    let raw = "";
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("/messages/m?")) return Response.json({
        id: "m", threadId: "thread", payload: { headers: [{ name: "Message-ID", value: "<parent@example.test>" }] },
      });
      if (url.endsWith("/drafts")) {
        raw = JSON.parse(String(init.body)).message.raw;
        return Response.json({ id: "d" });
      }
      if (url.endsWith("/drafts/send")) return Response.json({ id: "sent" });
      return Response.json({ id: "d", message: { raw, threadId: "thread" } });
    });
    const adapter = new GmailAdapter({ fetchImpl });
    const created = await adapter.createDraft(gmail, token, { ...input, replyToMessageId: "a:m" });
    const d = await adapter.getDraft(gmail, token, created.draftId);
    expect(d).toMatchObject({ contentHash: created.contentHash, threadId: "thread", bcc: input.bcc, cc: input.cc,
      bodyText: expect.stringContaining("plain text"), bodyHtml: expect.stringContaining("html"),
      attachments: [{ filename: "file.txt", sizeBytes: 3 }] });
    expect(Buffer.from(raw, "base64url").toString()).toContain("In-Reply-To: <parent@example.test>");
    expect(await adapter.sendDraft(gmail, token, d)).toEqual({ messageId: "sent" });
    expect(JSON.parse(String(fetchImpl.mock.calls.at(-1)![1].body))).toEqual({ id: "d", message: { raw, threadId: "thread" } });
    for (const change of [{ threadId: "other" }, { bodyHtml: "other" }, { rawMime: Buffer.from("other") },
      { bcc: [] }, { headers: [] }, { attachments: [{ ...d.attachments[0]!, filename: "other.txt" }] }]) {
      expect(snapshotHash(gmail, "d", { ...d, ...change })).not.toBe(d.contentHash);
    }
  });

  it.each(["To: extra@example.test", "Sender: other@example.test", "Resent-Bcc: extra@example.test",
    "Bcc: Group: hidden@example.test;", "Bcc: valid@example.test, broken", "X-Test: bad\0value"])("rejects ambiguous %s", async (line) => {
    const raw = Buffer.from("From: owner@example.test\r\nTo: to@example.test\r\n" + line + "\r\n\r\ntext").toString("base64url");
    const a = new GmailAdapter({ fetchImpl: async () => Response.json({ id: "d", message: { raw } }) });
    await expect(a.getDraft(gmail, token, "d")).rejects.toMatchObject({ code: "invalid_draft" });
  });
});

const recipient = (address: string) => ({ emailAddress: { address } });
const item = {
  id: "d", changeKey: "v1", isDraft: true, conversationId: "thread", subject: "hello",
  from: recipient(graph.address), sender: recipient(graph.address), replyTo: [], internetMessageHeaders: [],
  toRecipients: [recipient("to@example.test")], ccRecipients: [recipient("cc@example.test")],
  bccRecipients: [recipient("bcc@example.test")], body: { contentType: "html", content: "<b>content</b>" },
  hasAttachments: true, attachments: [{ "@odata.type": "#microsoft.graph.fileAttachment", id: "f",
    name: "file.txt", isInline: false, size: 90, contentType: "text/plain", contentBytes: "YWJj" }],
};

describe("Graph submissions", () => {
  it.each(["createReply", "createForward", "messages"])("creates %s, verifies, then checks the version immediately before POST", async (action) => {
    const fetchImpl = vi.fn(async (url: string, _init: RequestInit) =>
      url.endsWith("/send") ? new Response(null, { status: 202 }) : Response.json(item));
    const a = new M365Adapter({ fetchImpl });
    await a.createDraft(graph, token, { ...input, replyToMessageId: action === "createReply" ? "a:m" : undefined,
      forwardMessageId: action === "createForward" ? "a:m" : undefined });
    expect(fetchImpl.mock.calls[0]![0]).toMatch(new RegExp("/" + action + "$"));
    const snapshot = await a.getDraft(graph, token, "d");
    await a.sendDraft(graph, token, snapshot);
    expect(fetchImpl.mock.calls.at(-2)![0]).toMatch(/\?\$select=id,isDraft,changeKey$/);
    expect(fetchImpl.mock.calls.at(-1)![1].method).toBe("POST");
  });

  it.each(["version", "timeout", "server", "denied"])("never retries after %s", async (fault) => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "POST") {
        if (fault === "timeout") throw new Error("private");
        return new Response(null, { status: fault === "denied" ? 401 : 503 });
      }
      return Response.json(url.includes("expand") || fault !== "version" ? item : { ...item, changeKey: "v2" });
    });
    const a = new M365Adapter({ fetchImpl });
    const d = await a.getDraft(graph, token, "d");
    await expect(a.sendDraft(graph, token, d)).rejects.toMatchObject({
      code: fault === "version" ? "draft_changed" : fault === "denied" ? "auth_expired" : "send_unknown",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(fault === "version" ? 2 : 3);
  });

  it.each([{ from: recipient("other@example.test") }, { sender: recipient("other@example.test") },
    { isDraft: false }, { bccRecipients: undefined }, { "attachments@odata.nextLink": "more" },
    { attachments: [] }, { attachments: [...item.attachments, ...item.attachments] },
    { hasAttachments: false }, { "@odata.nextLink": "more" }, { internetMessageHeaders: [{ name: "Bcc", value: "extra@example.test" }] },
  ])("rejects incomplete or inconsistent drafts", async (diff) => {
    const a = new M365Adapter({ fetchImpl: async () => Response.json({ ...item, ...diff }) });
    await expect(a.getDraft(graph, token, "d")).rejects.toThrow();
  });
});

it("forwards the same Gmail mailbox's plain body and escapes it in HTML", async () => {
  let raw = "";
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/drafts")) {
      raw = JSON.parse(String(init.body)).message.raw;
      return Response.json({ id: "d" });
    }
    if (url.endsWith("/messages/m?format=full")) return Response.json({
      id: "m", internalDate: "1767225600000", payload: {
        mimeType: "text/plain", headers: [{ name: "From", value: "original@example.test" }],
        body: { data: Buffer.from("<source>").toString("base64url"), size: 8 },
      },
    });
    return Response.json({ id: "d", message: { raw } });
  });
  const a = new GmailAdapter({ fetchImpl });
  await expect(a.createDraft(gmail, token, { ...input, forwardMessageId: "foreign:m" })).rejects.toThrow();
  expect(fetchImpl).not.toHaveBeenCalled();
  await a.createDraft(gmail, token, { ...input, forwardMessageId: "a:m" });
  const draft = await a.getDraft(gmail, token, "d");
  expect(draft.bodyText).toContain("<source>");
  expect(draft.bodyHtml).toContain("&lt;source&gt;");
});
