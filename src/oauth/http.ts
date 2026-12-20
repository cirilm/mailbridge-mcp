/**
 * Outbound HTTP for OAuth: token endpoints and identity lookups.
 *
 * - Only fixed https provider hosts are reachable (see `assertProviderUrl`); nothing caller-supplied
 *   can change the host.
 * - Redirects are an error, never followed.
 * - The whole request, including reading the body, has a deadline and honours a caller signal.
 * - The body is streamed and abandoned once it passes `maxBytes`.
 * - Every failure is an `OAuthError("provider_error")`. Bodies, URLs and tokens are never kept in an error.
 */
import type { FetchFn } from "../adapters/read.js";
import { OAuthError } from "./types.js";

export type { FetchFn };

export const OAUTH_REQUEST_DEADLINE_MS = 10_000;
export const OAUTH_MAX_RESPONSE_BYTES = 64 * 1024;

/** Exact hosts OAuth may call. */
const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "login.microsoftonline.com",
  "graph.microsoft.com",
  "oauth2.googleapis.com",
  "accounts.google.com",
  "openidconnect.googleapis.com",
  "gmail.googleapis.com",
]);

export function assertProviderUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new OAuthError("provider_error");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.hash !== "" ||
    !ALLOWED_HOSTS.has(url.hostname) ||
    /%2f|%5c/i.test(url.pathname)
  ) {
    throw new OAuthError("provider_error");
  }
  return url;
}

export interface HttpOptions {
  fetchImpl?: FetchFn;
  /** Caller cancellation (client went away, overall deadline). An aborted signal makes no request. */
  signal?: AbortSignal;
  deadlineMs?: number;
  maxBytes?: number;
}

export interface JsonResponse {
  status: number;
  /** Parsed body, or undefined when a non-2xx body is not JSON. A 2xx body that is not JSON is an error. */
  json: unknown;
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // The body is not needed.
  }
}

async function send(method: "GET" | "POST", url: string, init: RequestInit, options: HttpOptions): Promise<JsonResponse> {
  const { fetchImpl = fetch, deadlineMs = OAUTH_REQUEST_DEADLINE_MS, maxBytes = OAUTH_MAX_RESPONSE_BYTES, signal } = options;
  if (signal?.aborted) throw new OAuthError("provider_error");
  const target = assertProviderUrl(url);

  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stop: (e: OAuthError) => void = () => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = reject;
  });
  const halt = (): void => {
    controller.abort();
    void reader?.cancel().catch(() => undefined);
    stop(new OAuthError("provider_error"));
  };
  const timer = setTimeout(halt, deadlineMs);
  signal?.addEventListener("abort", halt, { once: true });

  const request = (async (): Promise<JsonResponse> => {
    let res: Response;
    try {
      res = await fetchImpl(target.href, {
        ...init,
        method,
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal: controller.signal,
      });
    } catch {
      throw new OAuthError("provider_error");
    }
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      await discard(res);
      throw new OAuthError("provider_error");
    }
    if (Number(res.headers.get("content-length")) > maxBytes) {
      await discard(res);
      throw new OAuthError("provider_error");
    }
    if (res.body === null) {
      if (res.ok) throw new OAuthError("provider_error");
      return { status: res.status, json: undefined };
    }
    reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw new OAuthError("provider_error");
      }
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new OAuthError("provider_error");
      }
      chunks.push(chunk.value);
    }
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
    } catch {
      if (res.ok) throw new OAuthError("provider_error");
      json = undefined;
    }
    return { status: res.status, json };
  })();

  try {
    return await Promise.race([request, stopped]);
  } catch (err) {
    throw err instanceof OAuthError ? err : new OAuthError("provider_error");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", halt);
    // A racing loser must not become an unhandled rejection.
    request.catch(() => undefined);
  }
}

/** POST an `application/x-www-form-urlencoded` body (token endpoint). Non-2xx statuses are returned, not thrown. */
export function postForm(url: string, form: Readonly<Record<string, string>>, options: HttpOptions = {}): Promise<JsonResponse> {
  return send(
    "POST",
    url,
    {
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    },
    options,
  );
}

/** GET with a bearer token. Any non-2xx status is a `provider_error`. */
export async function getBearerJson(url: string, accessToken: string, options: HttpOptions = {}): Promise<unknown> {
  const res = await send("GET", url, { headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` } }, options);
  if (res.status < 200 || res.status >= 300) throw new OAuthError("provider_error");
  return res.json;
}
