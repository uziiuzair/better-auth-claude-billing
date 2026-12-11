import type { InferOptionSchema } from "better-auth";
import type { claudeBillingSchema } from "./schema";

export type ClaudeBillingAction = "link" | "unlink" | "status" | "access-token" | "bill";

export interface AuthorizeCustomerInput {
  // biome-ignore lint/suspicious/noExplicitAny: Better Auth user/session shapes vary per app
  user: any;
  // biome-ignore lint/suspicious/noExplicitAny: Better Auth user/session shapes vary per app
  session: any;
  referenceId: string;
  action: ClaudeBillingAction;
}

export interface ClaudeBillingHookEvent {
  referenceId: string;
  [key: string]: unknown;
}

export interface ClaudeBillingHooks {
  onLinked?: (event: ClaudeBillingHookEvent) => void | Promise<void>;
  onUnlinked?: (event: ClaudeBillingHookEvent) => void | Promise<void>;
  onRefreshFailed?: (event: ClaudeBillingHookEvent) => void | Promise<void>;
  onBillingError?: (event: ClaudeBillingHookEvent) => void | Promise<void>;
}

export type ClaudeBillingIdentity =
  | { type: "builtin"; subject?: string; keyAlgorithm?: "ES256" | "RS256" }
  | { type: "custom"; getAssertion: (p: { audience: string }) => Promise<string> };

/** One rate-limit rule: at most `max` requests per `window` seconds, per client IP. */
export interface ClaudeBillingRateLimitRule {
  /** Seconds. */
  window: number;
  max: number;
}

/** Per-endpoint overrides for the plugin's rate-limit rules. */
export interface ClaudeBillingRateLimit {
  /** `POST /claude-billing/link` (each call reaches Anthropic). Default 5 per 60 s. */
  link?: ClaudeBillingRateLimitRule;
  /** `GET /claude-billing/status` (`refresh` reaches Anthropic). Default 30 per 60 s. */
  status?: ClaudeBillingRateLimitRule;
  /** `POST /claude-billing/access-token`. Default 30 per 60 s. */
  accessToken?: ClaudeBillingRateLimitRule;
}

export interface ClaudeBillingOptions {
  /** OAuth app client id (`clid_...`). */
  clientId: string;
  /** The platform's Anthropic organization UUID. */
  organizationId: string;
  /** Operator service account's federation rule (`fdrl_...`). */
  federationRuleId: string;
  /** Optional service account id (`svac_...`). */
  serviceAccountId?: string;
  /** Optional workspace id (`wrkspc_...`). */
  workspaceId?: string;
  /** The app's "Expected audience" for client assertions. */
  clientAssertionAudience: string;
  /** The federation rule's audience. */
  federationAudience: string;

  /** Who is billed. Default `"user"`. */
  customer?: "user" | "organization";
  /** Required when `customer` is `"organization"`. */
  authorizeCustomer?: (input: AuthorizeCustomerInput) => boolean | Promise<boolean>;
  /** Name sent to `POST /v1/user_profiles`. */
  // biome-ignore lint/suspicious/noExplicitAny: context shape is defined by later tasks
  profileName?: (ctx: any) => string;

  /** Adds `offline_access` and stores customer tokens. Default `false`. */
  tokenMode?: boolean;
  /** Default: built-in issuer. */
  identity?: ClaudeBillingIdentity;
  /** Default `"/claude-billing/callback"`. */
  redirectPath?: string;
  hooks?: ClaudeBillingHooks;
  /**
   * The plugin's rate-limit rules, enforced by Better Auth's rate limiter when it is
   * enabled. `false` adds none (Better Auth's global limit still applies).
   */
  rateLimit?: false | ClaudeBillingRateLimit;
  /**
   * Custom table and column names: `modelName` per table, a column name per field,
   * e.g. `{ claudeBillingLink: { modelName: "claude_billing_link", fields: { referenceId: "reference_id" } } }`.
   * The plugin keeps using the logical names; Better Auth maps them.
   */
  schema?: InferOptionSchema<typeof claudeBillingSchema>;
  /** For tests and custom transports. */
  fetch?: typeof fetch;
  /** Default `https://auth.claude.com`. Overridable for tests only. */
  authHost?: string;
  /** Default `https://api.anthropic.com`. Overridable for tests only. */
  apiHost?: string;
  /**
   * Clock override for tests. Default `Date.now`.
   * @internal
   */
  _now?: () => number;
  /**
   * Sleep override for tests (token-mode lock waiters). Default `setTimeout`.
   * @internal
   */
  _sleep?: (ms: number) => Promise<void>;
}

