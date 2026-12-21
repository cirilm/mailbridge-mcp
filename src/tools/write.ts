import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AdapterError, toAdapterError } from "../adapters/errors.js";
import { splitMessageId } from "../adapters/index.js";
import type { Account, AttachmentInput, DraftInput, DraftSnapshot } from "../adapters/types.js";
import { MAX_ATTACHMENT_BYTES } from "../attachments/limits.js";
import type { WriteStore } from "../db/writes.js";
import { envelope, fileMetadata, files, header, MAX_FILES, snapshotHash, valid, writable } from "../policy/draft.js";
import type { ApprovalChannel, ApprovalDecisionSink } from "../telegram/approval.js";
import type { ToolContext, ToolDeps } from "./index.js";
import { failureFrom, internalError, ok, ownedAccount, type ToolResult } from "./read.js";

const mailbox = z.strictObject({ name: z.string().optional(), email: z.string() });
const attachment = z.union([
  z.strictObject({ filename: z.string(), mime_type: z.string(), content_base64: z.string() }),
  z.strictObject({ file_ref: z.string() }),
  z.strictObject({ source_message_id: z.string(), attachment_id: z.string() }),
]);
const create = z.strictObject({
  account_id: z.string().optional(),
  to: z.array(mailbox), cc: z.array(mailbox).optional(), bcc: z.array(mailbox).optional(),
  subject: z.string(), body_text: z.string().optional(), body_html: z.string().optional(),
  attachments: z.array(attachment).optional(),
  reply_to_message_id: z.string().optional(), forward_message_id: z.string().optional(),
});
const send = z.strictObject({
  account_id: z.string(), draft_id: z.string(), idempotency_key: z.string().optional(),
});
export type Writes = Pick<WriteStore, keyof WriteStore>;

async function account(ctx: ToolContext, id?: string): Promise<Account> {
  const found = id === undefined ? (await ctx.listAccounts()).find((a) => a.userId === ctx.userId && a.isDefault)
    : await ownedAccount(ctx, id);
  if (!found) throw new AdapterError("not_found");
  return found;
}

function draftInput(a: Account, args: z.infer<typeof create>): DraftInput {
  valid(args.reply_to_message_id === undefined || args.forward_message_id === undefined);
  const parent = args.reply_to_message_id ?? args.forward_message_id;
  if (parent !== undefined && splitMessageId(parent).accountId !== a.accountId) throw new AdapterError("not_found");
  valid((args.attachments?.length ?? 0) <= MAX_FILES);
  const attachments = args.attachments?.map((f): AttachmentInput => {
    if ("file_ref" in f) throw new AdapterError("unsupported_content");
    if ("source_message_id" in f) {
      splitMessageId(f.source_message_id);
      valid(/^[A-Za-z0-9_.=~+-]{1,2048}$/.test(f.attachment_id));
      return { kind: "source", sourceMessageId: f.source_message_id, attachmentId: f.attachment_id };
    }
    return { kind: "inline", filename: f.filename, mimeType: f.mime_type, contentBase64: f.content_base64 };
  });
  const draft = {
    to: args.to, cc: args.cc, bcc: args.bcc, subject: args.subject, attachments,
    bodyText: args.body_text, bodyHtml: args.body_html,
    replyToMessageId: args.reply_to_message_id, forwardMessageId: args.forward_message_id,
  };
  envelope(draft);
  files({ ...draft, attachments: attachments?.filter((f) => f.kind === "inline") });
  return draft;
}

async function resolveSources(ctx: ToolContext, deps: ToolDeps, draft: DraftInput) {
  const attachments: AttachmentInput[] = [];
  let remaining = MAX_ATTACHMENT_BYTES;
  const signal = AbortSignal.timeout(30_000);
  for (const f of draft.attachments ?? []) {
    if (f.kind === "inline") {
      remaining -= Buffer.byteLength(f.contentBase64, "base64");
      if (remaining < 0) throw new AdapterError("too_large");
      attachments.push(f);
      continue;
    }
    if (f.kind !== "source") throw new AdapterError("unsupported_content");
    if (!remaining) throw new AdapterError("too_large");
    const { accountId, providerId } = splitMessageId(f.sourceMessageId);
    const source = await account(ctx, accountId);
    if (source.status !== "ok") throw new AdapterError("auth_expired");
    await ctx.audit({ accountId, tool: "draft_attachment", result: "requested" });
    const creds = await ctx.credentialsFor(source);
    signal.throwIfAborted();
    // Includes Gmail's message-scoped mb1 lookup and fresh attachment ID resolution.
    const { meta, bytes } = await deps.adapterFor(source.provider)
      .getAttachment(source, creds, providerId, f.attachmentId, { signal, maxBytes: remaining });
    valid(meta.attachmentId === f.attachmentId && Buffer.isBuffer(bytes) && meta.sizeBytes === bytes.length);
    fileMetadata(meta.filename, meta.mimeType);
    if (bytes.length > remaining) throw new AdapterError("too_large");
    remaining -= bytes.length;
    attachments.push({ kind: "inline", filename: meta.filename, mimeType: meta.mimeType, contentBase64: bytes.toString("base64") });
  }
  return { ...draft, attachments };
}

async function guarded(ctx: ToolContext, deps: ToolDeps, id: string | undefined, tool: "create_draft" | "send_draft",
  run: (a: Account, store: Writes) => Promise<ToolResult>): Promise<ToolResult> {
  let a: Account | undefined;
  try {
    a = await account(ctx, id);
    writable(a, tool === "create_draft" ? "draft" : "send");
    if (!deps.writes) throw new AdapterError("policy_blocked");
    return await run(a, deps.writes);
  } catch (e) {
    const err = toAdapterError(e);
    try {
      await ctx.audit({ accountId: a?.accountId, tool, result: "error:" + err.code });
    } catch {
      return internalError();
    }
    return failureFrom(new AdapterError(err.code));
  }
}

