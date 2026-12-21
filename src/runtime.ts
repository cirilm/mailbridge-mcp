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
  telegramFetch?: ApiClientOptions["fetch"];
}

/** One pool for credentials, write transactions, private bindings and Telegram delivery state. */
export function createRuntimeApp({ pool, telegramFetch, ocr, ...rest }: RuntimeDeps): MailbridgeApp {
  const deps = { ...rest, tools: { attachments: { ocr: rest.config.OCR_ENABLED === "true" ? ocr : undefined } } };
  const store = new Store(pool, deps.config.IMAP_ENABLED === "true", quotaSettings(deps.config)?.tool);
  const settings = telegramSettings(deps.config);
  if (!settings) return createMailbridgeApp({ ...deps, store });

  // Resolve the cycle before the server can listen. Forward the complete observed callback unchanged.
  let sink: ApprovalDecisionSink;
  const api = new Api(settings.token, { fetch: telegramFetch, sensitiveLogs: false, timeoutSeconds: 10 });
  const telegram = createTelegramApproval({
    pool,
    transport: botApiTransport(api),
    webhookSecret: settings.webhookSecret,
    botUsername: settings.botUsername,
    log: deps.log,
    sink: { onDecision: (input) => sink.onDecision(input) },
  });
  const app = createMailbridgeApp({
    ...deps, store, approvalChannel: telegram.channel, telegramWebhook: telegram.webhook,
  });
  if (!app.decisionSink) throw new Error("Telegram approval service unavailable");
  sink = app.decisionSink;
  return app;
}
