import { getMigrations } from "better-auth/db/migration";
import { Hono } from "hono";
import { createAuth, type DemoAuth } from "./auth";
import type { DemoEnv, Deps } from "./env";
import { MESSAGE_CAP, messageRoutes, toFailure } from "./message";

export { MESSAGE_CAP };
export const GUEST_LIFETIME_MS = 30 * 60_000;

/** On every Worker-served response (static assets get theirs from public/_headers). */
const SECURITY_HEADERS: [string, string][] = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
];

/** Constant-time string compare: hash both sides, then compare every byte. */
async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] as number) ^ (y[i] as number);
  return diff === 0;
}

/** Link rows whose guest is gone: the sweep's unlink failed and will be retried. */
async function countPendingUnlinks(auth: DemoAuth): Promise<number> {
  const ctx = await auth.$context;
  const links = await ctx.adapter.findMany<{ referenceId: string }>({
    model: "claudeBillingLink",
  });
  let pending = 0;
  for (const link of links) {
    const user = await ctx.adapter.findOne({
      model: "user",
      where: [{ field: "id", value: link.referenceId }],
    });
    if (!user) pending++;
  }
  return pending;
}

export function createApp(env: DemoEnv, deps: Deps) {
  const auth = createAuth(env, deps);
  const now = deps.now ?? Date.now;
  const app = new Hono();

  app.use(async (c, next) => {
    await next();
    // Rebuild: a redirect or fetched response can have immutable headers.
    c.res = new Response(c.res.body, c.res);
    for (const [k, v] of SECURITY_HEADERS) c.res.headers.set(k, v);
  });

  // JSON, never a stack trace or a plain-text 500.
  app.onError((err, c) => {
    console.error("demo: unhandled error", err);
    const f = toFailure(err);
    return c.json(f.body, f.status);
  });

  app.all("/api/auth/*", (c) => auth.handler(c.req.raw));

  app.get("/demo/state", async (c) => {
    const headers = c.req.raw.headers;
    const session = await auth.api.getSession({ headers });
    if (!session) return c.json({ guest: null });
    const link = await auth.api.claudeBillingStatus({ headers });
    const ctx = await auth.$context;
    const usage = await ctx.adapter.findOne<{ count: number }>({
      model: "demoUsage",
      where: [{ field: "userId", value: session.user.id }],
    });
    const created = new Date(session.user.createdAt).getTime();
    const resetsInMs = Math.max(0, created + GUEST_LIFETIME_MS - now());
    return c.json({
      guest: { id: session.user.id },
      link,
      messagesLeft: Math.max(0, MESSAGE_CAP - (usage?.count ?? 0)),
      resetsInSeconds: Math.floor(resetsInMs / 1000),
    });
  });

  app.route("/demo", messageRoutes(auth, deps));

  const admin = new Hono();
  admin.use(async (c, next) => {
    const given = c.req.header("authorization") ?? "";
    if (!env.ADMIN_TOKEN || !(await safeEqual(given, `Bearer ${env.ADMIN_TOKEN}`))) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });
  admin.post("/migrate", async (c) => {
    const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    return c.json({
      ok: true,
      created: toBeCreated.map((t) => t.table),
      altered: toBeAdded.map((t) => t.table),
    });
  });
  admin.post("/setup", async (c) => {
    // Anthropic fetches the JWKS from this URL: a forgotten localhost default must not ship.
    if (!env.FAKE_ORIGIN && !/^https:\/\//.test(env.BETTER_AUTH_URL ?? "")) {
      return c.json(
        {
          error: {
            code: "BAD_BETTER_AUTH_URL",
            message:
              "Set BETTER_AUTH_URL in wrangler.jsonc to the Worker's https:// URL, then deploy",
          },
        },
        400,
      );
    }
    // Fake mode with a clock offset: create the key on the real clock, so the
    // shifted clock is already past its 15 minute activation delay.
    const setupAuth =
      env.FAKE_ORIGIN && env.DEV_CLOCK_OFFSET_MS
        ? createAuth({ ...env, DEV_CLOCK_OFFSET_MS: undefined }, { ...deps })
        : auth;
    const setup = await setupAuth.api.claudeBillingSetup();
    return c.json({
      ...setup,
      jwksUrl: setup.jwksUri,
      pendingUnlinks: await countPendingUnlinks(auth),
    });
  });
  app.route("/admin", admin);

  app.all("*", (c) => env.ASSETS.fetch(c.req.raw));

  return app;
}
