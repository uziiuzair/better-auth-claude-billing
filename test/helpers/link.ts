import type { ClaudeBillingOptions } from "../../src/options";
import { type AuthOptions, makeAuth } from "./instance";

export const MIN = 60_000;
export const ORIGIN = "http://localhost:3000";
export const BASE = `${ORIGIN}/api/auth`;
export const ISS = "https://identity.anthropic.com/users";
export const DONE = `${ORIGIN}/done`;
export const OOPS = `${ORIGIN}/oops`;

export type Db = "memory" | "sqlite";

/** makeAuth + an active signing key (the built-in key needs 15 min to activate). */
export async function env(
  opts: Partial<ClaudeBillingOptions> = {},
  db: Db = "memory",
  authOptions: AuthOptions = {},
) {
  const e = await makeAuth(opts, db, authOptions);
  await e.auth.api.claudeBillingSetup();
  e.clock.advance(15 * MIN);
  const base = `${ORIGIN}${authOptions.basePath ?? "/api/auth"}`;
  return { ...e, base };
}
export type Env = Awaited<ReturnType<typeof env>>;

export async function startLink(
  e: Env,
  headers: Headers,
  body: { callbackURL: string; errorCallbackURL?: string; referenceId?: string } = {
    callbackURL: DONE,
    errorCallbackURL: OOPS,
  },
) {
  const { response, headers: out } = await e.auth.api.claudeBillingLink({
    body,
    headers,
    returnHeaders: true,
  });
  const { url } = response;
  const requestUri = new URL(url).searchParams.get("request_uri") as string;
  const state = e.fake.parParams(requestUri).state as string;
  // The browser that started the flow: session cookie + the state cookie /link set.
  const browser = withCookies(headers, out.getSetCookie());
  return { url, requestUri, state, browser, setCookies: out.getSetCookie() };
}

/** `headers` plus the name=value part of each Set-Cookie (later ones win). */
export function withCookies(headers: Headers, setCookies: string[]): Headers {
  const jar = new Map<string, string>();
  for (const c of (headers.get("cookie") ?? "").split("; ").filter(Boolean)) {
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

export function callback(e: Env, params: Record<string, string>, browser?: Headers) {
  return e.auth.handler(
    new Request(`${e.base}/claude-billing/callback?${new URLSearchParams(params)}`, {
      headers: browser,
    }),
  );
}

export async function fullLink(e: Env, headers: Headers) {
  const s = await startLink(e, headers);
  const code = e.fake.approve(s.requestUri);
  const res = await callback(e, { code, state: s.state, iss: ISS }, s.browser);
  return { ...s, code, res };
}

// biome-ignore lint/suspicious/noExplicitAny: adapter rows are untyped in tests
export async function row(e: Env, referenceId: string): Promise<any> {
  const ctx = await e.auth.$context;
  return ctx.adapter.findOne({
    model: "claudeBillingLink",
    where: [{ field: "referenceId", value: referenceId }],
  });
}

export async function userId(e: Env, headers: Headers) {
  const s = await e.auth.api.getSession({ headers });
  return s?.user.id as string;
}

export const calls = (e: Env, route: string) => e.fake.calls.filter((c) => c.route === route);
