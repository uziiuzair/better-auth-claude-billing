/**
 * Playground app: a Better Auth server with the claudeBilling plugin, pointed at
 * the fake Anthropic. For local, manual end-to-end testing only.
 *
 *   pnpm playground        listens on PLAYGROUND_PORT (default 3000)
 *   pnpm playground:all    this app plus the fake, one process
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import Database from "better-sqlite3";
import { createBilledAnthropic } from "../src/anthropic-client";
import { claudeBilling } from "../src/index";
import { FAKE_DEFAULTS } from "../test/helpers/fake-anthropic";
import { PLAYGROUND_CLIENT_ID, PLAYGROUND_CLOCK_OFFSET_MS } from "./constants";
import { sendJson } from "./node-http";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const publicDir = join(here, "public");
const distDir = join(root, "dist");

// Fixed on purpose: a throwaway dev database holds nothing worth protecting.
// NEVER do this in a real app: use a random secret from your environment.
const PLAYGROUND_SECRET = "playground-only-secret-playground-only-secret-0000";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".css": "text/css",
};

function serveStatic(urlPath: string): { body: Buffer; type: string } | undefined {
  const [base, rel] = urlPath.startsWith("/dist/")
    ? [distDir, urlPath.slice("/dist/".length)]
    : [publicDir, urlPath === "/" ? "index.html" : urlPath.slice(1)];
  const file = normalize(join(base, rel));
  if (
    (file !== base && !file.startsWith(base + sep)) ||
    !existsSync(file) ||
    !statSync(file).isFile()
  )
    return undefined;
  return { body: readFileSync(file), type: MIME[extname(file)] ?? "application/octet-stream" };
}

export async function startApp(opts: { port?: number; fakeOrigin: string; dbPath?: string }) {
  const dbPath = opts.dbPath ?? join(here, ".data", "playground.db");
  mkdirSync(dirname(dbPath), { recursive: true });

  const server = createServer();
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  // "localhost", not 127.0.0.1: matches what a browser user types, and cookies follow the host.
  const origin = `http://localhost:${port}`;

  // PLAYGROUND ONLY, NEVER FOR PRODUCTION: the plugin's clock runs 16 minutes
  // ahead once setup is done. A new signing key only activates 15 minutes after
  // it is created; this skips the wait. The key is created at offset 0 (below),
  // so by the time the offset is applied it is already "old enough".
  let clockOffset = 0;
  const db = new Database(dbPath);
  const auth = betterAuth({
    baseURL: origin,
    secret: PLAYGROUND_SECRET,
    trustedOrigins: [origin],
    database: db,
    emailAndPassword: { enabled: true },
    plugins: [
      claudeBilling({
        // The fake's defaults; real values come from Anthropic's Console.
        clientId: PLAYGROUND_CLIENT_ID,
        organizationId: FAKE_DEFAULTS.organizationId,
        federationRuleId: FAKE_DEFAULTS.federationRuleId,
        clientAssertionAudience: FAKE_DEFAULTS.clientAssertionAudience,
        federationAudience: FAKE_DEFAULTS.federationAudience,
        authHost: opts.fakeOrigin,
        apiHost: opts.fakeOrigin,
        tokenMode: true,
        _now: () => Date.now() + clockOffset,
      }),
    ],
  });

  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
  await auth.api.claudeBillingSetup();
  clockOffset = PLAYGROUND_CLOCK_OFFSET_MS;

  /** Billing routes: the customer always comes from the session, never from the request. */
  async function play(path: string, headers: Headers, query: URLSearchParams) {
    if (path === "/play/message") {
      const as = query.get("as") === "customer" ? "customer" : "operator";
      const anthropic = await createBilledAnthropic(auth, { headers }, { as });
      return anthropic.messages.create({
        model: "claude-haiku-4-5",
        max_tokens: 64,
        messages: [{ role: "user", content: "Hello from the playground" }],
      });
    }
    return auth.api.getClaudeBillingAccessToken({ headers });
  }

  const authHandler = toNodeHandler(auth);
  server.on("request", async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname.startsWith("/api/auth/")) return await authHandler(req, res);
      if (
        req.method === "POST" &&
        (url.pathname === "/play/message" || url.pathname === "/play/access-token")
      ) {
        try {
          const out = await play(url.pathname, fromNodeHeaders(req.headers), url.searchParams);
          return sendJson(res, 200, out);
        } catch (err) {
          const e = err as {
            status?: number | string;
            statusCode?: number;
            code?: string;
            body?: { code?: string; message?: string };
            message?: string;
          };
          const status = e.statusCode ?? (typeof e.status === "number" ? e.status : 500);
          return sendJson(res, status, {
            error: {
              code: e.body?.code ?? e.code ?? "ERROR",
              message: e.body?.message ?? e.message,
            },
          });
        }
      }
      const file = req.method === "GET" ? serveStatic(url.pathname) : undefined;
      if (!file) return sendJson(res, 404, { error: "not found" });
      res.setHeader("content-type", file.type);
      res.end(file.body);
    } catch (err) {
      sendJson(res, 500, { error: String(err) });
    }
  });

  return {
    auth,
    port,
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          db.close();
          resolve();
        });
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fakePort = process.env.FAKE_PORT ?? "4010";
  const app = await startApp({
    port: Number(process.env.PLAYGROUND_PORT ?? 3000),
    fakeOrigin: `http://localhost:${fakePort}`,
  });
  console.log(
    `Playground on ${app.origin} (fake Anthropic expected at http://localhost:${fakePort})`,
  );
}