export interface ResolvedOptions
  extends Omit<
    ClaudeBillingOptions,
    | "customer"
    | "tokenMode"
    | "identity"
    | "redirectPath"
    | "rateLimit"
    | "fetch"
    | "authHost"
    | "apiHost"
    | "_now"
    | "_sleep"
  > {
  customer: "user" | "organization";
  tokenMode: boolean;
  identity: ClaudeBillingIdentity;
  redirectPath: string;
  rateLimit: false | Required<ClaudeBillingRateLimit>;
  fetch: typeof fetch;
  authHost: string;
  apiHost: string;
  /** @internal */
  _now: () => number;
  /** @internal */
  _sleep: (ms: number) => Promise<void>;
}

const PREFIXES = [
  ["clientId", "clid_", true],
  ["federationRuleId", "fdrl_", true],
  ["serviceAccountId", "svac_", false],
  ["workspaceId", "wrkspc_", false],
] as const;

export function resolveOptions(o: ClaudeBillingOptions): ResolvedOptions {
  for (const [field, prefix, required] of PREFIXES) {
    const value = o[field];
    if (value === undefined && !required) continue;
    if (typeof value !== "string" || !value.startsWith(prefix)) {
      throw new Error(
        `claudeBilling: ${field} must be a string starting with "${prefix}" (got ${JSON.stringify(value)})`,
      );
    }
  }
  for (const field of [
    "organizationId",
    "clientAssertionAudience",
    "federationAudience",
  ] as const) {
    if (typeof o[field] !== "string" || o[field].length === 0) {
      throw new Error(`claudeBilling: ${field} is required`);
    }
  }
  const customer = o.customer ?? "user";
  if (customer !== "user" && customer !== "organization") {
    throw new Error(`claudeBilling: customer must be "user" or "organization"`);
  }
  if (customer === "organization" && typeof o.authorizeCustomer !== "function") {
    throw new Error(`claudeBilling: authorizeCustomer is required when customer is "organization"`);
  }
  const redirectPath = o.redirectPath ?? "/claude-billing/callback";
  if (typeof redirectPath !== "string" || !redirectPath.startsWith("/")) {
    throw new Error(`claudeBilling: redirectPath must start with "/"`);
  }
  const identity = resolveIdentity(o.identity);
  const rateLimit = resolveRateLimit(o.rateLimit);
  return {
    ...o,
    customer,
    tokenMode: o.tokenMode ?? false,
    identity,
    redirectPath,
    rateLimit,
    // A plain call: Workers throws "Illegal invocation" when the global fetch gets a foreign `this`.
    fetch: o.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    authHost: o.authHost ?? "https://auth.claude.com",
    apiHost: o.apiHost ?? "https://api.anthropic.com",
    _now: o._now ?? Date.now,
    _sleep: o._sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
}

export const DEFAULT_RATE_LIMIT: Required<ClaudeBillingRateLimit> = {
  link: { window: 60, max: 5 },
  status: { window: 60, max: 30 },
  accessToken: { window: 60, max: 30 },
};

function resolveRateLimit(
  rateLimit: ClaudeBillingOptions["rateLimit"],
): false | Required<ClaudeBillingRateLimit> {
  if (rateLimit === false) return false;
  if (rateLimit === undefined) return { ...DEFAULT_RATE_LIMIT };
  if (typeof rateLimit !== "object" || rateLimit === null) {
    throw new Error(`claudeBilling: rateLimit must be false or an object`);
  }
  const out = { ...DEFAULT_RATE_LIMIT };
  for (const key of Object.keys(DEFAULT_RATE_LIMIT) as (keyof ClaudeBillingRateLimit)[]) {
    const rule = rateLimit[key];
    if (rule === undefined) continue;
    for (const field of ["window", "max"] as const) {
      const v = rule?.[field];
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
        throw new Error(`claudeBilling: rateLimit.${key}.${field} must be a positive integer`);
      }
    }
    out[key] = { window: rule.window, max: rule.max };
  }
  return out;
}

function resolveIdentity(identity: ClaudeBillingIdentity | undefined): ClaudeBillingIdentity {
  if (identity === undefined || identity.type === "builtin") {
    const keyAlgorithm = identity?.keyAlgorithm ?? "ES256";
    if (keyAlgorithm !== "ES256" && keyAlgorithm !== "RS256") {
      throw new Error(`claudeBilling: identity.keyAlgorithm must be "ES256" or "RS256"`);
    }
    return {
      type: "builtin",
      subject: identity?.subject ?? "better-auth-claude-billing",
      keyAlgorithm,
    };
  }
  if (identity.type === "custom") {
    if (typeof identity.getAssertion !== "function") {
      throw new Error(`claudeBilling: identity.getAssertion is required when identity is "custom"`);
    }
    return identity;
  }
  throw new Error(`claudeBilling: identity.type must be "builtin" or "custom"`);
}
