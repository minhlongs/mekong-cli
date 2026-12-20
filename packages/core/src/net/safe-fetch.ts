import { isBlockedHostname, isBlockedIp } from "./ip.js";

export type SafeFetchErrorCode =
  | "invalid_url"
  | "blocked_scheme"
  | "blocked_destination"
  | "cross_origin_credential_redirect"
  | "too_many_redirects"
  | "response_too_large"
  | "timeout";

export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode;

  constructor(code: SafeFetchErrorCode, message: string) {
    super(message);
    this.name = "SafeFetchError";
    this.code = code;
  }
}

export interface SafeFetchPolicy {
  maxRedirects?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowHttp?: boolean;
  allowedHosts?: readonly string[];
  credentialHeaders?: readonly string[];
  dnsResolver?: (hostname: string) => Promise<readonly string[]>;
  fetchImpl?: typeof fetch;
}

/**
 * Protocol headers that never carry credentials. Any header outside this allowlist
 * (for example Authorization, Cookie, X-API-Key) is treated as a credential and
 * refuses cross-origin redirects (fail-closed).
 */
export const NON_CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-length",
  "content-type",
  "last-event-id",
  "mcp-method",
  "mcp-name",
  "mcp-protocol-version",
  "mcp-session-id",
  "pragma",
  "user-agent",
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function assertSafeDestination(
  rawUrl: string,
  policy: SafeFetchPolicy = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SafeFetchError("invalid_url", `Invalid URL: ${rawUrl}`);
  }

  if (url.protocol !== "https:" && !(policy.allowHttp && url.protocol === "http:")) {
    throw new SafeFetchError("blocked_scheme", `Blocked URL scheme: ${url.protocol}`);
  }

  if (url.username || url.password) {
    throw new SafeFetchError("blocked_destination", "Credentials in URL userinfo are forbidden");
  }

  const hostLower = url.hostname.toLowerCase();
  const explicitlyAllowed = (policy.allowedHosts ?? []).some((h) => h.toLowerCase() === hostLower);
  if (!explicitlyAllowed) {
    const hostReason = isBlockedHostname(url.hostname);
    if (hostReason) {
      throw new SafeFetchError(
        "blocked_destination",
        `Blocked destination host "${url.hostname}" (${hostReason})`,
      );
    }
    if (policy.dnsResolver) {
      const ips = await policy.dnsResolver(url.hostname);
      if (ips.length === 0) {
        throw new SafeFetchError(
          "blocked_destination",
          `Destination "${url.hostname}" returned no DNS records`,
        );
      }
      for (const ip of ips) {
        if (isBlockedIp(ip)) {
          throw new SafeFetchError(
            "blocked_destination",
            `Destination "${url.hostname}" resolved to blocked IP ${ip}`,
          );
        }
      }
    }
  }

  return url;
}

function hasCredentialHeaders(headers: Headers, extra: readonly string[]): boolean {
  const extraSet = new Set(extra.map((h) => h.toLowerCase()));
  for (const [name] of headers.entries()) {
    const lower = name.toLowerCase();
    if (!NON_CREDENTIAL_HEADERS.has(lower) || extraSet.has(lower)) {
      return true;
    }
  }
  return false;
}

function limitStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
  onDone: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  let closed = false;

  const finish = () => {
    if (closed) return;
    closed = true;
    onDone();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal.aborted) {
        finish();
        await reader.cancel(signal.reason).catch(() => undefined);
        controller.error(signal.reason);
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        finish();
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        finish();
        const err = new SafeFetchError(
          "response_too_large",
          `Response exceeded maxResponseBytes (${maxBytes})`,
        );
        await reader.cancel(err).catch(() => undefined);
        controller.error(err);
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}

export async function safeFetch(
  input: string | URL,
  init: RequestInit = {},
  policy: SafeFetchPolicy = {},
): Promise<Response> {
  const maxRedirects = policy.maxRedirects ?? 3;
  const timeoutMs = policy.timeoutMs ?? 60_000;
  const maxResponseBytes = policy.maxResponseBytes ?? 10 * 1024 * 1024;
  const fetchFn = policy.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new SafeFetchError("timeout", `Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const clearTimer = () => clearTimeout(timer);

  try {
    let currentUrl = await assertSafeDestination(
      typeof input === "string" ? input : input.toString(),
      policy,
    );
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body;
    const headers = new Headers(init.headers);
    const carriesCreds = hasCredentialHeaders(headers, policy.credentialHeaders ?? []);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const response = await fetchFn(currentUrl.toString(), {
        ...init,
        method,
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        response.body?.cancel().catch(() => undefined);
        if (!location) {
          clearTimer();
          return response;
        }
        if (hop === maxRedirects) {
          throw new SafeFetchError("too_many_redirects", `Exceeded maxRedirects (${maxRedirects})`);
        }

        const nextUrl = await assertSafeDestination(
          new URL(location, currentUrl).toString(),
          policy,
        );

        if (carriesCreds && nextUrl.origin !== currentUrl.origin) {
          throw new SafeFetchError(
            "cross_origin_credential_redirect",
            `Refused cross-origin redirect from ${currentUrl.origin} to ${nextUrl.origin} while carrying credential headers`,
          );
        }

        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) && method === "POST")
        ) {
          method = "GET";
          body = undefined;
          headers.delete("content-length");
          headers.delete("content-type");
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!response.body) {
        clearTimer();
        return response;
      }

      const limited = limitStream(response.body, maxResponseBytes, controller.signal, clearTimer);
      return new Response(limited, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    throw new SafeFetchError("too_many_redirects", `Exceeded maxRedirects (${maxRedirects})`);
  } catch (error) {
    clearTimer();
    throw error;
  }
}
