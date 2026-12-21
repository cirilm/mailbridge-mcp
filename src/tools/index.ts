import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWriteTools, type Writes } from "./write.js";
import type { ApprovalChannel } from "../telegram/approval.js";
import { adapterFor } from "../adapters/index.js";
import type { Account, AdapterCredentials, MailAdapter, Provider } from "../adapters/types.js";
import { registerAttachmentTools, type AttachmentToolOptions } from "./attachment.js";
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
  writes?: Writes;
  approvalChannel?: ApprovalChannel;
  adapterFor(provider: Provider): MailAdapter;
  /** Per-account deadline for read tools, in milliseconds. */
  deadlineMs?: number;
  /** Optional attachment settings. Everything in it, including link mode and its storage, is off unless injected. */
  attachments?: AttachmentToolOptions;
}

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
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

  registerAttachmentTools(server, ctx, deps);

  registerWriteTools(server, ctx, deps);
}
