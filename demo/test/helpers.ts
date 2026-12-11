/**
 * Test harness: the demo app on Node, better-sqlite3 in memory for D1, and the
 * package's fake Anthropic for auth.claude.com and api.anthropic.com.
 *
 * One clock drives everything: the fake's clock, the plugin's `_now`, the app's
 * `now`, and `Date` itself (faked, so Better Auth's createdAt and session
 * expiry move with `advance`). `test/setup.ts` restores real timers.
 */
import { getMigrations } from "better-auth/db/migration";
import Database from "better-sqlite3";
import { vi } from "vitest";
import { createFakeAnthropic, FAKE_DEFAULTS, FAKE_ORIGIN } from "../../test/helpers/fake-anthropic";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth";
import type { DemoEnv } from "../src/env";

export const MIN = 60_000;
export const ISS = "https://identity.anthropic.com/users";

export function testEnv(): DemoEnv {
  return {
    DB: undefined as unknown as D1Database,
    ASSETS: {
      fetch: async () => new Response("not found", { status: 404 }),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: "demo-test-secret-demo-test-secret-0000",
    BETTER_AUTH_URL: "http://localhost:8787",
    CLAUDE_CLIENT_ID: "clid_demo",
    CLAUDE_ORGANIZATION_ID: FAKE_DEFAULTS.organizationId,
    CLAUDE_FEDERATION_RULE_ID: FAKE_DEFAULTS.federationRuleId,
    CLAUDE_CLIENT_ASSERTION_AUDIENCE: FAKE_DEFAULTS.clientAssertionAudience,
    CLAUDE_FEDERATION_AUDIENCE: FAKE_DEFAULTS.federationAudience,
    ADMIN_TOKEN: "test-admin-token",
    FAKE_ORIGIN,
  };
}

export async function makeDemo(overrides: Partial<DemoEnv> = {}) {
  const fake = createFakeAnthropic();
  vi.useFakeTimers({ toFake: ["Date"], now: fake.now() });
  const now = fake.now;
  const advance = (ms: number) => {
    fake.advance(ms);
    vi.setSystemTime(fake.now());
  };

  const env = { ...testEnv(), ...overrides };
  const deps = { database: new Database(":memory:"), fetch: fake.fetch, now };
  const auth = createAuth(env, deps);
  const app = createApp(env, deps);
  // The fake verifies client assertions against the plugin's own JWKS.
  fake.setJwksSource(() => auth.api.claudeBillingJwks());

  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
  await auth.api.claudeBillingSetup();
  // A new signing key activates 15 minutes after it is created.
  advance(16 * MIN);

  return { app, auth, fake, env, now, advance };
}
export type Demo = Awaited<ReturnType<typeof makeDemo>>;

/** Cookie headers from a Set-Cookie list merged over existing ones (later wins). */
export function withCookies(headers: Headers | undefined, setCookies: string[]): Headers {
  const jar = new Map<string, string>();
  for (const c of (headers?.get("cookie") ?? "").split("; ").filter(Boolean)) {
    const i = c.indexOf("=");
    jar.set(c.slice(0, i), c.slice(i + 1));
  }
  for (const sc of setCookies) {
    const pair = sc.split(";")[0] as string;
    const i = pair.indexOf("=");
    jar.set(pair.slice(0, i), pair.slice(i + 1));
  }
  return new Headers({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") });
}

let guestIp = 0;

/**
 * Signs in anonymously through the app; returns the guest's cookie headers.
 * Each guest gets its own client IP: Better Auth's in-memory rate limit store
 * outlives an auth instance, and every test starts at the same faked instant.
 */
export async function guest(
  app: Demo["app"],
  env: DemoEnv,
  ip = `10.0.${Math.floor(++guestIp / 250)}.${guestIp % 250}`,
): Promise<Headers> {
  const res = await app.request(
    "/api/auth/sign-in/anonymous",
    { method: "POST", headers: { origin: env.BETTER_AUTH_URL, "cf-connecting-ip": ip } },
    env,
  );
  if (res.status !== 200) throw new Error(`anonymous sign-in: ${res.status} ${await res.text()}`);
  return withCookies(undefined, res.headers.getSetCookie());
}

/** Drives /link → fake approval → /callback for the guest, all in process. */
export async function linkGuest(demo: Demo, headers: Headers) {
  const { response, headers: out } = await demo.auth.api.claudeBillingLink({
    body: { callbackURL: `${demo.env.BETTER_AUTH_URL}/` },
    headers,
    returnHeaders: true,
  });
  const requestUri = new URL(response.url).searchParams.get("request_uri") as string;
  const state = demo.fake.parParams(requestUri).state as string;
  const browser = withCookies(headers, out.getSetCookie());
  const code = demo.fake.approve(requestUri);
  const res = await demo.app.request(
    `/api/auth/claude-billing/callback?${new URLSearchParams({ code, state, iss: ISS })}`,
    { headers: browser },
    demo.env,
  );
  return { res, requestUri, code };
}