async function fresh(ctx: ToolContext, a: Account, send: boolean) {
  const creds = await ctx.credentialsFor(a);
  const current = await account(ctx, a.accountId);
  valid(current.provider === a.provider && current.address === a.address);
  writable(current, send ? "send" : "draft");
  return { current, creds };
}

export function registerWriteTools(server: McpServer, ctx: ToolContext, deps: ToolDeps) {
  server.registerTool("create_draft", {
    title: "Create draft", inputSchema: create, annotations: { destructiveHint: false, idempotentHint: false },
    description: "Save a mailbox draft for review. Replies and forwards use this account. No message is sent.",
  }, (args) => guarded(ctx, deps, args.account_id, "create_draft", async (a, store) => {
    const draft = draftInput(a, args);
    await store.begin(a, draft);
    const input = await resolveSources(ctx, deps, draft);
    const { current, creds } = await fresh(ctx, a, false);
    const checked = await store.prepare(current, input);
    const result = await deps.adapterFor(a.provider).createDraft(checked, creds, input);
    valid(result.accountId === a.accountId && result.draftId);
    header(result.draftId, 512);
    await ctx.audit({ accountId: a.accountId, tool: "create_draft", result: "ok" });
    return ok({ draft_id: result.draftId, account_id: a.accountId, send_policy: checked.sendPolicy });
  }));

  server.registerTool("send_draft", {
    title: "Request draft approval", inputSchema: send, annotations: { destructiveHint: true },
    description: "Request private owner approval for one draft on a confirm account. Returns pending only.",
  }, (args) => guarded(ctx, deps, args.account_id, "send_draft", async (a, store) => {
    const channel = deps.approvalChannel;
    if (!channel) throw new AdapterError("policy_blocked");
    valid(args.draft_id.length > 0);
    header(args.draft_id, 512);
    if (args.idempotency_key !== undefined) valid(/^[!-~]{1,256}$/.test(args.idempotency_key));
    await store.begin(a);
    const { current, creds } = await fresh(ctx, a, true);
    const d = await deps.adapterFor(a.provider).getDraft(current, creds, args.draft_id, AbortSignal.timeout(30_000));
    snapshotHash(current, args.draft_id, d);
    const pending = await store.enqueue(current, d, args.idempotency_key);
    if (pending.created) {
      try {
        await channel.requestApproval({
          userId: ctx.userId, accountLabel: current.label, accountAddress: current.address,
          approvalId: pending.approvalId, draftId: args.draft_id, expiresAt: pending.expiresAt,
          recipients: [...d.to, ...d.cc].map((r) => r.email), bccCount: d.bcc.length,
          subject: d.subject, attachmentNames: d.attachments.map((f) => f.filename),
        });
      } catch {
        await store.finish(ctx.userId, pending.approvalId, "pending", "failed");
        throw new AdapterError("provider_error");
      }
    }
    return ok({ status: "pending", expires_at: pending.expiresAt });
  }));
}

export class ApprovalService implements ApprovalDecisionSink {
  constructor(private readonly store: Writes, private readonly channel: ApprovalChannel,
    private readonly adapterFor: ToolDeps["adapterFor"], private readonly context: (userId: string) => ToolContext) {}

  private async finalize(...args: Parameters<ApprovalChannel["finalize"]>) {
    try {
      await this.channel.finalize(...args);
    } catch {
      // The outcome is committed. Recovery can retry the Telegram update.
    }
  }

  async recover() {
    for (const row of await this.store.recover()) {
      await this.finalize(row.approval_id, row.outcome);
    }
  }

  async onDecision(input: Parameters<ApprovalDecisionSink["onDecision"]>[0]): Promise<void> {
    const intent = await this.store.decide(input);
    if (!intent) throw new Error("Approval decision not recorded");
    if (input.decision === "reject") {
      await this.finalize(input.approvalId, "rejected");
      return;
    }

    const ctx = this.context(intent.userId);
    let submit: () => Promise<{ messageId?: string }>;
    try {
      const a = await account(ctx, intent.accountId);
      writable(a, "send");
      const { current, creds } = await fresh(ctx, a, true);
      const adapter = this.adapterFor(current.provider);
      const d = await adapter.getDraft(current, creds, intent.draftId, AbortSignal.timeout(30_000));
      const hash = snapshotHash(current, intent.draftId, d);
      if (hash !== intent.contentHash) throw new AdapterError("draft_changed");
      const approved: DraftSnapshot = { ...d, contentHash: hash };
      const checked = await this.store.claim(intent, current, approved, input);
      submit = () => adapter.sendDraft(checked, creds, approved, AbortSignal.timeout(30_000));
    } catch {
      if (await this.store.finish(intent.userId, intent.approvalId, "approved", "failed")) {
        await this.finalize(intent.approvalId, "failed");
      }
      return;
    }

    // Once claimed, even an unexpected exception may mean the request reached
    // the provider. A failed result commit must leave 'sending' for recovery.
    let outcome: "sent" | "failed" | "unknown";
    let messageId: string | undefined;
    try {
      messageId = (await submit()).messageId;
      outcome = "sent";
    } catch (e) {
      outcome = e instanceof AdapterError && e.code !== "send_unknown" ? "failed" : "unknown";
    }
    if (await this.store.finish(intent.userId, intent.approvalId, "sending", outcome, messageId)) {
      await this.finalize(intent.approvalId, outcome === "sent" ? "sent" : "failed");
    }
  }
}
