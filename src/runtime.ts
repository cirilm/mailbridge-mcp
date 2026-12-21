import { OrganizationStore } from "./db/mail-access.js";
import { NotificationStore } from "./db/notifications.js";
import { GRAPH_WEBHOOK_PATH, storedTenant, type ServiceOptions } from "./notifications/index.js";
import { organizationAdapterFor } from "./adapters/default-organize.js";
import { GmailOrganizationAdapter } from "./adapters/gmail-organize.js";
import { M365OrganizationAdapter } from "./adapters/m365-organize.js";
import { ImapOrganizationAdapter } from "./adapters/imap-organize.js";
import type { OcrService } from "./attachments/ocr.js";
import { Api, type ApiClientOptions } from "grammy";
import type pg from "pg";
import { createMailbridgeApp, type AppDeps, type MailbridgeApp } from "./app.js";
import { telegramSettings, type Config } from "./config.js";
import { quotaSettings } from "./db/quotas.js";
import { Store } from "./db/store.js";
import { botApiTransport, createTelegramApproval, type ApprovalDecisionSink } from "./telegram/index.js";

interface RuntimeDeps extends Pick<AppDeps, "redis" | "masterKey" | "log" | "fetchImpl" | "imapTransport"> {
  config: Config;
  pool: pg.Pool;
  ocr?: OcrService;
  googleJwks?: ServiceOptions["googleJwks"];
  telegramFetch?: ApiClientOptions["fetch"];
}

/** One pool for credentials, write transactions, private bindings and Telegram delivery state. */
export function createRuntimeApp({ pool, telegramFetch, googleJwks, ocr, ...rest }: RuntimeDeps): MailbridgeApp {
  const { config, fetchImpl, imapTransport } = rest;
  const imap = config.IMAP_ENABLED === "true";
  const limit = quotaSettings(config)?.tool;
  const store = new Store(pool, imap, limit);
  const settings = telegramSettings(config);
  const deps: AppDeps = { ...rest, store, tools: { attachments: { ocr: config.OCR_ENABLED === "true" ? ocr : undefined } } };
  const api = settings && new Api(settings.token, { fetch: telegramFetch, sensitiveLogs: false, timeoutSeconds: 10 });
  if (config.ORGANIZE_ENABLED === "true") {
    deps.organization = {
      store: new OrganizationStore(pool, { enabled: true, imap, limit }),
      adapter: provider => {
        if (provider === "imap" && imapTransport) return new ImapOrganizationAdapter(imapTransport);
        if (provider === "gmail" && fetchImpl) return new GmailOrganizationAdapter({ fetchImpl });
        if (provider === "m365" && fetchImpl) return new M365OrganizationAdapter({ fetchImpl });
        return organizationAdapterFor(provider);
      },
    };
  }
  if (config.NOTIFICATIONS_ENABLED === "true") {
    const google = config.GOOGLE_PUBSUB_ENABLED === "true";
    const microsoft = config.MICROSOFT_WEBHOOK_ENABLED === "true";
    deps.notifications = {
      repository: new NotificationStore(pool, { enabled: true, imap, limit, google, microsoft,
        batch: config.NOTIFICATION_BATCH, pollSeconds: config.NOTIFICATION_POLL_SECONDS }),
      fetchImpl, imap: imapTransport, googleJwks,
      google: google ? { topic: config.GOOGLE_PUBSUB_TOPIC!, subscription: config.GOOGLE_PUBSUB_SUBSCRIPTION!,
        audience: config.GOOGLE_PUBSUB_AUDIENCE!, serviceAccount: config.GOOGLE_PUBSUB_SERVICE_ACCOUNT! } : undefined,
      graph: microsoft ? { notificationBase: new URL(GRAPH_WEBHOOK_PATH, config.PUBLIC_URL).href,
        tenants: storedTenant(store, rest.masterKey) } : undefined,
      alert: api ? async ({ chat }, signal) => {
        if (signal.aborted) return "error";
        try {
          // grammY declares the older abort-controller shim but accepts the native signal.
          const sent = await api.sendMessage(chat, "New mail available.", {},
            signal as unknown as Parameters<typeof api.sendMessage>[3]);
          return sent.chat.type === "private" && String(sent.chat.id) === chat ? "ok" : "unknown";
        } catch { return "unknown"; }
      } : undefined,
      onEvent: event => { if (event.outcome === "error") rest.log.warn({ ...event }, "notification operation failed"); },
    };
  }
  if (!settings || !api) return createMailbridgeApp(deps);

  let sink: ApprovalDecisionSink | undefined;
  const readOnly = config.READ_ONLY_MODE === "true";
  const telegram = createTelegramApproval({
    pool,
    transport: botApiTransport(api),
    webhookSecret: settings.webhookSecret,
    botUsername: settings.botUsername,
    log: deps.log,
    readOnly,
    sink: { onDecision: async (input) => sink?.onDecision(input) },
  });
  const app = createMailbridgeApp({
    ...deps, store, approvalChannel: telegram.channel, telegramWebhook: telegram.webhook,
  });
  if (readOnly) return app;
  if (!app.decisionSink) throw new Error("Telegram approval service unavailable");
  sink = app.decisionSink;
  return app;
}
