/**
 * The inspector: what the billed client actually sent to Anthropic, minus
 * anything secret. Credentials never leave the Worker; the profile id is
 * shown partly masked as evidence of who was billed.
 */

export interface Inspector {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  highlight: string[];
}

/** What the page draws attention to: the billing evidence. */
export const HIGHLIGHT = ["anthropic-user-profile-id", "anthropic-beta", "billing_policy"];

const DROPPED = new Set(["authorization", "x-api-key", "cookie"]);

function mask(id: string): string {
  return id.length <= 13 ? "…" : `${id.slice(0, 9)}…${id.slice(-4)}`;
}

/** Headers without credentials (any case), the profile id masked. */
export function redactHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  // Headers iterates with lower-cased names.
  for (const [name, value] of h) {
    if (DROPPED.has(name)) continue;
    out[name] = name === "anthropic-user-profile-id" ? mask(value) : value;
  }
  return out;
}

function parseBody(body: BodyInit | null | undefined): unknown {
  if (typeof body !== "string") return null;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

/**
 * Wraps the fetch handed to the billed client and records the last
 * `POST /v1/messages` it sends (after the plugin has added billing).
 */
export function capturingFetch(inner: typeof fetch) {
  let last: Inspector | undefined;
  const wrapped = (async (target: string | URL | Request, init: RequestInit = {}) => {
    const req = target instanceof Request ? target : undefined;
    const url = req ? req.url : String(target);
    const method = (init.method ?? req?.method ?? "GET").toUpperCase();
    if (method === "POST" && new URL(url).pathname.endsWith("/v1/messages")) {
      last = {
        method,
        url,
        headers: redactHeaders(new Headers(init.headers ?? req?.headers)),
        body: parseBody(init.body),
        highlight: [...HIGHLIGHT],
      };
    }
    return inner(target, init);
  }) as typeof fetch;
  return { fetch: wrapped, last: () => last };
}
