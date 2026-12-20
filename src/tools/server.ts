import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { adapterFor } from "../adapters/index.js";
import { registerTools, type ToolContext, type ToolDeps } from "./index.js";

export interface MailbridgeServerInfo {
  name?: string;
  version?: string;
}

/**
 * Creates an MCP server with every MailBridge tool registered for one user's context.
 *
 * Nothing is connected or started here: the caller attaches a transport. Optional features are enabled
 * only through `deps` (for example `deps.attachments.link` for attachment download links); with the
 * defaults no storage client exists and no network access is configured.
 */
export function createMailbridgeServer(
  ctx: ToolContext,
  deps: ToolDeps = { adapterFor },
  info: MailbridgeServerInfo = {},
): McpServer {
  const server = new McpServer({ name: info.name ?? "mailbridge-mcp", version: info.version ?? "0.1.0" });
  registerTools(server, ctx, deps);
  return server;
}
