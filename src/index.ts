import type { BetterAuthPlugin } from "better-auth";
import { mergeSchema } from "better-auth/db";
import { billingEndpoints, CLAUDE_BILLING_OPTIONS } from "./billing/context";
import { CLAUDE_BILLING_ERROR_CODES } from "./errors";
import { identityEndpoints } from "./identity/routes";
import { type ClaudeBillingOptions, resolveOptions } from "./options";
import { rateLimitRules } from "./rate-limit";
import { linkEndpoints } from "./routes/link";
import { manageEndpoints } from "./routes/manage";
import { tokenEndpoints } from "./routes/token";
import { claudeBillingSchema } from "./schema";
import { assertTokenModeAdapter } from "./token/refresh";

export const claudeBilling = (options: ClaudeBillingOptions) => {
  const opts = resolveOptions(options);
  const plugin = {
    id: "claudeBilling",
    // Applies the app's `modelName` / `fieldName` overrides, like Better Auth's own plugins.
    schema: mergeSchema(claudeBillingSchema, opts.schema),
    init(context) {
      // The refresh lock is a conditional updateMany; fail at startup, not on first refresh.
      if (opts.tokenMode) assertTokenModeAdapter({ context });
    },
    endpoints: {
      ...identityEndpoints(opts),
      ...linkEndpoints(opts),
      ...manageEndpoints(opts),
      ...billingEndpoints(opts),
      ...tokenEndpoints(opts),
    },
    rateLimit: rateLimitRules(opts),
    $ERROR_CODES: CLAUDE_BILLING_ERROR_CODES,
  } satisfies BetterAuthPlugin;
  // Lets `handleClaudeBillingError` / `createBilledAnthropic` find this instance's options.
  return Object.assign(plugin, { [CLAUDE_BILLING_OPTIONS]: opts });
};

declare module "@better-auth/core" {
  // Types `ctx.context.getPlugin("claudeBilling")` (the registry Better Auth's own plugins use).
  interface BetterAuthPluginRegistry<AuthOptions, Options> {
    claudeBilling: {
      creator: typeof claudeBilling;
    };
  }
}

export type { BillingContext, ClaudeBillingAuthLike } from "./billing/context";
export { handleClaudeBillingError } from "./billing/context";
export type { ClaudeBillingErrorCode } from "./errors";
export { CLAUDE_BILLING_ERROR_CODES, ClaudeBillingError, toAPIError } from "./errors";
export type {
  ClaudeBillingOptions,
  ClaudeBillingRateLimit,
  ClaudeBillingRateLimitRule,
  ResolvedOptions,
} from "./options";
export { resolveOptions } from "./options";
export { claudeBillingSchema } from "./schema";
export type { AccessToken } from "./token/refresh";
