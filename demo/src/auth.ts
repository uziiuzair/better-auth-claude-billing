import { betterAuth } from "better-auth";
import { anonymous } from "better-auth/plugins/anonymous";
import { claudeBilling } from "better-auth-claude-billing";
import { demoPlugin } from "./demo-plugin";
import type { DemoEnv, Deps } from "./env";
import { guestLimit } from "./guest-limit";

function build(env: DemoEnv, deps: Deps) {
  const fakeHosts = env.FAKE_ORIGIN ? { authHost: env.FAKE_ORIGIN, apiHost: env.FAKE_ORIGIN } : {};
  // Fake mode only: run the plugin's clock ahead so a new signing key is already
  // active. Never honoured in production (no FAKE_ORIGIN).
  const devOffset = env.FAKE_ORIGIN ? Number(env.DEV_CLOCK_OFFSET_MS ?? 0) || 0 : 0;
  const now = deps.now ?? (devOffset ? () => Date.now() + devOffset : undefined);
  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    // D1 (in the Worker) and better-sqlite3 (in tests) are both auto-detected.
    // biome-ignore lint/suspicious/noExplicitAny: either database shape is accepted
    database: deps.database as any,
    trustedOrigins: [env.BETTER_AUTH_URL],
    // In D1, not in memory: a Worker's memory is per isolate and short-lived.
    rateLimit: { enabled: true, storage: "database" },
    hooks: { before: guestLimit(env.BETTER_AUTH_SECRET, deps.now) },
    // Cloudflare sets cf-connecting-ip and overwrites any client value; the
    // default (x-forwarded-for) is client-controlled on Workers.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    plugins: [
      anonymous(),
      claudeBilling({
        clientId: env.CLAUDE_CLIENT_ID,
        organizationId: env.CLAUDE_ORGANIZATION_ID,
        federationRuleId: env.CLAUDE_FEDERATION_RULE_ID,
        clientAssertionAudience: env.CLAUDE_CLIENT_ASSERTION_AUDIENCE,
        federationAudience: env.CLAUDE_FEDERATION_AUDIENCE,
        ...(env.CLAUDE_SERVICE_ACCOUNT_ID
          ? { serviceAccountId: env.CLAUDE_SERVICE_ACCOUNT_ID }
          : {}),
        ...(env.CLAUDE_WORKSPACE_ID ? { workspaceId: env.CLAUDE_WORKSPACE_ID } : {}),
        // Anthropic sees this, never the guest's generated email.
        profileName: () => "Demo guest",
        ...fakeHosts,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(now ? { _now: now } : {}),
      }),
      demoPlugin(),
    ],
  });
}

export type DemoAuth = ReturnType<typeof build>;

// One instance per deps object, so the app and its tests share caches.
const instances = new WeakMap<Deps, DemoAuth>();

export function createAuth(env: DemoEnv, deps: Deps): DemoAuth {
  let auth = instances.get(deps);
  if (!auth) {
    auth = build(env, deps);
    instances.set(deps, auth);
  }
  return auth;
}
