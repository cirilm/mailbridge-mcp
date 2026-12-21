import { ocrConfigFromEnv, type OcrConfig } from "./attachments/ocr.js";
import { z } from "zod";
import { WEBHOOK_SECRET } from "./telegram/webhook.js";
import { MAX_LINK_TTL_SECONDS, DEFAULT_LINK_TTL_SECONDS } from "./attachments/storage.js";

/** A configuration problem. The message names settings only, never a configured value, so it is safe to print. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** An empty value (`NAME=` in an env file) counts as not set. */
const unsetIfEmpty = (value: unknown): unknown => (value === "" ? undefined : value);

import { quotaSettings } from "./db/quotas.js";
import { signupSettings } from "./signup.js";
import { authFields, federation } from "./auth.js";
const Env = z.object({
  ...authFields,
  READ_ONLY_MODE: z.enum(["true", "false"]).default("false"),
  RESTRICT_M365_MAILBOX_TENANTS: z.enum(["true", "false"]).default("false"),
  TRUSTED_PROXY_HOPS: z.enum(["0", "1"]).default("0"),
  ORGANIZE_ENABLED: z.enum(["true","false"]).default("false"),
  NOTIFICATIONS_ENABLED: z.enum(["true","false"]).default("false"),
  NOTIFICATION_POLL_SECONDS: z.coerce.number().int().min(30).max(86400).default(300),
  NOTIFICATION_BATCH: z.coerce.number().int().min(1).max(100).default(20),
  GOOGLE_PUBSUB_ENABLED: z.enum(["true","false"]).default("false"),
  GOOGLE_PUBSUB_TOPIC: z.string().optional(),
  GOOGLE_PUBSUB_SUBSCRIPTION: z.string().optional(),
  GOOGLE_PUBSUB_AUDIENCE: z.string().optional(),
  GOOGLE_PUBSUB_SERVICE_ACCOUNT: z.string().optional(),
  MICROSOFT_WEBHOOK_ENABLED: z.enum(["true","false"]).default("false"),
  IMAP_ENABLED: z.enum(["true", "false"]).default("false"),
  OCR_ENABLED: z.enum(["true", "false"]).default("false"),
  PUBLIC_URL: z.string().url(),
  PORT: z.coerce.number().int().default(8080),
  MASTER_KEY: z.string().min(1, "MASTER_KEY is required (32 bytes, base64)"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  /**
   * Attachment download links (`get_attachment` mode `link`) are off unless this is exactly `true`. The S3_*
   * settings below are not read at all while it is off, so values left over from an older compose file or env
   * file can never switch the feature on. Any other value than `true` or `false` stops the start.
   */
  ATTACHMENT_LINKS_ENABLED: z.preprocess(unsetIfEmpty, z.enum(["true", "false"]).default("false")),
  /** Link lifetime in seconds, 1 to 900. Default 300. */
  ATTACHMENT_LINK_TTL_SECONDS: z.preprocess(unsetIfEmpty, z.string().optional()),
  /** `https://` origin of the S3-compatible service. There is no default and no fallback to an AWS region endpoint. */
  S3_ENDPOINT: z.preprocess(unsetIfEmpty, z.string().optional()),
  S3_BUCKET: z.preprocess(unsetIfEmpty, z.string().optional()),
  S3_REGION: z.preprocess(unsetIfEmpty, z.string().optional()),
  S3_ACCESS_KEY: z.preprocess(unsetIfEmpty, z.string().optional()),
  S3_SECRET_KEY: z.preprocess(unsetIfEmpty, z.string().optional()),
  /** `true` for services that address buckets by path (for example many self-hosted S3 services). Default `false`. Checked only while links are enabled. */
  S3_FORCE_PATH_STYLE: z.preprocess(unsetIfEmpty, z.string().optional()),
  M365_CLIENT_ID: z.string().optional(),
  M365_CLIENT_SECRET: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  TELEGRAM_APPROVALS_ENABLED: z.preprocess(unsetIfEmpty, z.enum(["true", "false"]).default("false")),
  TELEGRAM_BOT_TOKEN: z.preprocess(unsetIfEmpty, z.string().optional()),
  TELEGRAM_WEBHOOK_SECRET: z.preprocess(unsetIfEmpty, z.string().optional()),
  TELEGRAM_BOT_USERNAME: z.preprocess(unsetIfEmpty, z.string().optional()),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
});

export type Config = z.infer<typeof Env> & { ocr?: OcrConfig };

/** Validated settings of the S3 link storage. Exists only when links were explicitly enabled. */
export interface S3LinkSettings {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  ttlSeconds: number;
}

export type AttachmentLinkEnv = Pick<
  Config,
  | "ATTACHMENT_LINKS_ENABLED"
  | "ATTACHMENT_LINK_TTL_SECONDS"
  | "S3_ENDPOINT"
  | "S3_BUCKET"
  | "S3_REGION"
  | "S3_ACCESS_KEY"
  | "S3_SECRET_KEY"
  | "S3_FORCE_PATH_STYLE"
>;

const REQUIRED_WHEN_ENABLED = ["S3_ENDPOINT", "S3_BUCKET", "S3_REGION", "S3_ACCESS_KEY", "S3_SECRET_KEY"] as const;

/** Cloudflare R2 is not an approved destination for attachment contents. */
function isR2Host(hostname: string): boolean {
  return hostname.includes("cloudflarestorage.com") || hostname === "r2.dev" || hostname.endsWith(".r2.dev");
}

/**
 * `undefined` unless `ATTACHMENT_LINKS_ENABLED` is `true`. When it is, every setting must be present and valid:
 * an `https://` origin without path, credentials, query or fragment (and not R2), bucket, region, access key,
 * secret key, and a lifetime of 1 to 900 seconds. Nothing is taken from the ambient environment, and errors
 * name the setting, never its value.
 */
export function attachmentLinkSettings(env: AttachmentLinkEnv): S3LinkSettings | undefined {
  if (env.ATTACHMENT_LINKS_ENABLED !== "true") return undefined;

  const missing = REQUIRED_WHEN_ENABLED.filter((name) => env[name] === undefined);
  if (missing.length > 0) {
    throw new ConfigError(`Attachment links are enabled but these settings are missing: ${missing.join(", ")}`);
  }

  let url: URL;
  try {
    url = new URL(env.S3_ENDPOINT ?? "");
  } catch {
    throw new ConfigError("S3_ENDPOINT must be an https:// origin");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname !== "/"
  ) {
    throw new ConfigError("S3_ENDPOINT must be an https:// origin without path, credentials, query or fragment");
  }
  if (isR2Host(url.hostname)) throw new ConfigError("S3_ENDPOINT must not be a Cloudflare R2 endpoint");

  const rawTtl = env.ATTACHMENT_LINK_TTL_SECONDS;
  const ttlSeconds = rawTtl === undefined ? DEFAULT_LINK_TTL_SECONDS : /^\d{1,4}$/.test(rawTtl) ? Number(rawTtl) : Number.NaN;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_LINK_TTL_SECONDS) {
    throw new ConfigError(`ATTACHMENT_LINK_TTL_SECONDS must be an integer from 1 to ${MAX_LINK_TTL_SECONDS}`);
  }

  const pathStyle = env.S3_FORCE_PATH_STYLE;
  if (pathStyle !== undefined && pathStyle !== "true" && pathStyle !== "false") {
    throw new ConfigError("S3_FORCE_PATH_STYLE must be true or false");
  }

  return {
    endpoint: url.origin,
    bucket: env.S3_BUCKET ?? "",
    region: env.S3_REGION ?? "",
    accessKeyId: env.S3_ACCESS_KEY ?? "",
    secretAccessKey: env.S3_SECRET_KEY ?? "",
    forcePathStyle: pathStyle === "true",
    ttlSeconds,
  };
}

