/**
 * The HTTP application: `/healthz`, the stateless MCP endpoint and the OAuth routes, wired from injected
 * collaborators. Importing this module has no side effects; nothing listens, connects or reads the environment
 * until the caller does (`src/index.ts` for production, the integration tests with fakes).
 *
 * Attachment download links are off unless the validated configuration explicitly enables them
 * (`ATTACHMENT_LINKS_ENABLED=true`, see `attachmentLinkSettings`). The link storage is never injected from
 * outside except through `createStorage`, which is only called for validated, explicit settings, so no caller
 * can enable link mode by accident.
 *
 * Nothing is logged except fixed messages and counters: no error objects, URLs, tokens or mail content.
 */
import { registerNotifications, registerOrganization } from "./tools/mail.js";
import type { OrganizationStore } from "./db/mail-access.js";
import type { NotificationStore } from "./db/notifications.js";
import type { organizationAdapterFor } from "./adapters/default-organize.js";
import { createNotificationService, type ServiceOptions } from "./notifications/index.js";
import { routeHint } from "./notifications/routes.js";
import { quotaSettings } from "./db/quotas.js";
import { signupHandler } from "./signup.js";
import { clientIp } from "./client-ip.js";
import { readOnlyScopes, authentication, requiredScopes, scopes, type AuthEnv } from "./auth.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { adapterFor as defaultAdapterFor } from "./adapters/index.js";
import { GmailAdapter } from "./adapters/gmail.js";
import { AdapterError } from "./adapters/errors.js";
import { provision } from "./db/imap.js";
import { ImapAdapter, type ImapOptions } from "./adapters/imap.js";
import { M365Adapter } from "./adapters/m365.js";
import type { FetchFn } from "./adapters/read.js";
import type { MailAdapter, Provider } from "./adapters/types.js";
import { createS3AttachmentStorage } from "./attachments/s3.js";
import { resolveLinkConfig, type AttachmentLinkConfig, type AttachmentStorage } from "./attachments/storage.js";
import { checkReadOnly, attachmentLinkSettings, type Config, type S3LinkSettings } from "./config.js";
import type { ApprovalChannel, ApprovalDecisionSink, TelegramApproval } from "./telegram/index.js";
import { ApprovalService } from "./tools/write.js";
import type { Store } from "./db/store.js";
import { createOAuthService } from "./oauth/service.js";
import type { RedisLike } from "./oauth/types.js";
import type { ToolContext, ToolDeps } from "./tools/index.js";
import { createMailbridgeServer } from "./tools/server.js";
import type { AttachmentToolOptions } from "./tools/attachment.js";

/** The database operations the application uses. `Store` in production, a fake in tests. */
export type AppStore = Pick<
  Store,
  | "writes" | "quotaLimit" | "reserve" | "pruneQuotas"
  | "grantForToken" | "identities"
  | "listAccounts"
  | "getAccount"
  | "getEncryptedCredentials"
  | "replaceCredentials"
  | "markReauthRequired"
  | "connectOAuthAccount"
  | "audit"
>;

export interface AppLog {
  warn(fields: Record<string, unknown>, msg: string): void;
  error(fields: Record<string, unknown>, msg: string): void;
}

export type AppConfig = Pick<
  Config,
  | "PUBLIC_URL"
  | "M365_CLIENT_ID"
  | "M365_CLIENT_SECRET"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
  | "ATTACHMENT_LINKS_ENABLED"
  | "ATTACHMENT_LINK_TTL_SECONDS"
  | "S3_ENDPOINT"
  | "S3_BUCKET"
  | "S3_REGION"
  | "S3_ACCESS_KEY"
  | "S3_SECRET_KEY"
  | "S3_FORCE_PATH_STYLE"
> & AuthEnv & Partial<Pick<Config, "TRUSTED_PROXY_HOPS" | "IMAP_ENABLED" | "ORGANIZE_ENABLED" | "NOTIFICATIONS_ENABLED" | "GOOGLE_PUBSUB_ENABLED" | "MICROSOFT_WEBHOOK_ENABLED">>;

