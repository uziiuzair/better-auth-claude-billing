import type { BetterAuthPlugin } from "better-auth";
import { CLAUDE_BILLING_ERROR_CODES } from "./errors";
import { identityEndpoints } from "./identity/routes";
import { type ClaudeBillingOptions, resolveOptions } from "./options";
import { linkEndpoints } from "./routes/link";
import { manageEndpoints } from "./routes/manage";
import { claudeBillingSchema } from "./schema";

export const claudeBilling = (options: ClaudeBillingOptions) => {
  const opts = resolveOptions(options);
  return {
    id: "claudeBilling",
    schema: claudeBillingSchema,
    endpoints: {
      ...identityEndpoints(opts),
      ...linkEndpoints(opts),
      ...manageEndpoints(opts),
    },
    $ERROR_CODES: CLAUDE_BILLING_ERROR_CODES,
  } satisfies BetterAuthPlugin;
};

export type { ClaudeBillingErrorCode } from "./errors";
export { CLAUDE_BILLING_ERROR_CODES, ClaudeBillingError, toAPIError } from "./errors";
export type { ClaudeBillingOptions, ResolvedOptions } from "./options";
export { resolveOptions } from "./options";
export { claudeBillingSchema } from "./schema";
