import type { ApprovalChannel, ApprovalDecisionSink, TelegramBindingService } from "../src/telegram/approval.js";
import { createTelegramApproval, type TelegramApprovalDeps } from "../src/telegram/index.js";

declare const deps: TelegramApprovalDeps;
const approval = createTelegramApproval(deps);

// The factory yields exactly the frozen contracts the coordinator wires.
export const channel: ApprovalChannel = approval.channel;
export const binding: TelegramBindingService = approval.binding;

// The sink and the pool are injected; the module cannot be built without them.
// @ts-expect-error The decision sink is required.
createTelegramApproval({ ...deps, sink: undefined });
// @ts-expect-error The webhook secret is required.
createTelegramApproval({ ...deps, webhookSecret: undefined });

declare const sink: ApprovalDecisionSink;
export const wired: TelegramApprovalDeps["sink"] = sink;
