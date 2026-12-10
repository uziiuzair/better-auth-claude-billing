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
import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import { BILLING_BETA } from "./anthropic/http";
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

const BILLED_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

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
  const apiOrigin = new URL(opts.apiHost).origin;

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
    const headers = new Headers(init.headers ?? req?.headers);
    const token = await getOperatorToken(ctx, opts);
    headers.delete("x-api-key");
    headers.set("authorization", `Bearer ${token}`);
    const betas = (headers.get("anthropic-beta") ?? "")
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean);
    if (!betas.includes(BILLING_BETA)) betas.push(BILLING_BETA);
    headers.set("anthropic-beta", betas.join(","));
    headers.set("anthropic-user-profile-id", billing.userProfileId);

    let body =
      init.body ?? (req && method !== "GET" && method !== "HEAD" ? await req.text() : null);
    if (method === "POST" && BILLED_PATHS.has(url.pathname)) {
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
  });
}
