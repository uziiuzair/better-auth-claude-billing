import { type BetterAuthOptions, betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";
import Database from "better-sqlite3";
import { claudeBilling } from "../../src/index";
import type { ClaudeBillingOptions } from "../../src/options";
import { createFakeAnthropic, FAKE_DEFAULTS, FAKE_ORIGIN } from "./fake-anthropic";

export const validTestOptions: ClaudeBillingOptions = {
  clientId: "clid_abc",
  organizationId: FAKE_DEFAULTS.organizationId,
  federationRuleId: FAKE_DEFAULTS.federationRuleId,
  clientAssertionAudience: FAKE_DEFAULTS.clientAssertionAudience,
  federationAudience: FAKE_DEFAULTS.federationAudience,
};

export interface AuthOptions {
  basePath?: string;
  secret?: string;
  /** Better Auth's versioned secrets (newest first). */
  secrets?: { version: number; value: string }[];
  /** Better Auth's rate limiter (off by default outside production). */
  rateLimit?: BetterAuthOptions["rateLimit"];
}

export async function makeAuth(
  opts: Partial<ClaudeBillingOptions> = {},
  db: "memory" | "sqlite" = "memory",
  authOptions: AuthOptions = {},
) {
  const fake = createFakeAnthropic();
  const sqlite = db === "sqlite" ? new Database(":memory:") : undefined;
  const database = sqlite ?? memoryAdapter(memoryTables());
  const isOrg = opts.customer === "organization";
  /** A Better Auth instance with its own plugin instance (own caches, breaker). */
  const instance = (extra: Partial<ClaudeBillingOptions> = {}, authExtra: AuthOptions = {}) => {
    const plugin = claudeBilling({
      ...validTestOptions,
      fetch: fake.fetch,
      authHost: FAKE_ORIGIN,
      apiHost: FAKE_ORIGIN,
      _now: fake.now,
      ...opts,
      ...extra,
    });
    const a = { ...authOptions, ...authExtra };
    // `secrets` (versioned) replaces the plain secret unless one is given too.
    const secret =
      "secret" in a ? a.secret : a.secrets ? undefined : "test-secret-test-secret-test-secret-1234";
    return betterAuth({
      baseURL: "http://localhost:3000",
      ...(a.basePath ? { basePath: a.basePath } : {}),
      ...(secret !== undefined ? { secret } : {}),
      ...(a.secrets ? { secrets: a.secrets } : {}),
      ...(a.rateLimit ? { rateLimit: a.rateLimit } : {}),
      database,
      emailAndPassword: { enabled: true },
      plugins: isOrg ? [organization(), plugin] : [plugin],
    });
  };
  const auth = instance();
  if (db === "sqlite") {
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
  }
  if (opts.identity?.type !== "custom") {
    // The fake verifies assertions against the plugin's own JWKS.
    fake.setJwksSource(() => auth.api.claudeBillingJwks());
  }

  let n = 0;
  async function signIn(email = `user${++n}@example.com`) {
    const password = "password-1234567";
    await auth.api.signUpEmail({ body: { email, password, name: email.split("@")[0] as string } });
    const res = await auth.api.signInEmail({
      body: { email, password },
      returnHeaders: true,
    });
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return new Headers({ cookie });
  }

  return {
    auth,
    fake,
    signIn,
    clock: { now: fake.now, advance: fake.advance },
    /** The raw SQLite database (`"sqlite"` only), for checking physical table and column names. */
    sqlite,
    /** A second server on the same database and fake (another process, in effect). */
    twin: instance,
  };
}

function memoryTables() {
  const names = [
    "user",
    "session",
    "account",
    "verification",
    "organization",
    "member",
    "invitation",
    "claudeBillingLink",
    "claudeBillingKey",
  ];
  return Object.fromEntries(names.map((n) => [n, []]));
}
