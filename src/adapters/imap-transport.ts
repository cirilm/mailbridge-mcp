import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { connect } from "node:tls";
import { ImapFlow, type ImapFlowOptions } from "imapflow";
import SMTPConnection, { type SMTPConnectionOptions } from "nodemailer/lib/smtp-connection";
import { AdapterError } from "./errors.js";
import { REQUEST_DEADLINE_MS } from "./read.js";
import type { Account, AdapterCredentials } from "./types.js";

export const RAW_LIMIT = 4 * 1024 * 1024;
const HEADROOM = 128 * 1024;
const ACCOUNT_LIMIT = 4;
const HOST_LIMIT = 32;
const active = new Map<string, { total: number; accounts: Map<string, number> }>();
const blocked = new BlockList();
for (const range of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "168.63.129.16/32",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
]) {
  const [ip, bits] = range.split("/");
  blocked.addSubnet(ip!, Number(bits), ip!.includes(":") ? "ipv6" : "ipv4");
}

function publicIp(ip: string) {
  if (isIP(ip) === 4) return !blocked.check(ip, "ipv4");
  // Global unicast only. Excludes mapped, scoped, local and translation addresses.
  return isIP(ip) === 6 && /^[23][a-f0-9]{3}:/i.test(ip) && !ip.includes("%") && !blocked.check(ip, "ipv6");
}

function hostname(value: string) {
  if (typeof value !== "string" || value.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i.test(value) ||
      /\.(?:localhost|local|internal|home|lan|arpa|onion)$/i.test(value)) throw new AdapterError("provider_error");
  return value.toLowerCase();
}

/** Supplied only by a trusted account lookup, never by tool arguments or a credential blob alone. */
export interface ImapProvision {
  organize?: boolean;
  username: string;
  host: string;
  smtpHost?: string;
  draftsFolder?: string;
  appendSent?: boolean;
  sentFolder?: string;
}

export type ImapClient = Pick<ImapFlow, "connect" | "close" | "on" | "mailboxOpen" | "list" |
  "fetchOne" | "fetchAll" | "search" | "append" | "capabilities">;
type SmtpClient = Pick<SMTPConnection, "connect" | "login" | "send" | "on" | "close">;

export interface ImapOptions {
  provision?: (account: Account) => ImapProvision | undefined;
  resolve?: (host: string) => Promise<string[]>;
  imap?: (options: ImapFlowOptions) => ImapClient;
  smtp?: (options: SMTPConnectionOptions) => SmtpClient;
  deadlineMs?: number;
}

export function authorize(options: ImapOptions, a: Account, c: AdapterCredentials, write?: "draft" | "send" | "organize") {
  if (a.provider !== "imap" || !a.userId || !a.accountId) throw new AdapterError("provider_error");
  const p = options.provision?.(a);
  if (!p || a.mailboxType !== "own") throw new AdapterError("not_implemented");
  if (a.status !== "ok") throw new AdapterError(a.status === "reauth_required" ? "auth_expired" : "provider_error");
  if (write === "organize") {
    if (!p.organize || !a.organizeEnabled || !a.grantedCapabilities?.includes(write)) throw new AdapterError("insufficient_scope");
  } else if (write && (!a.grantedCapabilities?.includes("draft") || !a.grantedCapabilities.includes(write))) {
    throw new AdapterError("insufficient_scope");
  }
  if (write === "send" && a.sendPolicy !== "confirm") throw new AdapterError("policy_blocked");
  if (typeof c.username !== "string" || !c.username || c.username !== p.username || c.host !== p.host ||
      typeof c.imapPassword !== "string" || !c.imapPassword ||
      (c.port !== undefined && c.port !== 993) || (c.smtpPort !== undefined && c.smtpPort !== 465) ||
      /[\0\r\n]/.test(c.username + c.imapPassword) || c.username.length > 512 || c.imapPassword.length > 8192) {
    throw new AdapterError("provider_error");
  }
  if (write === "send" && (!p.smtpHost || c.smtpHost !== p.smtpHost)) throw new AdapterError("insufficient_scope");
  return {
    ...p, accountKey: JSON.stringify([a.userId, a.accountId]), host: hostname(p.host), smtpHost: p.smtpHost && hostname(p.smtpHost),
    auth: { user: c.username, pass: c.imapPassword },
  };
}

export type Connection = ReturnType<typeof authorize>;

export function safeError(e: unknown): AdapterError {
  if (e instanceof AdapterError) return e;
  const error = e as { code?: string; serverResponseCode?: string; authenticationFailed?: boolean } | undefined;
  if (error?.authenticationFailed || error?.code === "EAUTH") return new AdapterError("auth_expired");
  if (error?.code === "ETHROTTLE") return new AdapterError("rate_limited");
  if (error?.code === "NotFound" || error?.serverResponseCode === "NONEXISTENT") return new AdapterError("not_found");
  if (/^(?:EMAXLEN|LineTooLarge|LiteralTooLarge|ResponseTooLarge|BodyStructureTooLarge|TooManyTokens|TooManyResponses)$/.test(error?.code ?? "")) {
    return new AdapterError("too_large");
  }
  return new AdapterError("provider_error");
}

export function check(signal: AbortSignal) {
  if (signal.aborted) throw new AdapterError("provider_error");
}

async function resolveAll(host: string) {
  return (await lookup(host, { all: true })).map(({ address }) => address);
}

