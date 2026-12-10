/**
 * `better-auth-claude-billing/anthropic`: an `@anthropic-ai/sdk` client whose
 * requests are billed to a linked customer (operator mode).
 *
 * Every request gets a fresh operator token (it expires), the billing beta and
 * user-profile headers, and, on `POST /v1/messages` and
 * `/v1/messages/count_tokens`, `billing_policy` (overwriting any the caller
 * set). Failed responses go through `handleClaudeBillingError` and are then
 * returned unchanged, so the SDK raises its usual error. No automatic retry.
 */
import Anthropic, { type ClientOptions, type Middleware } from "@anthropic-ai/sdk";
import { ANTHROPIC_VERSION, BILLING_BETA } from "./anthropic/http";
import { getOperatorToken, invalidateOperatorToken } from "./anthropic/operator";
import {
  BILLING_POLICY,
  type BillingContext,
  type ClaudeBillingAuthLike,
  handleClaudeBillingError,
  pluginContext,
} from "./billing/context";
import { ClaudeBillingError } from "./errors";

export type { BillingContext } from "./billing/context";

/** Customer from the session (`headers`) or named by trusted server code (`referenceId`). */
export type BilledCustomer = { headers: Headers } | { referenceId: string };

export interface BilledAnthropicOptions {
  /** `"operator"` (default). `"customer"` (token mode) is not available yet. */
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

const errorType = (body: unknown): unknown =>
  body && typeof body === "object"
    ? ((body as { error?: { type?: unknown } }).error?.type ?? undefined)
    : undefined;

export async function createBilledAnthropic(
  auth: ClaudeBillingAuth,
  input: BilledCustomer,
  options: BilledAnthropicOptions = {},
): Promise<Anthropic> {
  if (options.as === "customer") throw new ClaudeBillingError("TOKEN_MODE_DISABLED");
  const i = input as { headers?: Headers; referenceId?: string };
  const billing = await auth.api.getClaudeBillingContext({
    ...(i.headers !== undefined ? { headers: i.headers } : {}),
    ...(i.referenceId !== undefined ? { body: { referenceId: i.referenceId } } : {}),
  });
  const { ctx, opts } = await pluginContext(auth);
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
  const allowlist: Middleware = (request, next) => {
    checkRoute(request.method ?? "GET", new URL(request.url));
    return next(request);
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
    const token = await getOperatorToken(ctx, opts);
    headers.delete("x-api-key");
    headers.set("authorization", `Bearer ${token}`);
    headers.set("anthropic-version", ANTHROPIC_VERSION);
    const betas = (headers.get("anthropic-beta") ?? "")
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean);
    if (!betas.includes(BILLING_BETA)) betas.push(BILLING_BETA);
    headers.set("anthropic-beta", betas.join(","));
    headers.set("anthropic-user-profile-id", billing.userProfileId);

    let body =
      init.body ?? (req && method !== "GET" && method !== "HEAD" ? await req.text() : null);
    if (route.inject) {
      body = withBillingPolicy(body);
      headers.delete("content-length");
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
      if (res.status === 401 && errorType(parsed) === "authentication_error") {
        invalidateOperatorToken(opts, token);
      }
      try {
        await handleClaudeBillingError(auth, parsed, billing.referenceId);
      } catch (err) {
        ctx.context.logger.error(
          `claudeBilling: handling a billing error failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return res;
  };

  return new Anthropic({
    ...options.client,
    // Explicit credentials, so the SDK reads none from the environment.
    apiKey: null,
    authToken: billing.operatorToken,
    credentials: null,
    config: null,
    profile: null,
    baseURL: opts.apiHost,
    fetch: billedFetch,
    middleware: [...(options.client?.middleware ?? []), allowlist],
  });
}
