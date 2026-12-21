/**
 * Bounded provider HTTP for the notification engine.
 *
 * Only exact Gmail and Microsoft Graph v1.0 endpoints are reachable, each with a fixed method. Redirects are an error,
 * never followed. The request and the reading of its body share one deadline and honour a caller signal. The body is
 * streamed and abandoned above `maxBytes`. Error bodies are never read and nothing is kept or logged.
 */
import { AdapterError, errorFromStatus } from "../adapters/errors.js";
import type { FetchFn } from "../adapters/read.js";
import { MAX_RESPONSE_BYTES, REQUEST_DEADLINE_MS } from "./limits.js";

export type { FetchFn };

export const GMAIL_ORIGIN = "https://gmail.googleapis.com";
export const GRAPH_ORIGIN = "https://graph.microsoft.com";
const GMAIL_PREFIX = "/gmail/v1/users/me/";
const ID = /^[A-Za-z0-9_=.-]{1,512}$/;
const TOKEN = /^[\x21-\x7e]{1,8192}$/;

/** A non-2xx provider answer. Only the status is kept. */
export class ProviderStatusError extends AdapterError {
  readonly status: number;
  constructor(status: number) {
    super(errorFromStatus(status).code);
    this.status = status;
  }
}

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type TargetKind = "gmail-profile" | "gmail-history" | "gmail-watch" | "gmail-stop" | "graph-delta" |
  "graph-subscriptions" | "graph-subscription" | "graph-reauthorize";
const METHODS: Readonly<Record<TargetKind, readonly Method[]>> = {
  "gmail-profile": ["GET"], "gmail-history": ["GET"], "gmail-watch": ["POST"], "gmail-stop": ["POST"],
  "graph-delta": ["GET"], "graph-subscriptions": ["POST"], "graph-subscription": ["GET", "PATCH", "DELETE"],
  "graph-reauthorize": ["POST"],
};

const bad = () => new AdapterError("provider_error");

/** `mailFolders('id')` becomes two segments. Everything is percent-decoded, a bad escape is refused. */
function segments(pathname: string): string[] {
  const out: string[] = [];
  for (const raw of pathname.split("/").slice(1)) {
    let segment: string;
    try { segment = decodeURIComponent(raw); } catch { throw bad(); }
    const keyed = /^([A-Za-z]+)\('([^'/()]*)'\)$/.exec(segment);
    if (keyed) out.push(keyed[1]!, keyed[2]!); else out.push(segment);
  }
  return out;
}

export function classify(input: string): { kind: TargetKind; url: URL; id?: string } {
  let url: URL;
  try { url = new URL(input); } catch { throw bad(); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
      /%2f|%5c|%00/i.test(url.pathname) || url.pathname.includes("//")) throw bad();
  if (url.origin === GMAIL_ORIGIN) {
    const kinds: Record<string, TargetKind> = { profile: "gmail-profile", history: "gmail-history", watch: "gmail-watch", stop: "gmail-stop" };
    const name = url.pathname.startsWith(GMAIL_PREFIX) ? url.pathname.slice(GMAIL_PREFIX.length) : "";
    const kind = Object.hasOwn(kinds, name) ? kinds[name] : undefined;
    if (!kind) throw bad();
    return { kind, url };
  }
  if (url.origin === GRAPH_ORIGIN) {
    const s = segments(url.pathname);
    if (s[0] !== "v1.0") throw bad();
    if (s.length === 6 && s[1] === "me" && s[2] === "mailFolders" && ID.test(s[3]!) && s[4] === "messages" && s[5] === "delta") {
      return { kind: "graph-delta", url };
    }
    if (s[1] === "subscriptions") {
      if (s.length === 2) return { kind: "graph-subscriptions", url };
      if (s.length === 3 && ID.test(s[2]!)) return { kind: "graph-subscription", url, id: s[2]! };
      if (s.length === 4 && ID.test(s[2]!) && s[3] === "reauthorize") return { kind: "graph-reauthorize", url, id: s[2]! };
    }
  }
  throw bad();
}

export interface ProviderRequest {
  method: Method;
  url: string;
  token: string;
  /** JSON body. Never logged. */
  body?: unknown;
  prefer?: string;
  signal?: AbortSignal;
  fetchImpl?: FetchFn;
  deadlineMs?: number;
  maxBytes?: number;
}
export interface ProviderResponse { status: number; json: unknown }

async function discard(res: Response) {
  try { await res.body?.cancel(); } catch { /* The body is not needed. */ }
}

export async function providerRequest(req: ProviderRequest): Promise<ProviderResponse> {
  const { fetchImpl = fetch, deadlineMs = REQUEST_DEADLINE_MS, maxBytes = MAX_RESPONSE_BYTES, signal } = req;
  const target = classify(req.url);
  if (!METHODS[target.kind].includes(req.method)) throw bad();
  if (typeof req.token !== "string" || !TOKEN.test(req.token)) throw new AdapterError("auth_expired");
  if (req.prefer !== undefined && !/^[\x21-\x7e ]{1,128}$/.test(req.prefer)) throw bad();
  if (signal?.aborted) throw bad();

  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stop: (e: AdapterError) => void = () => undefined;
  const stopped = new Promise<never>((_resolve, reject) => { stop = reject; });
  const halt = () => {
    controller.abort();
    void reader?.cancel().catch(() => undefined);
    stop(bad());
  };
  const timer = setTimeout(halt, deadlineMs);
  signal?.addEventListener("abort", halt, { once: true });

  const run = async (): Promise<ProviderResponse> => {
    const body = req.body === undefined ? undefined : JSON.stringify(req.body);
    const res = await fetchImpl(target.url.href, {
      method: req.method,
      headers: {
        Accept: "application/json", Authorization: `Bearer ${req.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(req.prefer === undefined ? {} : { Prefer: req.prefer }),
      },
      ...(body === undefined ? {} : { body }),
      redirect: "manual", cache: "no-store", signal: controller.signal,
    });
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      await discard(res);
      throw bad();
    }
    if (!res.ok) {
      await discard(res);
      throw new ProviderStatusError(res.status);
    }
    if (res.status === 204 || res.status === 205 || res.body === null) { await discard(res); return { status: res.status, json: undefined }; }
    if (Number(res.headers.get("content-length")) > maxBytes) {
      await discard(res);
      throw new AdapterError("too_large");
    }
    reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AdapterError("too_large");
      }
      chunks.push(value);
    }
    if (total === 0) return { status: res.status, json: undefined };
    return { status: res.status, json: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown };
  };

  try {
    return await Promise.race([run(), stopped]);
  } catch (e) {
    if (e instanceof AdapterError) throw e;
    throw bad();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", halt);
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
