/**
 * The operator service account's bearer token (Workload Identity Federation
 * jwt-bearer exchange on the API host), cached per plugin instance, and the
 * calls that use it implicitly.
 */
import { ClaudeBillingError } from "../errors";
import { signAssertion } from "../identity/assertion";
import type { ResolvedOptions } from "../options";
import { type AnthropicCtx, apiRequest, JWT_BEARER_GRANT } from "./http";

/** Re-mint this long before the token's expiry. */
export const OPERATOR_TOKEN_MARGIN_MS = 120_000;

interface Cached {
  token: string;
  expiresAt: number;
}

/** Keyed on the plugin instance's resolved options, so instances never share. */
const cache = new WeakMap<ResolvedOptions, Cached>();
const inFlight = new WeakMap<ResolvedOptions, Promise<string>>();

async function mint(ctx: AnthropicCtx, opts: ResolvedOptions): Promise<string> {
  const issuedAt = opts._now();
  const body: Record<string, string> = {
    grant_type: JWT_BEARER_GRANT,
    assertion: await signAssertion(ctx, opts, opts.federationAudience),
    federation_rule_id: opts.federationRuleId,
    organization_id: opts.organizationId,
  };
  if (opts.serviceAccountId) body.service_account_id = opts.serviceAccountId;
  if (opts.workspaceId) body.workspace_id = opts.workspaceId;
  const b = await apiRequest(opts, "the operator token exchange", "POST", "/v1/oauth/token", {
    body,
  });
  const token = typeof b.access_token === "string" ? b.access_token : undefined;
  const expiresIn = typeof b.expires_in === "number" ? b.expires_in : undefined;
  if (!token || expiresIn === undefined) {
    throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
      message: "Anthropic's operator token answer has no access token",
      status: 502,
    });
  }
  cache.set(opts, { token, expiresAt: issuedAt + expiresIn * 1000 });
  return token;
}

/**
 * Operator bearer token. Served from cache until `expires_at - 120 s`;
 * concurrent callers share one in-flight exchange.
 */
export function getOperatorToken(ctx: AnthropicCtx, opts: ResolvedOptions): Promise<string> {
  const c = cache.get(opts);
  if (c && c.expiresAt - OPERATOR_TOKEN_MARGIN_MS > opts._now()) return Promise.resolve(c.token);
  const pending = inFlight.get(opts);
  if (pending) return pending;
  const p = mint(ctx, opts).finally(() => inFlight.delete(opts));
  inFlight.set(opts, p);
  return p;
}

/** `POST /v1/user_profiles`. Each call creates a new profile: call once per customer. */
export async function createUserProfile(
  ctx: AnthropicCtx,
  opts: ResolvedOptions,
  p: { name: string; referenceId: string },
): Promise<{ id: string }> {
  const bearer = await getOperatorToken(ctx, opts);
  const b = await apiRequest(opts, "the user profile creation", "POST", "/v1/user_profiles", {
    bearer,
    body: { name: p.name, external_user_details: { reference_id: p.referenceId } },
  });
  if (typeof b.id !== "string") {
    throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
      message: "Anthropic's user profile answer has no id",
      status: 502,
    });
  }
  return { id: b.id };
}
