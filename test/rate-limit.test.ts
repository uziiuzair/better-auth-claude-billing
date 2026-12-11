import { describe, expect, it } from "vitest";
import { claudeBilling } from "../src/index";
import { validTestOptions } from "./helpers/instance";
import { calls, DONE, type Env, env, fullLink, ORIGIN } from "./helpers/link";

// Better Auth's limiter only runs for HTTP requests (`auth.handler`), and only when enabled:
// it is off by default outside production. Its memory store is shared by every instance in
// this file and keyed by IP + path, so each test uses its own client IP.
const ON = { rateLimit: { enabled: true } };
let ipN = 0;
const nextIp = () => `203.0.113.${++ipN}`;

function send(e: Env, headers: Headers, ip: string, path: string, init: RequestInit = {}) {
  const h = new Headers(headers);
  h.set("x-forwarded-for", ip);
  h.set("origin", ORIGIN);
  if (init.body) h.set("content-type", "application/json");
  return e.auth.handler(new Request(`${e.base}${path}`, { ...init, headers: h }));
}

const link = (e: Env, headers: Headers, ip: string) =>
  send(e, headers, ip, "/claude-billing/link", {
    method: "POST",
    body: JSON.stringify({ callbackURL: DONE }),
  });

async function statuses(n: number, call: () => Promise<Response>) {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await call()).status);
  return out;
}

const rule = (plugin: ReturnType<typeof claudeBilling>, path: string) =>
  plugin.rateLimit?.find((r) => r.pathMatcher(path));

describe("plugin rate limits", () => {
  it("default rules: link 5/60 s, status 30/60 s, access-token 30/60 s; nothing else", () => {
    const plugin = claudeBilling(validTestOptions);
    expect(rule(plugin, "/claude-billing/link")).toMatchObject({ window: 60, max: 5 });
    expect(rule(plugin, "/claude-billing/status")).toMatchObject({ window: 60, max: 30 });
    expect(rule(plugin, "/claude-billing/access-token")).toMatchObject({ window: 60, max: 30 });
    for (const p of [
      "/claude-billing/callback",
      "/claude-billing/jwks",
      "/claude-billing/unlink",
      "/claude-billing/link-extra",
      "/sign-in/email",
    ]) {
      expect(rule(plugin, p)).toBeUndefined();
    }
  });

  it("rules are overridable one by one; the others keep their defaults", () => {
    const plugin = claudeBilling({
      ...validTestOptions,
      rateLimit: { link: { window: 10, max: 1 }, accessToken: { window: 5, max: 100 } },
    });
    expect(rule(plugin, "/claude-billing/link")).toMatchObject({ window: 10, max: 1 });
    expect(rule(plugin, "/claude-billing/status")).toMatchObject({ window: 60, max: 30 });
    expect(rule(plugin, "/claude-billing/access-token")).toMatchObject({ window: 5, max: 100 });
  });

  it("rateLimit: false adds no rules", () => {
    const plugin = claudeBilling({ ...validTestOptions, rateLimit: false });
    expect(plugin.rateLimit).toEqual([]);
  });

  it.each([
    [{ link: { window: 0, max: 5 } }, "rateLimit.link.window"],
    [{ status: { window: 60, max: -1 } }, "rateLimit.status.max"],
    [{ accessToken: { window: 60, max: 1.5 } }, "rateLimit.accessToken.max"],
    ["yes", "rateLimit"],
  ])("rejects invalid rateLimit %j", (rateLimit, message) => {
    expect(() =>
      // biome-ignore lint/suspicious/noExplicitAny: invalid input on purpose
      claudeBilling({ ...validTestOptions, rateLimit: rateLimit as any }),
    ).toThrow(message);
  });

  it("the 6th /link in a window is 429 and does not reach Anthropic", async () => {
    const e = await env({}, "memory", ON);
    const headers = await e.signIn();
    const ip = nextIp();
    expect(await statuses(6, () => link(e, headers, ip))).toEqual([200, 200, 200, 200, 200, 429]);
    expect(calls(e, "par")).toHaveLength(5);
    // Another client IP has its own bucket.
    expect((await link(e, headers, nextIp())).status).toBe(200);
  });

  it("rateLimit: false removes the plugin's /link rule (Better Auth's global limit still applies)", async () => {
    const e = await env({ rateLimit: false }, "memory", ON);
    const headers = await e.signIn();
    const ip = nextIp();
    expect(await statuses(8, () => link(e, headers, ip))).toEqual(Array(8).fill(200));
    // The global rule (here 9 per 60 s) is still enforced.
    const g = await env({ rateLimit: false }, "memory", {
      rateLimit: { enabled: true, window: 60, max: 9 },
    });
    const gh = await g.signIn();
    const gip = nextIp();
    expect((await statuses(10, () => link(g, gh, gip))).slice(-2)).toEqual([200, 429]);
  });

  it("an overridden /link rule is enforced", async () => {
    const e = await env({ rateLimit: { link: { window: 60, max: 2 } } }, "memory", ON);
    const headers = await e.signIn();
    const ip = nextIp();
    expect(await statuses(3, () => link(e, headers, ip))).toEqual([200, 200, 429]);
  });

  it("/status: the 31st in a window is 429", async () => {
    const e = await env({}, "memory", ON);
    const headers = await e.signIn();
    await fullLink(e, headers);
    const ip = nextIp();
    const res = await statuses(31, () =>
      send(e, headers, ip, "/claude-billing/status?refresh=true"),
    );
    expect(res.slice(0, 30)).toEqual(Array(30).fill(200));
    expect(res[30]).toBe(429);
  });

  it("/access-token: the 31st in a window is 429", async () => {
    const e = await env({ tokenMode: true }, "memory", ON);
    const headers = await e.signIn();
    await fullLink(e, headers);
    const ip = nextIp();
    const res = await statuses(31, () =>
      send(e, headers, ip, "/claude-billing/access-token", { method: "POST", body: "{}" }),
    );
    expect(res.slice(0, 30)).toEqual(Array(30).fill(200));
    expect(res[30]).toBe(429);
  });
});
