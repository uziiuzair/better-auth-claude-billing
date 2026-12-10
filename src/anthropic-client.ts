/**
 * `better-auth-claude-billing/anthropic`: an `@anthropic-ai/sdk` client whose
 * requests are billed to a linked customer.
 *
 * Operator mode (default): every request gets a fresh operator token (it
 * expires), the billing beta and user-profile headers, and, on
 * `POST /v1/messages` and `/v1/messages/count_tokens`, `billing_policy`
 * (overwriting any the caller set).
 *
 * Customer mode (`as: "customer"`, token mode only): every request gets the
 * customer's own access token (refreshed when needed) as the bearer and
 * nothing else: no profile header, no billing beta, no `billing_policy`.
 * A `401 authentication_error` is the unlink signal.
 *
 * Both: only allowlisted endpoints; failed responses go through
 * `handleClaudeBillingError` and are then returned unchanged, so the SDK
 * raises its usual error.
 */
import Anthropic, { type ClientOptions, type Middleware } from "@anthropic-ai/sdk";
import { ANTHROPIC_VERSION, BILLING_BETA } from "./anthropic/http";
import { getOperatorToken, invalidateOperatorToken } from "./anthropic/operator";
import {
  BILLING_NOT_AUTHORIZED_GRACE_MS,
  BILLING_NOT_AUTHORIZED_REASON,
  BILLING_POLICY,
  type BillingContext,
  type ClaudeBillingAuthLike,
  handleClaudeBillingError,
  pluginContext,
} from "./billing/context";
import { ClaudeBillingError } from "./errors";
import { fireUnlinked } from "./routes/manage";
import { findLink, transitionUnlinked } from "./store";
import { dropAccessToken, getAccessToken } from "./token/refresh";

export type { BillingContext } from "./billing/context";

/**
 * The customer billed:
 * - `{ headers }`: the session's customer (organization mode: the active organization);
 * - `{ headers, referenceId }`: an organization the session names, checked with
 *   `authorizeCustomer` (user mode: only the session user's own id);
 * - `{ referenceId }`: named by trusted server code, no session checks.
 */
export type BilledCustomer = { headers: Headers; referenceId?: string } | { referenceId: string };

export interface BilledAnthropicOptions {
  /**
   * `"operator"` (default): operator token + billing headers.
   * `"customer"` (token mode only): the customer's own access token.
   */
  as?: "operator" | "customer";
  /** Extra SDK options. Credentials, `baseURL` and `fetch` are set by the plugin. */
  client?: Omit<ClientOptions, "apiKey" | "authToken" | "credentials" | "config" | "profile">;
}

/** The `betterAuth()` instance with this plugin installed. */
export interface ClaudeBillingAuth extends ClaudeBillingAuthLike {
  api: {
    getClaudeBillingContext: (input: {
      headers?: Headers;
      body?: { referenceId?: string };
    }) => Promise<BillingContext>;
    getClaudeBillingAccessToken: (input: {
      headers?: Headers;
      body?: { referenceId?: string };
    }) => Promise<{ referenceId: string; accessToken: string; expiresAt: Date | string }>;
  };
}

/**
 * What a billed client may call, relative to the API host's own path. Anything
 * else (batches, completions, files, ...) could go out without
 * `billing_policy` and bill the platform, so it is refused before any token
 * or network call. `inject`: add `billing_policy` to the JSON body.
 */
function allowedRoute(method: string, path: string): { inject: boolean } | undefined {
  if (method === "POST" && (path === "/v1/messages" || path === "/v1/messages/count_tokens")) {
    return { inject: true };
  }
  if (method === "GET" && (path === "/v1/models" || /^\/v1\/models\/[^/]+$/.test(path))) {
    return { inject: false };
  }
  return undefined;
}

function withBillingPolicy(body: unknown): string {
  if (typeof body === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {}
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({ ...parsed, billing_policy: { ...BILLING_POLICY } });
    }
  }
  // Never send a billed request without billing_policy.
  throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
    message: "A billed request body must be a JSON object",
  });
}

/** Internal marker: our middleware already put the customer's bearer on the request. */
const BEARER_SET = "x-claude-billing-bearer-set";

/** A customer-token request must not carry `billing_policy`: strip any the caller set. */
function withoutBillingPolicy<T>(body: T): T | string {
  if (typeof body !== "string") return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body;
  if (!("billing_policy" in parsed)) return body;
  const { billing_policy: _, ...rest } = parsed as Record<string, unknown>;
  return JSON.stringify(rest);
}

const errorType = (body: unknown): unknown =>
  body && typeof body === "object"
    ? ((body as { error?: { type?: unknown } }).error?.type ?? undefined)
    : undefined;

