import type pg from "pg";
import type { AuthEnv } from "../auth.js";

function cap(value?: string) {
  if (!value || !/^[1-9]\d{0,6}$/.test(value)) throw new Error("Missing or invalid quota");
  return Number(value);
}

export function quotaSettings(env: AuthEnv) {
  if (env.AUTH_MODE !== "public" && env.QUOTA_PER_MINUTE === undefined && env.PREAUTH_PER_MINUTE === undefined &&
      env.SIGNUP_PER_MINUTE === undefined) return;
  return { tool:cap(env.QUOTA_PER_MINUTE), ip:cap(env.PREAUTH_PER_MINUTE),
    signup:env.SIGNUP_ENABLED === "true" || env.SIGNUP_PER_MINUTE !== undefined ? cap(env.SIGNUP_PER_MINUTE) : undefined };
}

export type ReadTool = "list_accounts" | "search_messages" | "get_message" | "get_attachment";
export type OrganizeTool = "move_message" | "archive_message" | "modify_labels";
export type NotificationTool = "enable_notifications" | "disable_notifications" | "list_notifications";
export type Operation = OrganizeTool | NotificationTool | "list_folders" | ReadTool | "create_draft" | "send_draft" | "connect" | "signup";

// A single conditional upsert also handles the first concurrent requests in a window.
export async function reserve(db: pg.Pool | pg.PoolClient, owner: string, tool: Operation, limit: number, units = 1) {
  if (!Number.isSafeInteger(units) || units < 1 || units > limit) return false;
  const result = await db.query(`INSERT INTO tool_quotas(owner_id,tool,window_start,used)
    VALUES ($1,$2,date_trunc('minute',clock_timestamp()),$3)
    ON CONFLICT(owner_id,tool,window_start) DO UPDATE SET used=tool_quotas.used+excluded.used
    WHERE tool_quotas.used+excluded.used <= $4`, [owner,tool,units,limit]);
  return result.rowCount === 1;
}