/** One operation owns its connection. Closing it cannot interrupt a different account. */
async function session<T>(options: ImapOptions, host: string, accountKey: string, signal: AbortSignal,
  work: (ip: string, local: AbortSignal, own: (client: ImapClient | SmtpClient) => void) => Promise<T>) {
  check(signal);
  const pool = active.get(host) ?? { total: 0, accounts: new Map<string, number>() };
  const count = pool.accounts.get(accountKey) ?? 0;
  if (count >= ACCOUNT_LIMIT || pool.total >= HOST_LIMIT) throw new AdapterError("rate_limited");
  pool.accounts.set(accountKey, count + 1);
  pool.total++;
  active.set(host, pool);
  let client: ImapClient | SmtpClient | undefined;
  const stopped = new AbortController();
  let fail!: (e: AdapterError) => void;
  const failed = new Promise<never>((_, reject) => {
    fail = e => { stopped.abort(); reject(e); };
  });
  const abort = () => fail(new AdapterError("provider_error"));
  signal.addEventListener("abort", abort, { once: true });
  try {
    const ips = await Promise.race([(options.resolve ?? resolveAll)(host), failed]);
    check(signal);
    if (!ips.length || ips.length > 64 || !ips.every(publicIp)) throw new AdapterError("provider_error");
    return await Promise.race([failed, work(ips[0]!, stopped.signal, (owned) => {
      client = owned;
      const emitter: Pick<NodeJS.EventEmitter, "on"> = owned;
      emitter.on("messageLimit", () => fail(new AdapterError("too_large")));
      emitter.on("error", (e: unknown) => fail(safeError(e)));
    })]);
  } finally {
    stopped.abort();
    signal.removeEventListener("abort", abort);
    const remaining = pool.accounts.get(accountKey)! - 1;
    if (remaining) pool.accounts.set(accountKey, remaining);
    else pool.accounts.delete(accountKey);
    if (--pool.total === 0) active.delete(host);
    try { client?.close(); } catch { /* Cleanup cannot change a submission outcome. */ }
  }
}

function settings(host: string, ip: string, port: number) {
  return {
    host: ip, port, secure: true, servername: host, logger: false as const,
    tls: { servername: host, rejectUnauthorized: true, minVersion: "TLSv1.2" as const },
    connectionTimeout: REQUEST_DEADLINE_MS, greetingTimeout: REQUEST_DEADLINE_MS, socketTimeout: REQUEST_DEADLINE_MS,
  };
}

export function imap<T>(options: ImapOptions, c: Connection, signal: AbortSignal,
  work: (client: ImapClient, signal: AbortSignal) => Promise<T>, maxBytes = RAW_LIMIT, reads: 1 | 2 = 1) {
  // A reply or forward reads both parent and stored draft. Keep each literal independently bounded.
  const sessionLimit = reads * maxBytes + RAW_LIMIT;
  return session(options, c.host, c.accountKey, signal, async (ip, signal, own) => {
    const config = settings(c.host, ip, 993);
    const client = (options.imap ?? ((o) => new ImapFlow(o)))({
      ...config, auth: c.auth, disableCompression: true, disableAutoIdle: true, disableBinary: true,
      maxLiteralSize: maxBytes + 1, maxResponseSize: maxBytes + HEADROOM,
      maxLineLength: HEADROOM, maxResponseTokens: 8192,
      // Cap the sum of untagged responses too (LIST, SEARCH, batched FETCH).
      transport: {
        connect(_opts, ready) {
          check(signal);
          const socket = connect({ ...config.tls, host: ip, port: 993 }, () => {
            ready();
            let received = 0;
            socket.prependListener("data", (chunk: Buffer) => {
              received += chunk.length;
              if (received > sessionLimit) socket.destroy(new AdapterError("too_large"));
            });
          });
          return socket;
        },
      },
    });
    own(client);
    await client.connect();
    check(signal);
    return work(client, signal);
  });
}

export async function submit(options: ImapOptions, c: Connection, signal: AbortSignal,
  from: string, to: string[], raw: Buffer) {
  let started = false;
  try {
    const host = c.smtpHost!;
    await session(options, host, c.accountKey, signal, async (ip, signal, own) => {
      const client = (options.smtp ?? ((o) => new SMTPConnection(o)))({
        ...settings(host, ip, 465), socketCloseTimeout: 0, maxResponseSize: HEADROOM, name: "mailbridge.invalid",
      });
      own(client);
      await new Promise<void>((resolve, reject) => client.connect(e => e ? reject(e) : resolve()));
      check(signal);
      await new Promise<void>((resolve, reject) => client.login(c.auth, (e, ok) =>
        e || !ok ? reject(e ?? new AdapterError("auth_expired")) : resolve()));
      check(signal);
      // SMTPConnection takes raw bytes directly. No MIME rebuild, pooling or retry.
      started = true;
      await new Promise<void>((resolve, reject) => client.send({ from, to, size: raw.length }, raw, (e, info) => {
        if (e && (e.code === "EENVELOPE" || (e.code === "EMESSAGE" && e.responseCode && e.responseCode >= 400))) {
          // Explicit refusal before DATA, or a negative final reply.
          started = false;
          reject(new AdapterError("provider_error"));
          return;
        }
        if (e || !Array.isArray(info?.rejected) || !Array.isArray(info?.accepted) ||
            info.rejected.length || info.accepted.length !== to.length ||
            !to.every(address => info.accepted.includes(address))) reject(new AdapterError("send_unknown"));
        else resolve();
      }));
    });
  } catch (e) {
    throw started ? new AdapterError("send_unknown") : safeError(e);
  }
}