export async function createBilledAnthropic(
  auth: ClaudeBillingAuth,
  input: BilledCustomer,
  options: BilledAnthropicOptions = {},
): Promise<Anthropic> {
  const asCustomer = options.as === "customer";
  const { ctx, opts } = await pluginContext(auth);
  if (asCustomer && !opts.tokenMode) throw new ClaudeBillingError("TOKEN_MODE_DISABLED");
  const i = input as { headers?: Headers; referenceId?: string };
  const who = {
    ...(i.headers !== undefined ? { headers: i.headers } : {}),
    ...(i.referenceId !== undefined ? { body: { referenceId: i.referenceId } } : {}),
  };
  // Resolves the customer (and checks the link) once; tokens are fetched per request.
  const first = asCustomer
    ? await auth.api.getClaudeBillingAccessToken(who)
    : await auth.api.getClaudeBillingContext(who);
  const referenceId = first.referenceId;
  const initialToken = "operatorToken" in first ? first.operatorToken : first.accessToken;
  const userProfileId = "userProfileId" in first ? first.userProfileId : undefined;
  const inner = options.client?.fetch ?? opts.fetch;
  const apiHost = new URL(opts.apiHost);
  const apiOrigin = apiHost.origin;
  const apiPath = apiHost.pathname.replace(/\/+$/, "");

  /** Throws NOT_BILLABLE for anything outside the allowlist. */
  const checkRoute = (method: string, url: URL) => {
    const path = url.pathname.startsWith(`${apiPath}/`)
      ? url.pathname.slice(apiPath.length)
      : undefined;
    const route = path === undefined ? undefined : allowedRoute(method.toUpperCase(), path);
    if (!route) {
      throw new ClaudeBillingError("NOT_BILLABLE", {
        message: `${method.toUpperCase()} ${url.pathname} is not supported by linked billing`,
      });
    }
    return route;
  };
  // Refuses in middleware too: errors thrown there reach the caller as-is,
  // while errors from `fetch` count as connection failures the SDK retries.
  const allowlist: Middleware = async (request, next) => {
    checkRoute(request.method ?? "GET", new URL(request.url));
    if (!asCustomer) return next(request);
    // The customer token is fetched here, not in `fetch`: the SDK retries
    // errors from `fetch`, and a refresh must never be retried automatically.
    const { accessToken } = await getAccessToken(ctx, opts, referenceId);
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${accessToken}`);
    headers.set(BEARER_SET, "1");
    return next({ ...request, headers });
  };

  const billedFetch = async (
    target: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const req = target instanceof Request ? target : undefined;
    const url = new URL(req ? req.url : String(target));
    if (url.origin !== apiOrigin) {
      throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
        message: "Refusing to send a billed request outside the Anthropic API host",
      });
    }
    const method = (init.method ?? req?.method ?? "GET").toUpperCase();
    const route = checkRoute(method, url);
    const headers = new Headers(init.headers ?? req?.headers);
    let token: string;
    if (asCustomer) {
      // Set by our own middleware, innermost in the chain (not by the caller).
      // Never refresh here: the SDK retries errors thrown from `fetch`.
      const set = headers.get(BEARER_SET) === "1";
      headers.delete(BEARER_SET);
      const fromMiddleware = set
        ? headers.get("authorization")?.replace(/^Bearer /, "")
        : undefined;
      if (!fromMiddleware) {
        throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
          message: "A customer-billed request did not pass through the plugin's middleware",
        });
      }
      token = fromMiddleware;
    } else {
      token = await getOperatorToken(ctx, opts);
    }
    headers.delete("x-api-key");
    headers.set("authorization", `Bearer ${token}`);
    headers.set("anthropic-version", ANTHROPIC_VERSION);
    let body =
      init.body ?? (req && method !== "GET" && method !== "HEAD" ? await req.text() : null);
    if (asCustomer) {
      // The customer's token bills the customer by itself; these are refused with it.
      headers.delete("anthropic-user-profile-id");
      if (route.inject) {
        body = withoutBillingPolicy(body);
        headers.delete("content-length");
      }
    } else {
      const betas = (headers.get("anthropic-beta") ?? "")
        .split(",")
        .map((b) => b.trim())
        .filter(Boolean);
      if (!betas.includes(BILLING_BETA)) betas.push(BILLING_BETA);
      headers.set("anthropic-beta", betas.join(","));
      headers.set("anthropic-user-profile-id", userProfileId as string);
      if (route.inject) {
        body = withBillingPolicy(body);
        headers.delete("content-length");
      }
    }
    const res = await inner(url.toString(), {
      ...init,
      signal: init.signal ?? req?.signal,
      method,
      headers,
      body,
    });
    if (!res.ok) {
      let parsed: unknown;
      try {
        parsed = await res.clone().json();
      } catch {}
      try {
        if (res.status === 401 && errorType(parsed) === "authentication_error") {
          if (asCustomer) await customerUnauthorized(token);
          else invalidateOperatorToken(opts, token);
        }
        await handleClaudeBillingError(auth, parsed, referenceId);
      } catch (err) {
        ctx.context.logger.error(
          `claudeBilling: handling a billing error failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return res;
  };

  /**
   * Token mode's unlink signal: Anthropic refused the customer's own token.
   * Within 15 s of linking Anthropic may not know the link yet: only drop the
   * cached access token. After that: unlinked (`billing_not_authorized`),
   * `onUnlinked` once.
   */
  async function customerUnauthorized(token: string) {
    const row = await findLink(ctx, referenceId);
    if (!row) return;
    const now = opts._now();
    const linkedAt = row.linkedAt ? new Date(row.linkedAt).getTime() : undefined;
    const inGrace = linkedAt !== undefined && now - linkedAt < BILLING_NOT_AUTHORIZED_GRACE_MS;
    if (inGrace) {
      await dropAccessToken(ctx, referenceId, token);
      return;
    }
    if (
      await transitionUnlinked(ctx, row.id, BILLING_NOT_AUTHORIZED_REASON, { at: new Date(now) })
    ) {
      await fireUnlinked(ctx, opts, referenceId, BILLING_NOT_AUTHORIZED_REASON);
    }
  }

  return new Anthropic({
    ...options.client,
    // Explicit credentials, so the SDK reads none from the environment.
    apiKey: null,
    authToken: initialToken,
    credentials: null,
    config: null,
    profile: null,
    baseURL: opts.apiHost,
    fetch: billedFetch,
    middleware: [...(options.client?.middleware ?? []), allowlist],
  });
}