/** A leftover bot credential must never enable sending. Validate the public HTTPS endpoint before listening. */
export function telegramSettings(env: Config) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_BOT_USERNAME: botUsername } = env;
  if (env.TELEGRAM_APPROVALS_ENABLED !== "true" && !token && !webhookSecret && !botUsername) return undefined;
  if (!token || !/^[1-9]\d{0,19}:[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new ConfigError("TELEGRAM_BOT_TOKEN is missing or invalid");
  }
  if (!webhookSecret || !WEBHOOK_SECRET.test(webhookSecret)) {
    throw new ConfigError("TELEGRAM_WEBHOOK_SECRET is missing or invalid");
  }
  if (botUsername !== undefined && !/^[A-Za-z0-9_]{1,64}$/.test(botUsername)) {
    throw new ConfigError("TELEGRAM_BOT_USERNAME must be the bot name without @");
  }
  if (env.TELEGRAM_APPROVALS_ENABLED !== "true") return undefined;
  if (!/^https:\/\/[^/?#@\s\\]+\/?$/i.test(env.PUBLIC_URL)) {
    throw new ConfigError("PUBLIC_URL must be an HTTPS origin for Telegram approvals");
  }
  return { token, webhookSecret, botUsername };
}

export function checkReadOnly(c: Partial<Config>) {
  if (c.READ_ONLY_MODE === "true" && [c.ORGANIZE_ENABLED, c.NOTIFICATIONS_ENABLED,
    c.GOOGLE_PUBSUB_ENABLED, c.MICROSOFT_WEBHOOK_ENABLED].includes("true")) {
    throw new ConfigError("READ_ONLY_MODE is incompatible with organization, notifications and push");
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
    throw new ConfigError(`Invalid configuration:\n${issues}`);
  }
  const c = parsed.data;
  checkReadOnly(c);
  const google = c.GOOGLE_PUBSUB_ENABLED === "true";
  const graph = c.MICROSOFT_WEBHOOK_ENABLED === "true";
  if (google || graph) {
    const origin = new URL(c.PUBLIC_URL);
    if (c.NOTIFICATIONS_ENABLED !== "true" || origin.protocol !== "https:" || origin.username || origin.password ||
        origin.search || origin.hash || origin.pathname !== "/") throw new ConfigError("Push requires polling and an HTTPS origin");
    if (graph && (!c.M365_CLIENT_ID?.trim() || !c.M365_CLIENT_SECRET?.trim())) throw new ConfigError("Missing Microsoft OAuth settings");
    if (google && (!c.GOOGLE_CLIENT_ID?.trim() || !c.GOOGLE_CLIENT_SECRET?.trim() ||
        !/^projects\/[a-z][a-z0-9-]+\/topics\/[a-zA-Z][\w.~-]+$/.test(c.GOOGLE_PUBSUB_TOPIC ?? "") ||
        !/^projects\/[a-z][a-z0-9-]+\/subscriptions\/[a-zA-Z][\w.~-]+$/.test(c.GOOGLE_PUBSUB_SUBSCRIPTION ?? "") ||
        !/^https:\/\/[^\s@?#]+$/.test(c.GOOGLE_PUBSUB_AUDIENCE ?? "") || !URL.canParse(c.GOOGLE_PUBSUB_AUDIENCE ?? "") ||
        !/^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/.test(c.GOOGLE_PUBSUB_SERVICE_ACCOUNT ?? "")))
      throw new ConfigError("Invalid Google Pub/Sub settings");
  }
  // Fail at start, not at the first attachment request.
  attachmentLinkSettings(parsed.data);
  telegramSettings(parsed.data);
  try { federation(parsed.data); signupSettings(parsed.data); quotaSettings(parsed.data); } catch { throw new ConfigError("Invalid federation configuration"); }
  if (parsed.data.OCR_ENABLED === "true") {
    let ocr;
    try {
      ocr = ocrConfigFromEnv(env);
    } catch {
      throw new ConfigError("Invalid OCR configuration");
    }
    if (!ocr?.tempDir) throw new ConfigError("OCR_TEMP_DIR is required");
    return { ...parsed.data, ocr };
  }
  return parsed.data;
}
