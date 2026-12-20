/**
 * Link mode storage contract. Nothing here talks to a network, and nothing is enabled by default:
 * the integrator must inject a storage explicitly (see `createS3AttachmentStorage`), otherwise link
 * mode is refused before any attachment is fetched.
 *
 * Lifecycle requirement (integrator): objects are written once and never deleted by the server after
 * a successful link, apart from the best-effort cleanup when a request fails after the upload. The
 * bucket MUST expire everything under the key prefix (for example after one day), and MUST block all
 * public access: the presigned link is the only way in.
 */
import { createHash } from "node:crypto";

/** A presigned link is valid for at most this long. */
export const MAX_LINK_TTL_SECONDS = 900;
export const DEFAULT_LINK_TTL_SECONDS = 300;
export const DEFAULT_KEY_PREFIX = "attachments/";

export interface AttachmentStorage {
  /**
   * Stores `bytes` privately under `key` as an opaque download: content type `application/octet-stream`,
   * forced attachment disposition, no filename, no metadata. The key is chosen by the caller.
   */
  put(key: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** A GET link for `key` that expires after `expiresInSeconds` (1 to MAX_LINK_TTL_SECONDS) and forces a download. */
  presignGet(key: string, expiresInSeconds: number, signal?: AbortSignal): Promise<string>;
  /** Best-effort removal, used only when a request fails after the upload. Optional. */
  remove?(key: string, signal?: AbortSignal): Promise<void>;
}

/** Link mode configuration, injected explicitly through `ToolDeps.attachments.link`. */
export interface AttachmentLinkConfig {
  storage: AttachmentStorage;
  /** Link lifetime in seconds, 1 to 900. Default 300. */
  ttlSeconds?: number;
  /** Key prefix such as `attachments/`; letters, digits, `-`, `_` and `/`, ending in `/`. Default `attachments/`. */
  keyPrefix?: string;
}

export interface ResolvedLinkConfig {
  storage: AttachmentStorage;
  ttlSeconds: number;
  keyPrefix: string;
}

const PREFIX_PATTERN = /^(?:[A-Za-z0-9_-]{1,32}\/){1,4}$/;

/** Validates link configuration once, when tools are registered. Errors never include configured values. */
export function resolveLinkConfig(config: AttachmentLinkConfig): ResolvedLinkConfig {
  const ttl = config.ttlSeconds ?? DEFAULT_LINK_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_LINK_TTL_SECONDS) {
    throw new Error("Invalid attachment link configuration: ttlSeconds must be an integer from 1 to 900.");
  }
  const prefix = config.keyPrefix ?? DEFAULT_KEY_PREFIX;
  if (!PREFIX_PATTERN.test(prefix)) {
    throw new Error("Invalid attachment link configuration: keyPrefix must look like 'attachments/'.");
  }
  if (typeof config.storage?.put !== "function" || typeof config.storage.presignGet !== "function") {
    throw new Error("Invalid attachment link configuration: storage is incomplete.");
  }
  return { storage: config.storage, ttlSeconds: ttl, keyPrefix: prefix };
}

/** Pseudonymous, fixed-length scope component: lets lifecycle and access rules group objects without naming anyone. */
function scope(kind: "user" | "account", id: string): string {
  return createHash("sha256").update(`mailbridge-mcp:attachment:v1:${kind}:${id}`).digest("hex").slice(0, 32);
}

/**
 * `<prefix><user scope>/<account scope>/<random>`. The random part is 256 bits from the injected source;
 * the key contains no filename, no message or attachment id and no raw user or account id.
 */
export function attachmentObjectKey(prefix: string, userId: string, accountId: string, random: Uint8Array): string {
  if (random.length < 32) throw new Error("Not enough randomness for an attachment key.");
  return `${prefix}${scope("user", userId)}/${scope("account", accountId)}/${Buffer.from(random.subarray(0, 32)).toString("base64url")}`;
}
