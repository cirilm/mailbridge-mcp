import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { adapterFor } from "../adapters/index.js";
import type { Account, AdapterCredentials, MailAdapter, Provider } from "../adapters/types.js";
import { checkDraft, checkSend } from "../policy/sendPolicy.js";
import { registerReadTools } from "./read.js";

export interface ToolContext {
  userId: string;
  listAccounts(): Promise<Account[]>;
  getAccount(accountId: string): Promise<Account | null>;
  /** Decrypts stored credentials and returns a fresh access token (refreshing under a lock if needed). */
  credentialsFor(account: Account): Promise<AdapterCredentials>;
  audit(entry: { accountId?: string; tool: string; result: string; recipients?: string[] }): Promise<void>;
}

/** Injectable collaborators. Production uses the defaults; tests pass mocked adapters. */
export interface ToolDeps {
  adapterFor(provider: Provider): MailAdapter;
  /** Per-account deadline for read tools, in milliseconds. */
  deadlineMs?: number;
}

const addr = z.object({ name: z.string().optional(), email: z.string().email() });

const attachmentInput = z.union([
  z.object({ filename: z.string(), mime_type: z.string(), content_base64: z.string() }),
  z.object({ file_ref: z.string() }),
  z.object({ source_message_id: z.string(), attachment_id: z.string() }),
]);

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string) {
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: code, message }) }] };
}

async function resolveAccount(ctx: ToolContext, accountId?: string): Promise<Account | null> {
  if (accountId) return ctx.getAccount(accountId);
  const all = await ctx.listAccounts();
  return all.find((a) => a.isDefault) ?? null;
}

export function registerTools(server: McpServer, ctx: ToolContext, deps: ToolDeps = { adapterFor }): void {
  server.registerTool(
    "list_accounts",
    {
      title: "List mail accounts",
      description: "Mailboxes connected by the current user, with provider, send policy and status.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const accounts = await ctx.listAccounts();
      return json(
        accounts.map((a) => ({
          account_id: a.accountId,
          provider: a.provider,
          address: a.address,
          label: a.label,
          mailbox_type: a.mailboxType,
          send_policy: a.sendPolicy,
          is_default: a.isDefault,
          status: a.status,
        })),
      );
    },
  );

  registerReadTools(server, ctx, deps);

  server.registerTool(
    "get_attachment",
    {
      title: "Get attachment",
      description: "Attachment as extracted text (default), a short-lived link, or base64 for small files.",
      inputSchema: {
        message_id: z.string(),
        attachment_id: z.string(),
        mode: z.enum(["text", "link", "base64"]).default("text"),
        max_bytes: z.number().int().min(1).max(2_000_000).default(200_000),
      },
      annotations: { readOnlyHint: true },
    },
    async () => fail("not_implemented", "get_attachment arrives in P0 with the file store"),
  );

  server.registerTool(
    "create_draft",
    {
      title: "Create draft",
      description:
        "Create a draft in the user's mailbox (new, reply or forward). Drafts are never sent automatically; the user reviews them.",
      inputSchema: {
        account_id: z.string().optional(),
        to: z.array(addr).min(1),
        cc: z.array(addr).optional(),
        bcc: z.array(addr).optional(),
        subject: z.string(),
        body_text: z.string().optional(),
        body_html: z.string().optional(),
        attachments: z.array(attachmentInput).optional(),
        reply_to_message_id: z.string().optional(),
        forward_message_id: z.string().optional(),
      },
    },
    async (args) => {
      const account = await resolveAccount(ctx, args.account_id);
      if (!account) return fail("not_found", "No matching account");
      const input = {
        to: args.to,
        cc: args.cc,
        bcc: args.bcc,
        subject: args.subject,
        bodyText: args.body_text,
        bodyHtml: args.body_html,
        replyToMessageId: args.reply_to_message_id,
        forwardMessageId: args.forward_message_id,
      };
      const decision = checkDraft(input);
      if (!decision.allowed) return fail(decision.code, decision.reason);
      const draft = await adapterFor(account.provider).createDraft(account, await ctx.credentialsFor(account), input);
      await ctx.audit({ accountId: account.accountId, tool: "create_draft", result: "ok", recipients: args.to.map((a) => a.email) });
      return json({ draft_id: draft.draftId, account_id: account.accountId, send_policy: account.sendPolicy });
    },
  );

  server.registerTool(
    "send_draft",
    {
      title: "Send draft",
      description:
        "Request sending a draft. Only works on accounts with send_policy 'confirm', and only after the owner approves in Telegram.",
      inputSchema: { account_id: z.string(), draft_id: z.string() },
      annotations: { destructiveHint: true },
    },
    async (args) => {
      const account = await ctx.getAccount(args.account_id);
      if (!account) return fail("not_found", "Unknown account");
      const decision = checkSend(account);
      if (!decision.allowed) return fail(decision.code, decision.reason);
      return fail("not_implemented", "Telegram approval arrives in P1");
    },
  );
}