export interface AppDeps {
  organization?: { store: OrganizationStore; adapter: typeof organizationAdapterFor };
  notifications?: Omit<ServiceOptions, "credentials" | "repository"> & { repository: NotificationStore };
  approvalChannel?: ApprovalChannel;
  telegramWebhook?: TelegramApproval["webhook"];
  config: AppConfig;
  issuerFetch?: typeof fetch;
  store: AppStore;
  redis: RedisLike;
  masterKey: Buffer;
  log: AppLog;
  /** Network for the provider APIs (OAuth token endpoints, Gmail, Graph). Default: the global `fetch`. */
  fetchImpl?: FetchFn;
  /** Offline tests can substitute the transport while retaining database authorization. */
  imapTransport?: Omit<ImapOptions, "provision">;
  adapterFor?: ToolDeps["adapterFor"];
  /** Tool settings other than the link storage, which only the configuration can enable. */
  tools?: Omit<ToolDeps, "readOnly" | "adapterFor" | "attachments" | "writes" | "approvalChannel"> & { attachments?: Omit<AttachmentToolOptions, "link"> };
  /** Builds the link storage from validated, explicit settings. Default: the S3 storage factory. Tests inject a fake transport. */
  createStorage?: (settings: S3LinkSettings) => AttachmentStorage;
}

export interface MailbridgeApp {
  stopNotifications?(): Promise<void>;
  decisionSink?: ApprovalDecisionSink;
  /** Not listening yet: call `listen`. */
  server: Server;
  /** True when attachment download links were explicitly enabled. */
  attachmentLinks: boolean;
}

function defaultCreateStorage(settings: S3LinkSettings): AttachmentStorage {
  return createS3AttachmentStorage({
    bucket: settings.bucket,
    region: settings.region,
    endpoint: settings.endpoint,
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
    forcePathStyle: settings.forcePathStyle,
  });
}

/** The link configuration, or undefined while links are disabled. Throws a sanitized error for enabled but unusable settings. */
function linkConfigFor(deps: AppDeps): AttachmentLinkConfig | undefined {
  const settings = attachmentLinkSettings(deps.config);
  if (settings === undefined) return undefined;
  let storage: AttachmentStorage;
  try {
    storage = (deps.createStorage ?? defaultCreateStorage)(settings);
  } catch {
    throw new Error("Invalid attachment link configuration: S3_BUCKET, S3_REGION, S3_ACCESS_KEY or S3_SECRET_KEY is not valid");
  }
  const link: AttachmentLinkConfig = { storage, ttlSeconds: settings.ttlSeconds };
  // Tools are registered per request, so check now: a bad link configuration must stop the start, not a request.
  resolveLinkConfig(link);
  return link;
}

function adaptersOver(fetchImpl: FetchFn | undefined, enabled: boolean, transport?: AppDeps["imapTransport"]): ToolDeps["adapterFor"] {
  if (!enabled && fetchImpl === undefined) return defaultAdapterFor;
  const adapters: Record<Provider, MailAdapter> = {
    gmail: new GmailAdapter({ fetchImpl }),
    m365: new M365Adapter({ fetchImpl }),
    imap: new ImapAdapter(enabled ? { ...transport, provision } : {}),
  };
  return (provider) => adapters[provider];
}

const PUBLIC_READ_ONLY_LIMIT = 256 * 1024;
const TOO_LARGE = Symbol("MCP request too large");

async function readJson(req: IncomingMessage, publicReadOnly: boolean): Promise<unknown> {
  const limit = publicReadOnly ? PUBLIC_READ_ONLY_LIMIT : 10 * 1024 * 1024;
  if (publicReadOnly && Number(req.headers["content-length"]) > limit) return TOO_LARGE;
  const chunks: Buffer[] = [];
  let size = 0;
  // Leave the socket open long enough to send 413 even when the upload is still in progress.
  for await (const chunk of req.iterator({ destroyOnReturn: !publicReadOnly })) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      if (publicReadOnly) return TOO_LARGE;
      throw new Error("Request too large");
    }
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

