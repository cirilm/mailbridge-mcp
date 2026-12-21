import { createHash } from "node:crypto";
import { AdapterError, toAdapterError } from "./errors.js";
import { joinMessageId, splitMessageId } from "./index.js";
import type { Change, ChangeResult, Folder, OrganizationAdapter } from "./organization.js";
import { REQUEST_DEADLINE_MS, requestJson, type FetchFn } from "./read.js";
import type { Account, AdapterCredentials, Provider } from "./types.js";

export function requireSafe(value: unknown): asserts value {
  if (!value) throw new AdapterError("policy_blocked");
}

export function writable(a: Account) {
  return a.organizeEnabled === true && Array.isArray(a.grantedCapabilities) && a.grantedCapabilities.includes("organize");
}

export function safeName(name: string) {
  return !!name && name.trim() === name && Buffer.byteLength(name) <= 512 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name) &&
    name.normalize("NFKC").split(/[/.\\]/).every(part => {
      const key = part.toLowerCase().replace(/[\s_-]/g, "");
      return key && !/^(?:trash(?:bin|mail|can)?|bin|recyclebin|deleted?(?:items|mail|messages)?|junk(?:mail|email|messages)?|spam(?:mail|email|messages)?|drafts?|sent|sentitems|sentmail|sentmessages|outbox|all|allmail|chats?|recoverableitems.*)$/.test(key);
    });
}

// Look up by recomputing against fresh provider metadata. A handle alone grants nothing.
export function handle(a: Account, id: string, scope?: string) {
  return "f1." + createHash("sha256").update(JSON.stringify([
    a.provider, a.userId, a.accountId, a.address, scope, id,
  ])).digest("base64url");
}

export interface Operation {
  account: Account;
  creds: AdapterCredentials;
  signal: AbortSignal;
  dispatch(): void;
  refused(): void;
}

export interface Mutation extends Operation {
  change: Change;
  id: string;
}

export abstract class Organizer implements OrganizationAdapter {
  constructor(private provider: Provider, private deadlineMs = REQUEST_DEADLINE_MS) {}

  protected abstract folders(op: Operation): Promise<Folder[]>;
  protected abstract mutate(op: Mutation): Promise<string>;

  private operation(account: Account, creds: AdapterCredentials, dispatch: () => void, refused: () => void, caller?: AbortSignal): Operation {
    requireSafe(account.provider === this.provider && account.userId && account.accountId && account.address &&
      account.mailboxType === "own" && account.status === "ok");
    const timeout = AbortSignal.timeout(Math.min(this.deadlineMs, REQUEST_DEADLINE_MS));
    const signal = caller ? AbortSignal.any([timeout, caller]) : timeout;
    signal.throwIfAborted();
    return { account, creds, signal, refused, dispatch: () => {
      requireSafe(!signal.aborted && writable(account) && account.status === "ok" && account.mailboxType === "own");
      dispatch();
    } };
  }

  async listFolders(a: Account, c: AdapterCredentials, signal?: AbortSignal) {
    try {
      return await this.folders(this.operation(a, c, () => requireSafe(false), () => {}, signal));
    } catch (e) { throw toAdapterError(e); }
  }

  async organize(a: Account, c: AdapterCredentials, input: Change, signal?: AbortSignal): Promise<ChangeResult> {
    let dispatched = false;
    let refused = false;
    try {
      const op = this.operation(a, c, () => {
        requireSafe(!dispatched);
        dispatched = true;
      }, () => { refused = true; }, signal);
      requireSafe(writable(a));
      const change = structuredClone(input);
      const { accountId, providerId: id } = splitMessageId(change.messageId);
      requireSafe(accountId === a.accountId);
      const rebound = await this.mutate({ ...op, id, change });
      requireSafe(dispatched && !refused && rebound && !op.signal.aborted);
      return { outcome: "ok", messageId: joinMessageId(accountId, rebound) };
    } catch {
      return { outcome: dispatched && !refused ? "unknown" : "rejected" };
    }
  }
}

export interface HttpOptions { fetchImpl?: FetchFn; deadlineMs?: number }

export function http(op: Operation, options: HttpOptions) {
  const token = op.creds.accessToken;
  if (!token || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new AdapterError("auth_expired");
  return (url: string, body?: object) => requestJson(url, token, {
    signal: op.signal,
    fetchImpl: async (target, init) => {
      op.signal.throwIfAborted();
      if (body) op.dispatch();
      const response = await (options.fetchImpl ?? fetch)(target, init);
      // A definitive provider refusal proves no change was made. Timeouts,
      // redirects, server errors and unreadable success replies remain uncertain.
      if (body && [400, 401, 403, 404, 412, 413, 422, 429].includes(response.status)) op.refused();
      if (body && response.ok && response.status !== 200 && response.status !== 201) {
        void response.body?.cancel().catch(() => undefined);
        throw new AdapterError("provider_error");
      }
      return response;
    },
  }, body && { body: JSON.stringify(body) });
}
