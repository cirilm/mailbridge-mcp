/** Wires onboarding, refresh and routes from configuration. `index.ts` calls this once. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { mailboxTenants } from "../auth.js";
import type { Config } from "../config.js";
import type { Store } from "../db/store.js";
import type { FetchFn } from "./http.js";
import { OAuthOnboarding, publicOrigin } from "./onboarding.js";
import { CredentialService } from "./refresh.js";
import { handleOAuthRequest } from "./routes.js";
import { OAuthSessions } from "./sessions.js";
import type { OAuthClient, OAuthProvider, RedisLike } from "./types.js";

export interface OAuthServiceDeps {
  config: Pick<
    Config,
    "PUBLIC_URL" | "M365_CLIENT_ID" | "M365_CLIENT_SECRET" | "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET"
  > & Partial<Pick<Config, "ORGANIZE_ENABLED" | "READ_ONLY_MODE" | "RESTRICT_M365_MAILBOX_TENANTS" | "MICROSOFT_TENANTS">>;
  store: Pick<
    Store,
    | "grantForToken" | "identities"
    | "connectOAuthAccount"
    | "getAccount"
    | "getEncryptedCredentials"
    | "replaceCredentials"
    | "markReauthRequired"
  >;
  reserveConnect?: (owner:string) => Promise<boolean>;
  auth: ReturnType<typeof import("../auth.js").authentication>;
  redis: RedisLike;
  masterKey: Buffer;
  log: { warn(fields: Record<string, unknown>, msg: string): void };
  fetchImpl?: FetchFn;
}

export function oauthClients(config: OAuthServiceDeps["config"]): Partial<Record<OAuthProvider, OAuthClient>> {
  const clients: Partial<Record<OAuthProvider, OAuthClient>> = {};
  if (config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET) {
    clients.gmail = { clientId: config.GOOGLE_CLIENT_ID, clientSecret: config.GOOGLE_CLIENT_SECRET };
  }
  if (config.M365_CLIENT_ID && config.M365_CLIENT_SECRET) {
    clients.m365 = { clientId: config.M365_CLIENT_ID, clientSecret: config.M365_CLIENT_SECRET };
  }
  return clients;
}

export interface OAuthService {
  /** True when the request was an OAuth route and has been answered. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  credentials: CredentialService;
}

export function createOAuthService(deps: OAuthServiceDeps): OAuthService {
  const clients = oauthClients(deps.config);
  const tenants = mailboxTenants(deps.config);
  const fetchOpt = deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl };
  const credentials = new CredentialService({
    store: deps.store,
    redis: deps.redis,
    masterKey: deps.masterKey,
    clients,
    ...fetchOpt,
  });

  let onboarding: OAuthOnboarding | undefined;
  try {
    onboarding = new OAuthOnboarding({
      mailboxTenants: tenants,
      readOnly: deps.config.READ_ONLY_MODE === "true",
      organizeEnabled: deps.config.ORGANIZE_ENABLED === "true",
      origin: publicOrigin(deps.config.PUBLIC_URL),
      clients,
      sessions: new OAuthSessions(deps.redis),
      store: deps.store,
      masterKey: deps.masterKey,
      ...fetchOpt,
    });
  } catch {
    // PUBLIC_URL cannot carry OAuth callbacks. The routes stay disabled; refresh of stored records still works.
    deps.log.warn({}, "oauth onboarding disabled: PUBLIC_URL must be an https origin without a path (http only on localhost)");
  }

  return {
    credentials,
    async handle(req, res) {
      if (onboarding === undefined) return false;
      return handleOAuthRequest({ onboarding, reserveConnect:deps.reserveConnect, ...deps.auth, log: deps.log }, req, res);
    },
  };
}