/** Wires everything and returns an HTTP server that is not yet listening. Throws a sanitized error for invalid settings. */
export function createMailbridgeApp(deps: AppDeps): MailbridgeApp {
  checkReadOnly(deps.config);
  const readOnly = deps.config.READ_ONLY_MODE === "true";
  const publicReadOnly = readOnly && deps.config.AUTH_MODE === "public";
  const link = linkConfigFor(deps);
  const adapterFor = deps.adapterFor ?? adaptersOver(deps.fetchImpl, deps.config.IMAP_ENABLED === "true", deps.imapTransport);
  const toolDeps: ToolDeps = {
    ...deps.tools,
    readOnly,
    writes: deps.store.writes,
    approvalChannel: deps.approvalChannel,
    adapterFor,
    ...(link === undefined && deps.tools?.attachments === undefined
      ? {}
      : { attachments: { ...deps.tools?.attachments, ...(link === undefined ? {} : { link }) } }),
  };

  const auth = authentication(deps.config, deps.store, deps.issuerFetch);
  const caps = quotaSettings(deps.config);
  if (caps && (!deps.redis.incrementWindow || deps.store.quotaLimit !== caps.tool)) throw new Error("Quota enforcement unavailable");
  const signup = signupHandler(deps.config,deps.redis,deps.store.identities,deps.issuerFetch,
    caps?.signup ? () => deps.store.reserve("", "signup", caps.signup!) : undefined);
  const oauth = createOAuthService({
    auth,
    reserveConnect: caps && (owner => deps.store.reserve(owner,"connect",caps.tool)),
    config: deps.config,
    store: deps.store,
    redis: deps.redis,
    masterKey: deps.masterKey,
    log: deps.log,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  });

  const notifications = deps.config.NOTIFICATIONS_ENABLED === "true" && deps.notifications
    ? createNotificationService({
        ...deps.notifications, credentials: oauth.credentials,
        google: deps.config.GOOGLE_PUBSUB_ENABLED === "true" ? deps.notifications.google : undefined,
        graph: deps.config.MICROSOFT_WEBHOOK_ENABLED === "true" ? deps.notifications.graph : undefined,
      }) : undefined;

  function contextFor(userId: string): ToolContext {
    return {
      userId,
      reserveRead: caps && ((tool,units) => deps.store.reserve(userId,tool,caps.tool,units)),
      listAccounts: () => deps.store.listAccounts(userId),
      getAccount: (id) => deps.store.getAccount(userId, id),
      // Onboarded OAuth accounts get a refreshed access token (Redis lock + compare-and-swap);
      // access-token-only and IMAP records are returned as stored.
      credentialsFor: async (account) => {
        if (account.provider === "imap" && (deps.config.IMAP_ENABLED !== "true" || !provision(account))) {
          throw new AdapterError("not_implemented");
        }
        return oauth.credentials.credentialsFor(userId, account);
      },
      audit: (e) => deps.store.audit({ userId, ...e }),
    };
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    const grant = token && await auth.authenticate(token);
    if (!grant) return void res.writeHead(401, { "WWW-Authenticate": auth.challenge }).end();
    if (grant === "forbidden") return void res.writeHead(403).end();
    if (publicReadOnly && req.method === "GET") return void res.writeHead(405, { Allow: "POST" }).end();
    const body = req.method === "POST" ? await readJson(req, publicReadOnly) : undefined;
    if (body === TOO_LARGE) return void res.writeHead(413, { Connection: "close" }).end();
    if (Array.isArray(body)) return void res.writeHead(400).end();
    const required = requiredScopes(body);
    if (required.some(s => !scopes.includes(s) || !grant.scopes.includes(s))) {
      res.writeHead(403, { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="' + required.join(" ") + '"',
        "content-type":"application/json" }).end(JSON.stringify({ error:"insufficient_scope" }));
      return;
    }
    const { userId } = grant;
    const ctx = contextFor(userId);
    const server = createMailbridgeServer(ctx, toolDeps);
    if (deps.config.ORGANIZE_ENABLED === "true" && deps.organization) {
      registerOrganization(server, grant, ctx, deps.organization.store, deps.organization.adapter);
    }
    if (notifications && deps.notifications) {
      registerNotifications(server, grant, deps.notifications.repository, !!deps.notifications.alert);
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }); // stateless
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  const server = createServer((req,res) => {
    dispatch(req,res).catch(() => { if (!res.headersSent) res.writeHead(503).end(); });
  });
  async function dispatch(req:IncomingMessage,res:ServerResponse) {
    if (notifications && routeHint(req, res, notifications, deps.redis, caps?.ip ?? 120, deps.config.TRUSTED_PROXY_HOPS)) return;
    let url: URL;
    try {
      url = new URL(req.url ?? "/", deps.config.PUBLIC_URL);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (req.url === "/telegram/webhook" && deps.telegramWebhook) {
      deps.telegramWebhook(req, res).catch(() => {
        deps.log.warn({}, "telegram webhook failed");
        if (!res.headersSent) res.writeHead(500).end();
      });
      return;
    }
    if (caps && (url.pathname === "/mcp" || url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/signup/"))) {
      const ip = clientIp(req, deps.config.TRUSTED_PROXY_HOPS);
      if (!ip) return void res.writeHead(503).end();
      const count = await deps.redis.incrementWindow!("preauth:"+ip,60_000);
      if (!Number.isSafeInteger(count) || count < 1) return void res.writeHead(503).end();
      if (count > caps.ip) return void res.writeHead(429).end();
    }
    if (signup && url.pathname.startsWith("/signup/")) {
      signup(req,res).catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
      return;
    }
    if (auth.policy && ["/.well-known/oauth-protected-resource","/.well-known/oauth-protected-resource/mcp"].includes(url.pathname)) {
      res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({
        resource: auth.policy.resource, authorization_servers:[auth.policy.issuer], scopes_supported: readOnly ? readOnlyScopes : scopes.filter(s =>
          (s !== "organize" || deps.config.ORGANIZE_ENABLED === "true") &&
          (s !== "notify" || deps.config.NOTIFICATIONS_ENABLED === "true")),
        bearer_methods_supported:["header"],
      }));
      return;
    }
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }
    if (url.pathname === "/mcp") {
      handleMcp(req, res).catch(() => {
        deps.log.error({}, "mcp request failed");
        if (!res.headersSent) res.writeHead(500).end();
      });
      return;
    }
    if (url.pathname.startsWith("/oauth/")) {
      oauth
        .handle(req, res)
        .then((handled) => {
          if (!handled && !res.headersSent) res.writeHead(404).end();
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(500).end();
        });
      return;
    }
    res.writeHead(404).end();
  }

  let stopping: Promise<void> | undefined;
  const stopNotifications = notifications && (() => stopping ??= notifications.engine.stop());
  if (notifications) {
    server.once("listening", () => { if (!stopping) notifications.engine.start(); });
    server.once("close", () => { void stopNotifications!(); });
  }
  if (caps || notifications || deps.organization) server.once("listening", () => {
    const prune = () => deps.store.pruneQuotas().catch(() => deps.log.warn({},"quota cleanup failed"));
    void prune();
    const timer = setInterval(prune,3600_000).unref();
    server.once("close", () => clearInterval(timer));
  });
  if (readOnly || !deps.approvalChannel) return { server, stopNotifications, attachmentLinks: link !== undefined };
  const decisionSink = new ApprovalService(deps.store.writes, deps.approvalChannel, adapterFor, contextFor);
  let busy = false;
  const recover = async () => {
    if (busy) return;
    busy = true;
    try {
      await decisionSink.recover();
    } catch {
      deps.log.warn({}, "approval recovery failed");
    } finally {
      busy = false;
    }
  };
  server.once("listening", () => {
    void recover();
    const timer = setInterval(recover, 60_000).unref();
    server.once("close", () => clearInterval(timer));
  });
  return { server, stopNotifications, decisionSink, attachmentLinks: link !== undefined };
}
