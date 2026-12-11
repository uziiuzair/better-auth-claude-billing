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
  return {
    ...o,
    customer,
    tokenMode: o.tokenMode ?? false,
    identity,
    redirectPath,
    // A plain call: Workers throws "Illegal invocation" when the global fetch gets a foreign `this`.
    fetch: o.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    authHost: o.authHost ?? "https://auth.claude.com",
    apiHost: o.apiHost ?? "https://api.anthropic.com",
    _now: o._now ?? Date.now,
    _sleep: o._sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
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
